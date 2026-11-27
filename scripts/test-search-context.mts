/**
 * Search that understands more than words (docs/DECISIONS.md FD-70), against a LOCAL test database.
 * Gaby's cases from the 28 Oct check-in: "hospitality" should find hospitality slides before a slide
 * that only says the word, "2026" is a year, "banner" is a kind of slide, a tag like "Priya" is
 * searchable. ("Not relevant" is Schiffon's, on her search branch.)
 *
 *   SV_DB_HOST=localhost SV_DB_SSL=disable SV_DB_PORT=... SV_DB_USER=... SV_DB_PASSWORD=... SV_DB_SCHEMA=... npm run test:search-context
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const env = process.env;
if (!['localhost', '127.0.0.1'].includes(env.SV_DB_HOST ?? '') || env.SV_DB_SSL !== 'disable') {
  console.log('Skipped: test:search-context only runs against a local test database (SV_DB_HOST=localhost, SV_DB_SSL=disable).');
  process.exit(0);
}
for (const k of ['SV_SUPABASE_URL', 'SV_SUPABASE_PUBLISHABLE_KEY', 'SV_STORAGE_EMAIL', 'SV_STORAGE_PASSWORD', 'SV_STORAGE_BUCKET', 'SV_STORAGE_PREFIX']) env[k] ??= 'unused-in-this-test';
delete env.SV_EMBED_MODEL;
env.SV_AI_PROVIDER = 'none';
env.SLIDEVAULT_DATA_DIR = path.resolve(import.meta.dirname, '../.nonexistent-test-data');

const { sql } = await import('../features/slide-vault/server/db');
const { createDeck, getSlideSummariesPg, smartSearchPg } = await import('../features/slide-vault/server/pg-repository');
const { standInPlan, groundFilters } = await import('../features/slide-vault/server/ai/search-plan');
const { searchIntent } = await import('../features/slide-vault/server/services/slide-intent');
const { resetRateLimits } = await import('../features/slide-vault/server/rate-limit');
const smartRoute = await import('../app/api/slide-vault/v1/smart-search/route');

let failures = 0;
function check(ok: boolean, label: string, detail: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== '' ? ` — ${JSON.stringify(detail)}` : ''}`);
}

await sql('drop table if exists search_feedback, free_tags, slide_pack_members, slide_packs, story_feedback, activity_events, user_settings, drafts, saved_slides, slide_downloads, slides, decks cascade');
await sql(readFileSync(path.resolve(import.meta.dirname, '../features/slide-vault/server/sql/schema.sql'), 'utf8'));
type S = { title: string; text: string; type?: string; themes?: string[]; sectors?: string[]; reuse?: string };
const deck = async (client: string, year: number, sector: string | null, slides: S[]) => {
  const [d] = await sql<{ id: string }>(
    `insert into decks (client, title, source_path, source_filename, file_path, file_hash, status, slide_count, year, client_sector) values ($1, $1 || ' deck', 'x', $1, $1, $1, 'ready', $2, $3, $4) returning id`,
    [client, slides.length, year, sector],
  );
  for (const [i, s] of slides.entries()) {
    await sql(
      `insert into slides (deck_id, slide_number, title, text, slide_type, themes, proof_sectors, reuse_status, story_status) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [d.id, i + 1, s.title, s.text, s.type ?? null, s.themes ?? [], s.sectors ?? [], s.reuse ?? null, s.type ? 'confirmed' : null],
    );
  }
  return d.id;
};
await deck('Acme Hotels', 2025, 'hospitality', [
  { title: 'Guest lounge and amenities', text: 'A lobby lounge with a coffee bar', type: 'case_study_detail', themes: ['amenities & hospitality'] },
  { title: 'Our approach', text: 'Discovery and design', type: 'approach_process' },
  { title: 'Section two', text: 'Two', type: 'section_divider' },
]);
const B = await deck('Beta Health', 2026, 'healthcare / medtech', [
  { title: 'Interview with a director', text: 'She talks about hospitality in her career and her favourite projects', type: 'differentiator' },
  { title: 'Meet the project team', text: 'Design lead and project manager', type: 'team_structure', sectors: ['healthcare / life sciences'] },
  { title: 'Internal checklist', text: 'Do not send. Team hospitality notes', type: 'legal_admin', reuse: 'internal - never show' },
  { title: 'Thank you', text: 'Contact us', type: 'closing' },
]);
await deck('Delta Care', 2025, 'healthcare / medtech', [
  { title: 'Wellbeing for staff: wellbeing breaks and wellbeing walks', text: 'wellbeing wellbeing wellbeing staff staff quiet room breaks walks wellbeing' },
  { title: 'Garden terrace project', text: 'A roof garden with seating and planting', type: 'case_study_detail', themes: ['health & wellbeing'] },
]);
await deck('Gamma Bank', 2024, 'financial services', [{ title: 'Team', text: 'Our people for this bank', type: 'team_structure' }]);
// Made the way an upload makes a deck: no slide prints "Toronto"; only the file name says where (M Moser's "_TO_", 31 Oct).
const lakeId = randomUUID();
await createDeck({ id: lakeId, client: 'Lakeview Capital', year: 2025, category: null, sourcePath: 'M Moser_Lakeview Capital_TO_2025.pptx', title: 'M Moser_Lakeview Capital_TO_2025',
  sourceFilename: 'M Moser_Lakeview Capital_TO_2025.pptx', filePath: 'lake', fileHash: 'lake', bestOfTheBest: false, slideSize: '16:9' });
await sql(`update decks set status = 'ready', slide_count = 1 where id = $1`, [lakeId]);
await sql(`insert into slides (deck_id, slide_number, title, text) values ($1, 1, 'Workplace for an investment firm', 'Open plan floors and a client suite')`, [lakeId]);
const lake = { id: lakeId };

const search = async (q: string) => {
  const ctx = { clients: ['Acme Hotels', 'Beta Health', 'Gamma Bank'], categories: [], thisYear: 2026 };
  return (await smartSearchPg(groundFilters(standInPlan(q, ctx), q), 20, searchIntent(q))).map((r) => r.summary.title);
};

// The AI picked a theme (FD-83). The rules' own theme guess weighs less than a slide type; one the AI chose counts for more.
{
  // "Team" (Gamma Bank) matches on slide type, which weighs 1.0; "Garden terrace project" only carries the theme.
  const plan = { ...groundFilters(standInPlan('x', { clients: [], categories: [], thisYear: 2026 }), 'x'), keywords: [], labels: { types: ['team_structure'], themes: ['health & wellbeing'], sectors: [] } };
  const asked = { types: ['team_structure'], sectors: [], themes: ['health & wellbeing'] };
  const order = async (ai: boolean) => (await smartSearchPg(plan, 20, ai ? { ...asked, ai: { themes: ['health & wellbeing'], sectors: [] } } : asked)).map((r) => r.summary.title);
  const rules = await order(false);
  const chosen = await order(true);
  check(rules.indexOf('Team') < rules.indexOf('Garden terrace project'), 'themes: a theme the rules guessed weighs less than a matching slide type', rules);
  check(chosen.indexOf('Garden terrace project') >= 0 && chosen.indexOf('Garden terrace project') < chosen.indexOf('Team'), 'AI theme: a theme the AI picked leads a slide that only matches on type, though the slide never says it', chosen);
  const sectorPlan = { ...plan, keywords: ['workplace'], labels: { types: [], themes: [], sectors: ['healthcare'] } };
  const bySector = (await smartSearchPg(sectorPlan, 20, { types: [], themes: [], sectors: ['healthcare'], ai: { themes: [], sectors: ['healthcare'] } })).map((r) => r.summary.title);
  check(bySector.includes('Meet the project team') && bySector.includes('Garden terrace project'), 'AI sector: slides proving, or made for, that sector come back though they never say it', bySector);
}

const hosp = await search('hospitality');
check(hosp[0] === 'Guest lounge and amenities', '"hospitality": a hospitality slide comes before one that only says the word', hosp);
check(hosp.indexOf('Internal checklist') === hosp.length - 1, '"hospitality": an internal-only slide stays findable, but last', hosp);
const team = await search('team slide for a healthcare client');
check(team[0] === 'Meet the project team', '"team slide for a healthcare client": the healthcare team slide is first', team);
const banner = await search('banner');
check(banner.length === 1 && banner[0] === 'Section two', '"banner" finds section banners even without the word', banner);
check((await search('ending slide'))[0] === 'Thank you', '"ending slide" finds the closing slide');
const y = await search('2026');
check(y.length === 4 && !y.includes('Team') && !y.includes('Our approach'), '"2026" is a year: only slides from 2026 decks', y);
await sql(`insert into free_tags (target_kind, target_id, tag, added_by) values ('deck', $1, 'Priya', 'Pat')`, [B]);
const priya = await search('Priya');
check(priya.length === 4 && priya.includes('Meet the project team'), 'a free tag ("Priya") on a deck makes its slides findable by it', priya);
// Alina's review of PR #4, comment #6: words narrowed by a Tag filter. "director" finds Beta Health's interview slide; its
// deck carries the tag Priya, so ticking the Priya tag keeps it (before, the filter ran before tags were loaded: zero).
{
  resetRateLimits();
  const res = (await (await smartRoute.GET(new Request(`http://localhost/x?q=director&filters=${encodeURIComponent(JSON.stringify({ tag: ['Priya'] }))}`))).json()) as { data: { items: { slide: { title: string } }[]; poolTotal?: number } };
  const titles = res.data.items.map((i) => i.slide.title);
  check(titles.includes('Interview with a director'), 'review #6: a text search narrowed by a tag finds the slides that carry that tag', titles);
}

// ---- The route: "why it fits" and "not relevant"
resetRateLimits();
const get = async (q: string) => (await (await smartRoute.GET(new Request(`http://localhost/x?q=${encodeURIComponent(q)}`))).json()) as { data: { items: { slide: { id: string; title: string }; why: string }[] } };
const r1 = await get('hospitality');
check(r1.data.items[0]?.slide.title === 'Guest lounge and amenities' && /hospitality/i.test(r1.data.items[0].why), 'GET /smart-search puts it first and says why', r1.data.items[0]);
check(!r1.data.items.some((i) => i.slide.title === 'Internal checklist'), 'internal-only slides are left out of the app\'s results unless hidden=include');
const [lakeSlide] = await getSlideSummariesPg((await sql<{ id: string }>(`select id::text as id from slides where deck_id = $1`, [lake.id])).map((r) => r.id));
check(lakeSlide?.provenance.location === 'Toronto', 'a deck with no reviewed location takes the city from its file name ("_TO_" is Toronto)', lakeSlide?.provenance.location);
const [{ project_location: lakeWhere }] = await sql<{ project_location: string | null }>(`select project_location from decks where id = $1`, [lakeId]);
check(lakeWhere === 'Toronto', 'an upload keeps where the deck was made from its file name', lakeWhere);
check((await search('slides from Toronto'))[0] === 'Workplace for an investment firm', '"slides from Toronto" finds the Toronto deck, though no slide prints the word');
const fin = (await get('Financial Services clients in Toronto')).data.items.map((i) => i.slide.title);
check(fin.includes('Workplace for an investment firm') && fin.includes('Team'), '"Financial Services clients in Toronto": the Toronto deck and the financial services client both come back', fin);

// FD-99: what a slide looks like, kept in the database. A look asked for qualifies a slide whatever its words say and
// leads; a slide known to look otherwise is left out; a slide nobody has looked at is still found by its words.
{
  const { listSlideLooksPg } = await import('../features/slide-vault/server/pg-repository');
  check((await listSlideLooksPg()).size === 0, 'looks: none until they are loaded');
  const L = await deck('Gamma Works', 2026, null, [
    { title: 'Global locations', text: 'Forty studios across four continents' },
    { title: 'Project road map', text: 'A map of the phases ahead' },
    { title: 'Where we work', text: 'A map of our studios' },
    { title: 'How a project runs', text: 'Discover, design, deliver' },
    { title: 'Stages of delivery', text: 'Each stage hands over to the next' },
  ]);
  const setLooks = (n: number, looks: string[]) => sql(`update slides set looks = $3 where deck_id = $1 and slide_number = $2`, [L, n, looks]);
  await setLooks(1, ['map']);
  await setLooks(2, ['timeline']);
  await setLooks(4, ['process diagram']);
  await setLooks(5, ['waterfall', 'process diagram']);
  const ctx = { clients: ['Acme Hotels', 'Beta Health', 'Gamma Bank', 'Gamma Works'], categories: [], thisYear: 2026 };
  const byLook = async (q: string) => (await smartSearchPg(groundFilters(standInPlan(q, ctx), q), 20, searchIntent(q))).map((r) => r.summary.title);
  const maps = await byLook('maps');
  check(maps[0] === 'Global locations', 'looks: "maps" leads with the slide that is a map, though it never says the word', maps);
  check(!maps.includes('Project road map'), 'looks: a slide known to look like something else is left out, though it says "map"', maps);
  check(maps.includes('Where we work'), 'looks: a slide nobody has looked at yet is still found by its words', maps);
  const falls = await byLook('the slide that looks like a waterfall');
  check(falls[0] === 'Stages of delivery' && falls[1] === 'How a project runs', 'looks: a confirmed waterfall first, then other process diagrams', falls);
  const noLooks = (await smartSearchPg(groundFilters(standInPlan('maps', ctx), 'maps'), 20, { ...searchIntent('maps'), looks: [] })).map((r) => r.summary.title);
  check(noLooks.includes('Project road map') && !noLooks.includes('Global locations'), 'looks: with no looks passed, the search is by words as before', noLooks);
  check((await listSlideLooksPg()).size === 4, 'looks: the slides that have been looked at, by id');
  // Alina's review of PR #4, comment #9: looks saved by an upload are searchable at once, though search keeps the looks
  // for a minute. The route reads (and keeps) the looks, a new deck's slide gets the look "map" the way an upload saves
  // it, and the very next search finds it by that look alone (its words never say map).
  {
    const { fillEmptySlideLooks } = await import('../features/slide-vault/server/pg-repository');
    const routeTitles = async (q: string) => { resetRateLimits(); return ((await (await smartRoute.GET(new Request(`http://localhost/x?q=${encodeURIComponent(q)}`))).json()) as { data: { items: { slide: { title: string } }[] } }).data.items.map((i) => i.slide.title); };
    await routeTitles('maps');
    const D = await deck('Delta Studio', 2026, null, [{ title: 'Our offices', text: 'Forty cities on four continents' }]);
    await fillEmptySlideLooks(D, new Map([[1, ['map']]]));
    const after = await routeTitles('maps');
    check(after.includes('Our offices'), 'review #9: a slide that matches only by its look is found right after its upload saves the look', after);
    await sql('delete from decks where id = $1', [D]);
  }
  await sql('delete from decks where id = $1', [L]);
}

// Alina's review of PR #4, comment #18: a story made only of uploaded slides keeps them when it is edited. Before, an
// edit read the story's slides from the sample decks only, so every uploaded slide (Useful ones too) disappeared.
{
  const { refineStoryboard } = await import('../features/slide-vault/server/services/library-smart-search');
  const U = await deck('Epsilon Labs', 2026, null, [
    { title: 'Lab workplace overview', text: 'Research labs and offices' },
    { title: 'Our lab projects', text: 'Three labs delivered' },
    { title: 'Lab team', text: 'Who runs the work' },
  ]);
  const ids = (await sql<{ id: string }>(`select id::text as id from slides where deck_id = $1 order by slide_number`, [U])).map((r) => r.id);
  const beat = (role: string, slideIds: string[]) => ({ role, title: 'Beat', bridge: '', narration: '', why: 'Fits the brief.', matches: [], slideIds });
  const story = { situation: 'lab workplace proposal', beats: [beat('opening', ids.slice(0, 2)), beat('why-us', ids.slice(2))] as never, pinned: [ids[0]] };
  const edited = await refineStoryboard({ ...story, message: 'drop the slide about nothing in particular' }, { reader: null, read: false });
  const kept = (edited.beats ?? []).flatMap((b) => [b.lead, ...b.more].map((i) => i.slide.id));
  check(ids.every((id) => kept.includes(id)), 'review #18: an edit to a story of uploaded slides keeps every uploaded slide', { ids, kept, reply: edited.reply });
  const rebuilt = await refineStoryboard({ ...story, message: 'The client is a lab in Boston.' }, { reader: null, read: false });
  const inStory = (rebuilt.story?.beats ?? []).flatMap((b) => [b.lead, ...b.more].map((i) => i.slide.id));
  check(!!rebuilt.story && inStory.includes(ids[0]), 'review #18: a rebuild with more context keeps the uploaded slide marked Useful', { reply: rebuilt.reply, inStory });
  await sql('delete from decks where id = $1', [U]);
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll search-in-context checks passed');
await sql('drop table if exists search_feedback, free_tags, slide_pack_members, slide_packs, story_feedback, activity_events, user_settings, drafts, saved_slides, slide_downloads, slides, decks cascade');
process.exit(failures ? 1 : 0);
