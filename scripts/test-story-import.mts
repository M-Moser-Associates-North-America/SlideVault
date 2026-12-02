/**
 * The story import (scripts/import-story-data.mts) against a LOCAL test database, in a schema made for this run
 * (Alina's review of PR #4, #12). Runs the real script, the way people do, on synthetic decks and data files:
 *  - a revision with the same name and slide count but slides reordered gets each reviewed row on the slide its words
 *    fit, not on the slide with its old number
 *  - a same-name deck with no rows that have enough words isn't matched by number at all
 *  - an import of the AI's reading only never clears what a person confirmed
 *
 *   SV_DB_HOST=localhost SV_DB_SSL=disable SV_DB_PORT=... SV_DB_USER=... SV_DB_PASSWORD=... npm run test:story-import
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { disposableSchema } from './lib/test-database';

const env = process.env;
if (!['localhost', '127.0.0.1'].includes(env.SV_DB_HOST ?? '') || env.SV_DB_SSL !== 'disable') {
  console.log('Skipped: test:story-import only runs against a local test database (SV_DB_HOST=localhost, SV_DB_SSL=disable).');
  process.exit(0);
}
const testDb = await disposableSchema('story_import');
for (const k of ['SV_SUPABASE_URL', 'SV_SUPABASE_PUBLISHABLE_KEY', 'SV_STORAGE_EMAIL', 'SV_STORAGE_PASSWORD', 'SV_STORAGE_BUCKET', 'SV_STORAGE_PREFIX']) env[k] ??= 'unused-in-this-test';

const { sql } = await import('../features/slide-vault/server/db');
const { fileSlideId } = await import('../features/slide-vault/server/slide-ids');

let failures = 0;
function check(ok: boolean, label: string, detail: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail !== '' ? ` — ${JSON.stringify(detail)}` : ''}`);
}
const root = path.resolve(import.meta.dirname, '..');
await sql(readFileSync(path.join(root, 'features/slide-vault/server/sql/schema.sql'), 'utf8'));
const work = mkdtempSync(path.join(tmpdir(), 'sv-story-import-'));
const run = async (...args: string[]) =>
  (await promisify(execFile)(process.execPath, ['--import', 'tsx', path.join(root, 'scripts/import-story-data.mts'), ...args], { env, encoding: 'utf8', cwd: root })).stdout;

// Synthetic decks: every client, name and sentence is invented.
const deck = async (fileName: string, client: string, hash: string, texts: string[]) => {
  const [d] = await sql<{ id: string }>(
    `insert into decks (client, title, source_path, source_filename, file_path, file_hash, status, slide_count) values ($1, $2, $3, $3, $4, $5, 'ready', $6) returning id`,
    [client, fileName.replace(/\.pptx$/, ''), fileName, `test/${hash}.pptx`, hash, texts.length],
  );
  for (const [i, t] of texts.entries()) await sql('insert into slides (deck_id, slide_number, title, text) values ($1, $2, $3, $4)', [d.id, i + 1, t.split(':')[0], t]);
  return d.id;
};
const slideOf = async (deckId: string, n: number) =>
  (await sql<{ story_role: string | null; flags: string[]; story_status: string | null; shows: string | null; reuse_status: string | null }>(
    'select story_role, flags, story_status, shows, reuse_status from slides where deck_id = $1 and slide_number = $2', [deckId, n]))[0];

const TEXTS = [
  'Cover: Kestrel Harbour workplace proposal prepared for the leadership team',
  'Our approach: discovery workshops, space planning, stakeholder interviews and a phased delivery plan',
  'Fees and pricing: confidential commercial terms, payment schedule, rates for each project stage',
  'Case study: Brightwater campus refit delivered across three floors with acoustic zoning and new lighting',
];
// The deck in the database is a later revision: slides 2 and 3 swapped places, same name, same count.
const revised = await deck('Kestrel Harbour proposal.pptx', 'Kestrel Harbour', 'a'.repeat(64), [TEXTS[0], TEXTS[2], TEXTS[1], TEXTS[3]]);
// Image-only slides (too few words to check), same name and count as the sheet.
const pictures = await deck('Photo appendix.pptx', 'Kestrel Harbour', 'b'.repeat(64), ['Photo', 'Photo', 'Photo']);

// The reviewed sheet was made from the ORIGINAL order: row 3 is the fees slide, marked internal only.
const header = 'deck,slide,client,text_excerpt,reviewed_role,reuse_status,reviewed_type,flags';
const rows = [
  ['Kestrel Harbour proposal.pptx', 1, 'Kestrel Harbour', TEXTS[0], 'opening', 'reuse', 'Cover', ''],
  ['Kestrel Harbour proposal.pptx', 2, 'Kestrel Harbour', TEXTS[1], 'approach', 'reuse', 'Approach', ''],
  ['Kestrel Harbour proposal.pptx', 3, 'Kestrel Harbour', TEXTS[2], 'fees', 'never reuse', 'Fees', 'internal only'],
  ['Kestrel Harbour proposal.pptx', 4, 'Kestrel Harbour', TEXTS[3], 'proof', 'reuse', 'Case study', ''],
  ['Photo appendix.pptx', 1, 'Kestrel Harbour', 'Photo', 'proof', 'reuse', 'Photo', 'internal only'],
  ['Photo appendix.pptx', 2, 'Kestrel Harbour', 'Photo', 'proof', 'reuse', 'Photo', ''],
  ['Photo appendix.pptx', 3, 'Kestrel Harbour', 'Photo', 'proof', 'reuse', 'Photo', ''],
];
const q = (v: unknown) => `"${String(v).replace(/"/g, '""')}"`;
const csvFile = path.join(work, 'reviewed.csv');
writeFileSync(csvFile, [header, ...rows.map((r) => r.map(q).join(','))].join('\n'));
const dataDir = path.join(work, 'data');
rmSync(dataDir, { recursive: true, force: true });
await import('node:fs').then((fs) => fs.mkdirSync(dataDir));

const out = await run('--data', dataDir, '--csv', csvFile, '--yes');
const fees = await slideOf(revised, 2); // where the fees slide is now
const approach = await slideOf(revised, 3); // where the approach slide is now
check(fees.story_role === 'fees' && fees.flags.includes('internal only') && fees.reuse_status === 'never reuse',
  'reordered revision: the "internal only" restriction lands on the fees slide, now slide 2', fees);
check(approach.story_role === 'approach' && !approach.flags.includes('internal only'),
  'reordered revision: the approach slide (now 3) does not get the fees slide\'s restriction', approach);
check(/slides reordered, so matched by the words/.test(out), 'the dry-run report says the deck was reordered and matched by words', out.split('\n').find((l) => l.includes('Kestrel Harbour proposal')));
const photo = await slideOf(pictures, 1);
check(photo.story_role === null && photo.flags.length === 0, 'same name and count but no words to check: not matched by number, nothing assigned', photo);

// An import with only the AI's reading for a slide a person confirmed: the reviewed fields stay.
const scanOnly = path.join(work, 'scan-only');
await import('node:fs').then((fs) => fs.mkdirSync(scanOnly));
writeFileSync(path.join(scanOnly, 'discover-scan.json'), JSON.stringify({
  [fileSlideId('a'.repeat(64), 2)]: { role: 'approach', topics: ['pricing'], shows: 'A table of rates', convinces: 'Clear costs', confidence: 'uncertain' },
}));
await run('--data', scanOnly, '--yes');
const after = await slideOf(revised, 2);
check(after.story_status === 'confirmed' && after.story_role === 'fees' && after.flags.includes('internal only') && after.reuse_status === 'never reuse',
  'AI-only import: a confirmed slide keeps its reviewed role, reuse and restriction', after);
check(after.shows === 'A table of rates', 'AI-only import: the AI\'s own reading is still updated on it', after.shows);

// A reviewed update does replace reviewed fields.
const reviewedJson = path.join(work, 'reviewed-json');
await import('node:fs').then((fs) => fs.mkdirSync(reviewedJson));
writeFileSync(path.join(reviewedJson, 'slide-metadata.json'), JSON.stringify({ [fileSlideId('a'.repeat(64), 2)]: { role: 'pricing', reuse: 'ask first', flags: ['internal only', 'check rates'] } }));
await run('--data', reviewedJson, '--yes');
const replaced = await slideOf(revised, 2);
check(replaced.story_role === 'pricing' && replaced.reuse_status === 'ask first' && replaced.flags.includes('check rates'), 'a reviewed update replaces the reviewed fields', replaced);

rmSync(work, { recursive: true, force: true });
await testDb.drop();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll story import checks passed');
process.exit(failures ? 1 : 0);
