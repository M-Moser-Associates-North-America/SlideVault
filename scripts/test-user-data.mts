/**
 * Per-person data and download counts (docs/DECISIONS.md FD-18), against a LOCAL test database.
 *
 * It writes and deletes rows, so it refuses to run against anything but a database on this
 * computer with SSL off. Point SV_DB_* at a throwaway local Postgres (see docs/DECISIONS.md FD-18
 * for the setup used), never at M Moser's project:
 *
 *   SV_DB_HOST=localhost SV_DB_SSL=disable ... npm run test:user-data
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { disposableSchema } from './lib/test-database';

const env = process.env;
if (!['localhost', '127.0.0.1'].includes(env.SV_DB_HOST ?? '') || env.SV_DB_SSL !== 'disable') {
  console.log('Skipped: test:user-data only runs against a local test database (SV_DB_HOST=localhost, SV_DB_SSL=disable).');
  process.exit(0);
}
// A brand-new schema for this run only, dropped at the end (Alina's review #11; scripts/lib/test-database.mts).
const testDb = await disposableSchema('user-data');
// The route helpers need the full SV_* set to count as "configured"; storage isn't used here.
for (const k of ['SV_SUPABASE_URL', 'SV_SUPABASE_PUBLISHABLE_KEY', 'SV_STORAGE_EMAIL', 'SV_STORAGE_PASSWORD', 'SV_STORAGE_BUCKET', 'SV_STORAGE_PREFIX']) env[k] ??= 'unused-in-this-test';

const { sql } = await import('../features/slide-vault/server/db');
const data = await import('../features/slide-vault/server/user-data');
const { userOf } = await import('../features/slide-vault/server/principal');
const { resetRateLimits } = await import('../features/slide-vault/server/rate-limit');
const savedRoute = await import('../app/api/slide-vault/v1/me/saved/route');
const draftsRoute = await import('../app/api/slide-vault/v1/me/drafts/route');
const draftRoute = await import('../app/api/slide-vault/v1/me/drafts/[draftId]/route');
const activityRoute = await import('../app/api/slide-vault/v1/me/activity/route');
const suggestedRoute = await import('../app/api/slide-vault/v1/me/suggested/route');

let failures = 0;
function check(ok: boolean, label: string, detail: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== '' ? ` — ${JSON.stringify(detail)}` : ''}`);
}

// One database pool however often the code reloads (31 Oct: every dev reload opened a new pool until
// the login hit "too many connections"). Two copies of the module, as a reload makes, share one pool.
{
  type Db = typeof import('../features/slide-vault/server/db');
  const copy = (n: number) => import(`../features/slide-vault/server/db.ts?reload=${n}`) as Promise<Db>;
  const [one, two] = [await copy(1), await copy(2)];
  check(one !== two && one.db() === two.db(), 'db: a reloaded copy of the code reuses the same connection pool');
}

// Fresh tables, then the schema twice to prove it's safe to rerun.
const schema = readFileSync(path.resolve(import.meta.dirname, '../features/slide-vault/server/sql/schema.sql'), 'utf8');
await sql(schema);
await sql(schema);
check(true, 'schema.sql runs twice without errors');

// ---- Who is asking
const req = (headers: Record<string, string> = {}, init: RequestInit = {}) => new Request('http://localhost/x', { ...init, headers });
check(userOf(req({ 'x-slidevault-user': 'Person%20A' })) === 'Person A', 'principal: reads the signed-in name');
check(userOf(req()) === null && userOf(req({ 'x-slidevault-user': '%0Abad' })) === null && userOf(req({ 'x-slidevault-user': 'x'.repeat(81) })) === null, 'principal: missing, control characters or too long means nobody');

// ---- Most downloaded
await data.recordDownloads(['s1', 's2', 's1']);
await data.recordDownloads(['s1']);
const counts = (await data.downloadCounts(['s1', 's2', 's3'])) ?? new Map<string, number>();
check(counts.get('s1') === 2 && counts.get('s2') === 1 && !counts.has('s3'), 'downloads: counted once per download, per slide', [...counts]);
const withCounts = await data.withDownloadCounts<{ id: string; downloads?: number }>([{ id: 's1' }, { id: 's3' }]);
check(withCounts[0].downloads === 2 && withCounts[1].downloads === 0, 'downloads: slides never downloaded read as 0');
const savedHost = env.SV_DB_HOST;
delete env.SV_DB_HOST;
const unknown = await data.downloadCounts(['s1']);
const untouched = await data.withDownloadCounts<{ id: string; downloads?: number }>([{ id: 's1' }]);
env.SV_DB_HOST = savedHost;
check(unknown === null && !('downloads' in untouched[0]), 'downloads: with no database, counts are unknown (left off), not 0');
const noNames = await sql<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'slide_downloads'`);
check(!noNames.some((c) => /user/.test(c.column_name)), 'downloads: the count table stores no names');

// ---- Saved slides, through the routes
resetRateLimits();
const as = (user: string, method: string, body?: unknown) =>
  new Request('http://localhost/x', { method, headers: { 'x-slidevault-user': encodeURIComponent(user), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { code: string } } });

await savedRoute.PATCH(as('Ana', 'PATCH', { slideId: 's1', saved: true }));
await savedRoute.PATCH(as('Ana', 'PATCH', { slideId: 's2', saved: true }));
await savedRoute.PATCH(as('Ana', 'PATCH', { slideId: 's2', saved: true }));
await savedRoute.PATCH(as('Ben', 'PATCH', { slideId: 's9', saved: true }));
await savedRoute.PATCH(as('Ana', 'PATCH', { slideId: 's1', saved: false }));
const anaSaved = await json(await savedRoute.GET(as('Ana', 'GET')));
check(JSON.stringify(anaSaved.body.data?.slideIds) === '["s2"]', 'saved: save, save again, unsave; only my own slides come back', anaSaved);
const signedOut = await json(await savedRoute.GET(req()));
check(signedOut.status === 400 && signedOut.body.error?.code === 'SIGNED_OUT', 'saved: no signed-in person is refused');
const badSave = await json(await savedRoute.PATCH(as('Ana', 'PATCH', { slideId: 's1' })));
check(badSave.status === 400, 'saved: a request without saved: true/false is refused');

// ---- My decks
const made = await json(await draftsRoute.POST(as('Ana', 'POST', { name: '  Bank pitch  ', slideIds: ['s2', 's1'] })));
const draft = made.body.data?.draft as { id: string; name: string; slideIds: string[] };
check(made.status === 200 && draft.name === 'Bank pitch' && JSON.stringify(draft.slideIds) === '["s2","s1"]', 'drafts: saved with its name trimmed and slide order kept', made);
const benList = await json(await draftsRoute.GET(as('Ben', 'GET')));
check((benList.body.data?.drafts as unknown[]).length === 0, "drafts: another person can't see my decks");
const idOf = { params: Promise.resolve({ draftId: draft.id }) };
const updated = await json(await draftRoute.PATCH(as('Ana', 'PATCH', { name: 'Bank pitch v2', slideIds: ['s1'] }), idOf));
const afterUpdate = await json(await draftsRoute.GET(as('Ana', 'GET')));
const kept = afterUpdate.body.data?.drafts as { id: string; name: string; slideIds: string[] }[];
check(
  updated.status === 200 && kept.length === 1 && kept[0].id === draft.id && kept[0].name === 'Bank pitch v2' && JSON.stringify(kept[0].slideIds) === '["s1"]',
  'drafts: updating a deck changes it in place (same id, no second copy)',
  { updated, kept },
);
check((await draftRoute.PATCH(as('Ben', 'PATCH', { name: 'Mine now', slideIds: [] }), idOf)).status === 404, "drafts: another person can't update my deck");
check((await draftRoute.PATCH(as('Ana', 'PATCH', { name: '', slideIds: [] }), idOf)).status === 400, 'drafts: an update needs a name too');
const benDelete = await draftRoute.DELETE(as('Ben', 'DELETE'), { params: Promise.resolve({ draftId: draft.id }) });
check(benDelete.status === 404, "drafts: another person can't delete my deck");
const anaDelete = await draftRoute.DELETE(as('Ana', 'DELETE'), { params: Promise.resolve({ draftId: draft.id }) });
const anaAfter = await json(await draftsRoute.GET(as('Ana', 'GET')));
check(anaDelete.status === 200 && (anaAfter.body.data?.drafts as unknown[]).length === 0, 'drafts: I can delete my own deck');
check((await draftsRoute.POST(as('Ana', 'POST', { name: '', slideIds: [] }))).status === 400, 'drafts: a deck needs a name');
check((await draftRoute.DELETE(as('Ana', 'DELETE'), { params: Promise.resolve({ draftId: 'not-a-uuid' }) })).status === 404, 'drafts: a bad id is just not found');

// ---- Opt-in activity
const post = (user: string, body: unknown) => activityRoute.POST(as(user, 'POST', body));
let r = await json(await post('Ana', { kind: 'viewed', slideId: 's1', label: 'Team' }));
check(r.body.data?.recorded === false, 'activity: nothing is recorded before opting in');
let got = await json(await activityRoute.GET(as('Ana', 'GET')));
check(got.body.data?.optedIn === false && (got.body.data?.entries as unknown[]).length === 0 && got.body.data?.retentionDays === 90, 'activity: off by default, 90-day retention reported', got);

await activityRoute.PATCH(as('Ana', 'PATCH', { optedIn: true }));
r = await json(await post('Ana', { kind: 'viewed', slideId: 's1', label: 'Team' }));
await post('Ana', { kind: 'downloaded', slideId: 's2', label: 'Cost' });
await post('Ben', { kind: 'viewed', slideId: 's9' });
got = await json(await activityRoute.GET(as('Ana', 'GET')));
const entries = got.body.data?.entries as { kind: string; slideId?: string; at: number }[];
check(r.body.data?.recorded === true && entries.length === 2 && entries[0].kind === 'downloaded' && typeof entries[0].at === 'number', 'activity: once opted in, my events come back newest first', got);
check((await json(await activityRoute.GET(as('Ben', 'GET')))).body.data?.optedIn === false, "activity: opting in is per person (Ben's events weren't recorded)");
check((await post('Ana', { kind: 'hacked' })).status === 400, 'activity: unknown kinds are refused');

await sql(`insert into activity_events (user_key, kind, slide_id, at) values ('Ana', 'viewed', 'old', now() - interval '91 days'), ('Zoe', 'viewed', 'old', now() - interval '120 days')`);
await post('Ana', { kind: 'saved', slideId: 's3' });
const old = await sql<{ n: number }>(`select count(*)::int as n from activity_events where at < now() - interval '90 days'`);
check(old[0].n === 0, "activity: anything older than 90 days is deleted (everyone's, not just mine)");

await activityRoute.PATCH(as('Ana', 'PATCH', { optedIn: false }));
const left = await sql<{ n: number }>(`select count(*)::int as n from activity_events where user_key = 'Ana'`);
got = await json(await activityRoute.GET(as('Ana', 'GET')));
check(left[0].n === 0 && got.body.data?.optedIn === false, 'activity: opting out deletes everything recorded for me');

// ---- Opting out and recording at the same moment (Alina's review #19)
// An opt-out that has changed the setting and deleted the events but not yet committed, while an event is being
// recorded. Before, the recorder still saw the old "opted in" and its event outlived the opt-out, coming back on
// re-opt-in. Now the recorder waits on the person's settings row and then sees tracking is off.
{
  const { db } = await import('../features/slide-vault/server/db');
  const pg = (await import('pg')).default;
  await activityRoute.PATCH(as('Race', 'PATCH', { optedIn: true }));
  await data.recordActivity('Race', 'viewed', 'before', 'Before');
  const other = await db().connect();
  try {
    await other.query(`SET ROLE slidevault_developer; SET search_path TO ${pg.escapeIdentifier(env.SV_DB_SCHEMA!)}, public`);
    await other.query('begin');
    await other.query(`update user_settings set activity_opt_in = false, updated_at = now() where user_key = 'Race'`);
    await other.query(`delete from activity_events where user_key = 'Race'`);
    let settled = false;
    const recording = data.recordActivity('Race', 'downloaded', 'during', 'During').finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 400));
    check(!settled, 'activity: recording waits while an opt-out is in progress for the same person');
    await other.query('commit');
    const recorded = await recording;
    const leftover = await sql<{ n: number }>(`select count(*)::int as n from activity_events where user_key = 'Race'`);
    check(recorded === false && leftover[0].n === 0, 'activity: an event recorded during an opt-out does not survive it', { recorded, left: leftover[0].n });
  } finally {
    await other.query('rollback').catch(() => {});
    other.release();
  }
  await activityRoute.PATCH(as('Race', 'PATCH', { optedIn: true }));
  const back = await json(await activityRoute.GET(as('Race', 'GET')));
  check((back.body.data?.entries as unknown[]).length === 0, 'activity: opting back in starts empty; nothing from before the opt-out reappears');
  // And the other order: an event in progress, then the opt-out, which waits for it and deletes it.
  const rec = await db().connect();
  try {
    await rec.query(`SET ROLE slidevault_developer; SET search_path TO ${pg.escapeIdentifier(env.SV_DB_SCHEMA!)}, public`);
    await rec.query('begin');
    await rec.query(`select activity_opt_in from user_settings where user_key = 'Race' for share`);
    await rec.query(`insert into activity_events (user_key, kind, slide_id, label) values ('Race', 'viewed', 'x', 'In flight')`);
    let done = false;
    const optOut = data.setActivityOptIn('Race', false).finally(() => { done = true; });
    await new Promise((r) => setTimeout(r, 400));
    check(!done, 'activity: an opt-out waits for an event that is being recorded');
    await rec.query('commit');
    await optOut;
    const n = await sql<{ n: number }>(`select count(*)::int as n from activity_events where user_key = 'Race'`);
    check(n[0].n === 0, 'activity: ...and then deletes it, together with the setting');
  } finally {
    await rec.query('rollback').catch(() => {});
    rec.release();
  }
}

// ---- Role (FD-71)
const settingsRoute = await import('../app/api/slide-vault/v1/me/settings/route');
const settings = async (who: string, method: string, body?: unknown) => json(await (settingsRoute as unknown as Record<string, (r: Request) => Promise<Response>>)[method](as(who, method, body)));
check((await settings('Ana', 'GET')).body.data?.role === null, 'role: nobody has a role until they pick one');
await activityRoute.PATCH(as('Ana', 'PATCH', { optedIn: true }));
check((await settings('Ana', 'PATCH', { role: 'director' })).status === 200, 'role: PATCH /me/settings saves a role');
let mine = await settings('Ana', 'GET');
check(mine.body.data?.role === 'director' && mine.body.data?.activityOptedIn === true, 'role: GET /me/settings returns it, and setting a role leaves the opt-in alone', mine);
check((await settings('Ana', 'PATCH', { role: 'ceo' })).status === 400 && (await settings('Ana', 'PATCH', {})).status === 400, 'role: unknown roles and a missing role are refused');
await settings('Ana', 'PATCH', { role: null });
mine = await settings('Ana', 'GET');
check(mine.body.data?.role === null && (await settings('Ben', 'GET')).body.data?.role === null, 'role: null clears it, and roles are per person');


// Suggested for you by role (FD-71): counts of opted-in saves and downloads, only from 3+ people in the role.
const suggested = async (who: string) => json(await suggestedRoute.GET(as(who, 'GET')));
check((await suggested('Ana')).body.data?.items instanceof Array && ((await suggested('Ana')).body.data?.items as unknown[]).length === 0, 'role suggestions: nothing without a role');
for (const who of ['Dee1', 'Dee2', 'Dee3', 'Dee4', 'Bob1']) {
  await activityRoute.PATCH(as(who, 'PATCH', { optedIn: true }));
  await settings(who, 'PATCH', { role: who.startsWith('Dee') ? 'director' : 'business-developer' });
}
await settings('Nan', 'PATCH', { role: 'director' }); // a director who never opted in
for (const who of ['Dee1', 'Dee2', 'Dee3']) await data.recordActivity(who, 'downloaded', 'popular', 'Popular slide');
for (const who of ['Dee1', 'Dee2']) await data.recordActivity(who, 'saved', 'two-only', 'Two people');
for (const who of ['Dee1', 'Dee2', 'Dee3', 'Dee4']) await data.recordActivity(who, 'viewed', 'viewed-only', 'Looked at');
await data.recordActivity('Dee4', 'saved', 'two-plus-other', 'Mixed');
await data.recordActivity('Bob1', 'saved', 'two-plus-other', 'Mixed');
await data.recordActivity('Dee3', 'saved', 'two-plus-other', 'Mixed');
await data.recordActivity('Nan', 'saved', 'two-plus-other', 'Mixed');
await data.recordActivity('Dee1', 'saved', 'popular', 'Popular slide'); // the same person twice counts once
const dir = await suggested('Dee4');
const items = (dir.body.data?.items ?? []) as { slideId: string; people: number }[];
check(dir.body.data?.role === 'director' && JSON.stringify(items) === '[{"slideId":"popular","people":3}]', 'role suggestions: only slides 3+ people in the role saved or downloaded, counted once per person; views, other roles and people who didn\'t opt in don\'t count', dir.body);
check(!JSON.stringify(dir.body).includes('Dee'), 'role suggestions: no names in the answer');
check(((await suggested('Bob1')).body.data?.items as unknown[]).length === 0, 'role suggestions: another role sees its own counts only');
await activityRoute.PATCH(as('Dee3', 'PATCH', { optedIn: false }));
check(((await suggested('Dee4')).body.data?.items as unknown[]).length === 0, 'role suggestions: someone opting out takes their activity with them, so the slide drops below 3 people');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll user data checks passed');
await testDb.drop();
process.exit(failures ? 1 : 0);
