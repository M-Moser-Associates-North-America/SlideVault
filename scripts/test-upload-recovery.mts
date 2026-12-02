/**
 * Uploads that stop part-way, fail, or arrive twice at once (Alina's review of PR #4, #3 and #13), against a LOCAL
 * test database in a schema made for this run (scripts/lib/test-database.ts). The bucket is a stand-in kept in memory
 * that, like M Moser's, never overwrites. Slide pictures are made in advance in the preview cache, so LibreOffice
 * isn't needed.
 *
 *   SV_DB_HOST=localhost SV_DB_SSL=disable SV_DB_PORT=... SV_DB_USER=... SV_DB_PASSWORD=... npm run test:upload-recovery
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { disposableSchema } from './lib/test-database';

const env = process.env;
if (!['localhost', '127.0.0.1'].includes(env.SV_DB_HOST ?? '') || env.SV_DB_SSL !== 'disable') {
  console.log('Skipped: test:upload-recovery only runs against a local test database (SV_DB_HOST=localhost, SV_DB_SSL=disable).');
  process.exit(0);
}
const testDb = await disposableSchema('upload_recovery');
for (const k of ['SV_SUPABASE_URL', 'SV_SUPABASE_PUBLISHABLE_KEY', 'SV_STORAGE_EMAIL', 'SV_STORAGE_PASSWORD', 'SV_STORAGE_BUCKET', 'SV_STORAGE_PREFIX']) env[k] ??= 'unused-in-this-test';

const { sql } = await import('../features/slide-vault/server/db');
const { processUpload } = await import('../features/slide-vault/server/services/upload');
const { ServiceError } = await import('../features/slide-vault/server/http');
const { extractSlides } = await import('../workers/slide-vault/processors/extract-text');

let failures = 0;
function check(ok: boolean, label: string, detail: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== '' ? ` — ${JSON.stringify(detail)}` : ''}`);
}

await sql(readFileSync(path.resolve(import.meta.dirname, '../features/slide-vault/server/sql/schema.sql'), 'utf8'));

// ---- Stand-ins
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
/** The upload preview's cache, filled in advance so the upload reuses these pictures instead of running LibreOffice. */
async function prepare(bytes: Uint8Array) {
  const dir = path.join(tmpdir(), 'slidevault-preview', sha(bytes));
  mkdirSync(dir, { recursive: true });
  const slides = await extractSlides(bytes);
  for (const s of slides) writeFileSync(path.join(dir, `${s.number}.png`), PNG);
  writeFileSync(path.join(dir, 'slides.json'), JSON.stringify(slides));
  return slides.length;
}
type Store = Parameters<typeof processUpload>[4] & { originals: Map<string, Uint8Array>; saves: string[] };
function memoryStore(opts: { slowOriginal?: number; failOriginal?: boolean; hangPreviews?: boolean } = {}): Store {
  const originals = new Map<string, Uint8Array>();
  const saves: string[] = [];
  return {
    originals,
    saves,
    originalKeyFor: (hash) => `test/originals/${hash}.pptx`,
    saveOriginal: async (key, bytes) => {
      saves.push(key);
      if (opts.slowOriginal) await new Promise((r) => setTimeout(r, opts.slowOriginal));
      if (opts.failOriginal) throw new Error('Could not store the original file: storage down');
      if (!originals.has(key)) originals.set(key, bytes); // like the bucket: never overwritten, already there is done
    },
    savePreview: async (deckId, n) => {
      if (opts.hangPreviews) await new Promise(() => {}); // the process "stops" here: this never finishes
      return `test/previews/${deckId}/${n}.png`;
    },
  };
}
const meta = { clientName: 'Test client', deckYear: 2025, category: null, folderPath: null, bestOfTheBest: false };
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof ServiceError ? `${e.status} ${e.code}` : String(e);
  }
};
const decksFor = (bytes: Uint8Array) => sql<{ id: string; status: string; file_path: string; slide_count: number; job_attempts: number }>(
  'select id, status, file_path, slide_count, job_attempts from decks where file_hash = $1', [sha(bytes)]);

const library = path.resolve(import.meta.dirname, '../tests/fixtures/sharepoint-library');
const files: string[] = [];
const walk = (d: string) => readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.pptx') && files.push(path.join(d, e.name))));
walk(library);
const decks = [...new Map(files.sort().map((f) => { const b = new Uint8Array(readFileSync(f)); return [sha(b), { name: path.basename(f), bytes: b }]; })).values()];

// ---- #13: a file that can't be read leaves nothing behind
{
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('ppt/notes.txt', 'not a presentation');
  const broken = await zip.generateAsync({ type: 'uint8array' });
  const store = memoryStore();
  check((await errorOf(processUpload('broken.pptx', broken, meta, null, store))) === '422 UPLOAD_FAILED', 'unreadable file: refused (422)');
  check(store.saves.length === 0 && (await decksFor(broken)).length === 0, 'unreadable file: nothing stored and no deck record (checked before storing)');
}

// ---- A normal upload: the record is reserved first, and the original goes to a key from the file's hash
{
  const d = decks[0];
  const n = await prepare(d.bytes);
  const store = memoryStore();
  const summary = await processUpload(d.name, d.bytes, meta, 'Pat Doe', store);
  const [row] = await decksFor(d.bytes);
  check(summary.status === 'ready' && summary.slideCount === n && row?.status === 'ready', 'normal upload: ready with every slide', { summary, row });
  check(row?.file_path === `test/originals/${sha(d.bytes)}.pptx` && store.originals.has(row.file_path), 'normal upload: the original is stored under a key from its SHA-256, recorded on the deck');
  check((await errorOf(processUpload(d.name, d.bytes, meta, null, memoryStore()))) === '409 DUPLICATE_DECK', 'the same file again once ready: duplicate, as before');
}

// ---- #13: two uploads of the same new file at the same moment
{
  const d = decks[1];
  await prepare(d.bytes);
  const store = memoryStore({ slowOriginal: 300 });
  const results = await Promise.all([errorOf(processUpload(d.name, d.bytes, meta, null, store)), errorOf(processUpload(d.name, d.bytes, meta, null, store))]);
  const rows = await decksFor(d.bytes);
  check(results.filter((r) => r === 'ok').length === 1 && results.some((r) => r === '409 CONFLICT'), 'same file twice at once: one uploads, the other is told it is being uploaded (409)', results);
  check(rows.length === 1 && rows[0].status === 'ready' && store.saves.length === 1 && store.originals.size === 1, 'same file twice at once: one deck, one stored original', { rows, saves: store.saves });
}

// ---- #3: the process stops after the deck is marked processing; a retry carries on with the same deck
{
  const d = decks[2];
  const n = await prepare(d.bytes);
  const stopped = memoryStore({ hangPreviews: true });
  void processUpload(d.name, d.bytes, meta, null, stopped); // never finishes, like a process that was stopped
  let [row] = await decksFor(d.bytes);
  for (let i = 0; i < 50 && !(row && stopped.originals.size); i++) {
    await new Promise((r) => setTimeout(r, 50));
    [row] = await decksFor(d.bytes);
  }
  check(row?.status === 'processing' && stopped.originals.size === 1, 'stopped upload: left "processing" with its original stored', row);

  // Straight away, the first upload might still be running: wait, rather than "duplicate" for ever.
  const soon = await errorOf(processUpload(d.name, d.bytes, meta, null, memoryStore()));
  check(soon === '409 CONFLICT', 'retry while the first upload may still be running: "being uploaded right now" (409), not "duplicate"', soon);

  // Once it has been quiet longer than SV_UPLOAD_LEASE_MIN (the process is gone), a retry finishes it.
  await sql(`update decks set job_heartbeat_at = now() - interval '1 hour' where id = $1`, [row.id]);
  const retry = memoryStore();
  retry.originals.set(row.file_path, d.bytes); // the bucket still has what the first attempt stored
  const summary = await processUpload(d.name, d.bytes, meta, null, retry);
  const rows = await decksFor(d.bytes);
  const slides = await sql<{ n: number }>('select count(*)::int as n from slides where deck_id = $1', [row.id]);
  check(summary.id === row.id && summary.status === 'ready' && rows.length === 1 && rows[0].status === 'ready', 'retry after the process stopped: the same deck finishes (no duplicate source)', { summary, rows });
  check(slides[0].n === n && rows[0].job_attempts === 2, 'retry after the process stopped: every slide once, second attempt recorded', { slides: slides[0].n, attempts: rows[0].job_attempts });
  check(retry.saves.length === 1 && retry.saves[0] === row.file_path && retry.originals.size === 1, 'retry after the process stopped: the original goes to the same key, already there counts as done', retry.saves);
}

// ---- A storage hiccup on the original: the deck is failed, and the same file again carries on
{
  const d = decks[3];
  await prepare(d.bytes);
  const down = await errorOf(processUpload(d.name, d.bytes, meta, null, memoryStore({ failOriginal: true })));
  let rows = await decksFor(d.bytes);
  check(down === '503 UPLOAD_FAILED' && rows.length === 1 && rows[0].status === 'failed', 'storage down: the deck is marked failed (503), not left processing', { down, rows });
  const firstId = rows[0].id;
  const again = await processUpload(d.name, d.bytes, meta, null, memoryStore());
  rows = await decksFor(d.bytes);
  check(again.id === firstId && rows.length === 1 && rows[0].status === 'ready', 'storage down, then the same file again: the same deck finishes');
}

// ---- Two retries of a stopped deck at once: only one takes it over
{
  const d = decks[4];
  await prepare(d.bytes);
  void processUpload(d.name, d.bytes, meta, null, memoryStore({ hangPreviews: true }));
  let [row] = await decksFor(d.bytes);
  for (let i = 0; i < 50 && row?.status !== 'processing'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    [row] = await decksFor(d.bytes);
  }
  await sql(`update decks set job_heartbeat_at = now() - interval '1 hour' where id = $1`, [row.id]);
  const store = memoryStore({ slowOriginal: 300 });
  const results = await Promise.all([errorOf(processUpload(d.name, d.bytes, meta, null, store)), errorOf(processUpload(d.name, d.bytes, meta, null, store))]);
  check(results.filter((r) => r === 'ok').length === 1 && results.includes('409 CONFLICT'), 'two retries of a stopped deck at once: one takes it over, the other waits (409)', results);
  check((await decksFor(d.bytes))[0].status === 'ready', 'two retries of a stopped deck at once: it ends ready');
}

await testDb.drop();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll upload recovery checks passed');
process.exit(failures ? 1 : 0);
