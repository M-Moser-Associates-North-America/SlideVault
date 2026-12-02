/**
 * Export acceptance checks (client acceptance PR-07), run against the synthetic fixtures.
 *
 *   npm run test:export
 *
 * Inspects the generated packages themselves:
 *  - only the selected slides, in the selected order; nothing else physically remains
 *  - text, tables and charts stay native and editable (never pictures of slides)
 *  - speaker notes, comments, source thumbnail and source-identifying properties are removed
 *  - slide size is preserved (4:3 stays 4:3); hidden source slides become visible when selected
 *  - no broken internal references (PowerPoint would offer to "repair" the file)
 *  - slides from several decks come back as a .zip with one valid .pptx per deck (FD-09)
 *  - invalid, stale and unknown requests are rejected with clear messages
 *  - source files are byte-for-byte unchanged
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { exportSelectedSlides, ExportValidationError, listSlides } from '../features/slide-vault/server/export-pptx';
import { readConfig } from '../features/slide-vault/server/config';
import type { LibraryIndex } from '../features/slide-vault/server/library-repository';
import { ServiceError } from '../features/slide-vault/server/http';
import { exportSlides, type UploadedDecks } from '../features/slide-vault/server/services/export';
import type { ExportableSlide } from '../features/slide-vault/server/pg-repository';

const FIXTURES = path.resolve(import.meta.dirname, '../tests/fixtures');
let failures = 0;
function check(ok: boolean, label: string, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const load = (name: string) => new Uint8Array(readFileSync(path.join(FIXTURES, name)));

async function slideXmls(pkg: Uint8Array) {
  const zip = await JSZip.loadAsync(pkg);
  return Promise.all((await listSlides(pkg)).map(async (s) => ({ ...s, xml: await zip.file(s.part)!.async('string') })));
}
const textOf = (xml: string) => (xml.match(/<a:t>([^<]*)<\/a:t>/g) ?? []).map((t) => t.slice(5, -6)).join(' ');

async function brokenReferences(zip: JSZip) {
  let broken = 0;
  for (const relsName of Object.keys(zip.files).filter((n) => n.endsWith('.rels'))) {
    const owner = relsName === '_rels/.rels' ? '' : relsName.replace(/_rels\/([^/]+)\.rels$/, '$1');
    const base = owner.includes('/') ? owner.slice(0, owner.lastIndexOf('/') + 1) : '';
    for (const m of (await zip.file(relsName)!.async('string')).matchAll(/<Relationship\b[^>]*>/g)) {
      if (/TargetMode="External"/.test(m[0])) continue;
      const target = m[0].match(/Target="([^"]+)"/)![1];
      const parts: string[] = [];
      for (const seg of (target.startsWith('/') ? target.slice(1) : base + target).split('/')) {
        if (seg === '..') parts.pop();
        else if (seg && seg !== '.') parts.push(seg);
      }
      if (!zip.file(parts.join('/'))) broken++;
    }
  }
  const ct = await zip.file('[Content_Types].xml')!.async('string');
  for (const m of ct.matchAll(/PartName="\/([^"]+)"/g)) if (!zip.file(m[1])) broken++;
  return broken;
}

const before = Object.fromEntries(readdirSync(FIXTURES).filter((f) => f.endsWith('.pptx')).map((f) => [f, sha(load(f))]));

// --- 1. text, picture, table, shapes: slides 4, 6, 1 of the capabilities deck -------------------------
{
  const source = load('northwind-capabilities.pptx');
  const src = await slideXmls(source);
  const pick = [4, 6, 1];
  const out = await exportSelectedSlides(source, pick);
  const zip = await JSZip.loadAsync(out);
  const got = await slideXmls(out);
  const names = Object.keys(zip.files);
  const allXml = (await Promise.all(names.filter((n) => n.endsWith('.xml')).map((n) => zip.file(n)!.async('string')))).join('\n');

  check(got.length === 3, 'lists exactly the 3 selected slides');
  check(got.every((s, i) => textOf(s.xml) === textOf(src[pick[i] - 1].xml)), 'slides appear in the selected order (4 → 6 → 1)');
  check(names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length === 3, 'package physically contains only 3 slides');
  check(got.every((s) => /<a:t>/.test(s.xml)), 'every slide keeps native, editable text');
  check(got[0].xml.includes('<a:tbl>'), 'the table stays a native PowerPoint table');
  check(got[1].xml.includes('prstGeom prst="roundRect"'), 'shapes stay native shapes');
  check(!allXml.includes('pricing guidance') && !allXml.includes('never export'), 'the unselected hidden slide and its notes are not in the file');
  check(!names.some((n) => n.startsWith('ppt/notesSlides/')), 'speaker notes removed');
  check(!names.some((n) => /comment|authors\.xml/i.test(n)), 'comments and comment authors removed');
  check(!names.includes('docProps/thumbnail.jpeg'), 'source cover thumbnail removed');
  const core = await zip.file('docProps/core.xml')!.async('string');
  check(core.includes('<dc:creator>SlideVault</dc:creator>') && !core.includes('fixtures'), 'author and title replaced with neutral values');
  const app = await zip.file('docProps/app.xml')!.async('string');
  check(app.includes('<Slides>3</Slides>') && !app.includes('Slide Titles'), 'properties no longer list the source slide titles');
  check((await brokenReferences(zip)) === 0, 'no broken internal references');
}

// --- 1b. a selected slide links to an unselected one (Alina's PR #4 review, comment #5) -----------------
// Slide 1 gets two slide-jump hyperlinks: one to slide 5 (the hidden "pricing guidance" slide whose notes say
// "never export") and one to slide 4. Only slides 1 and 4 are exported. Slide 5 and its notes must be
// physically absent, with notes off AND on, and the link to slide 4 (which is exported) must keep working.
{
  const zip = await JSZip.loadAsync(load('northwind-capabilities.pptx'));
  const relsPart = 'ppt/slides/_rels/slide1.xml.rels';
  const rels = await zip.file(relsPart)!.async('string');
  const slideRel = (id: string, n: number) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${n}.xml"/>`;
  zip.file(relsPart, rels.replace('</Relationships>', `${slideRel('rIdJump5', 5)}${slideRel('rIdJump4', 4)}</Relationships>`));
  const jump = (id: string) => `<a:hlinkClick r:id="${id}" action="ppaction://hlinksldjump"/></a:rPr>`;
  let n = 0;
  const slide1 = (await zip.file('ppt/slides/slide1.xml')!.async('string')).replace(/<\/a:rPr>/g, (m) =>
    ++n === 1 ? jump('rIdJump5') : n === 2 ? jump('rIdJump4') : m,
  );
  zip.file('ppt/slides/slide1.xml', slide1);
  const linked = await zip.generateAsync({ type: 'uint8array' });
  check(n >= 2 && (await listSlides(linked)).length === 6, 'test deck: slide 1 links to slides 5 and 4');

  for (const includeNotes of [false, true]) {
    const label = includeNotes ? '(notes on)' : '(notes off)';
    const out = await JSZip.loadAsync(await exportSelectedSlides(linked, [1, 4], { includeNotes }));
    const names = Object.keys(out.files);
    const allXml = (await Promise.all(names.filter((x) => /\.(xml|rels)$/.test(x)).map((x) => out.file(x)!.async('string')))).join('\n');
    check(names.filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x)).length === 2, `linked deck: package physically contains only the 2 selected slides ${label}`);
    check(!allXml.includes('pricing guidance'), `linked deck: the unselected linked slide is physically absent ${label}`);
    check(!allXml.includes('never export'), `linked deck: the unselected slide's notes are physically absent ${label}`);
    check((await brokenReferences(out)) === 0, `linked deck: no broken internal references ${label}`);

    // Every r:id used in an exported slide must exist in that slide's own relationships (else PowerPoint "repairs").
    const exported = await listSlides(await out.generateAsync({ type: 'uint8array' }));
    let dangling = 0;
    let keptJumps = 0;
    for (const s of exported) {
      const xml = await out.file(s.part)!.async('string');
      const relXml = (await out.file(s.part.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels'))?.async('string')) ?? '';
      for (const [, id] of xml.matchAll(/r:(?:id|embed|link)="([^"]+)"/g)) if (!relXml.includes(`Id="${id}"`)) dangling++;
      keptJumps += (xml.match(/hlinksldjump/g) ?? []).length;
    }
    check(dangling === 0, `linked deck: no slide uses a link id that is not in its relationships ${label}`);
    check(keptJumps === 1, `linked deck: the link to the exported slide 4 still works; the link to slide 5 is removed ${label}`);
  }
}

// --- 2. native chart -----------------------------------------------------------------------------------
{
  const out = await exportSelectedSlides(load('harbor-bank-proposal.pptx'), [3]);
  const zip = await JSZip.loadAsync(out);
  const [slide] = await slideXmls(out);
  const chartParts = Object.keys(zip.files).filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n));
  check(slide.xml.includes('<c:chart ') && chartParts.length === 1, 'the chart stays a native, editable chart');
  check(Object.keys(zip.files).some((n) => n.startsWith('ppt/embeddings/')), "the chart's data workbook is kept (data stays editable)");
  check((await brokenReferences(zip)) === 0, 'chart export has no broken references');
}

// --- 3. slide size and hidden slides ------------------------------------------------------------------
{
  const out = await exportSelectedSlides(load('legacy-case-study-4x3.pptx'), [2, 1]);
  const pres = await (await JSZip.loadAsync(out)).file('ppt/presentation.xml')!.async('string');
  check(pres.includes('cx="9144000" cy="6858000"'), '4:3 slides keep their 4:3 size (no stretching)');

  const hidden = await listSlides(await exportSelectedSlides(load('northwind-capabilities.pptx'), [5]));
  check(hidden.length === 1 && !hidden[0].hidden, 'a hidden source slide is visible when deliberately selected');
}

// --- 4. engine validation -----------------------------------------------------------------------------
for (const [bad, label] of [
  [[], 'empty selection'],
  [[0], 'slide 0'],
  [[99], 'slide 99'],
  [[1.5], 'a non-whole number'],
  [[1, 1], 'the same slide twice'],
] as const) {
  try {
    await exportSelectedSlides(load('northwind-capabilities.pptx'), [...bad]);
    check(false, `rejects ${label}`);
  } catch (e) {
    check(e instanceof ExportValidationError, `rejects ${label}`, (e as Error).message);
  }
}

// --- 5. service rules (IDs and versions) --------------------------------------------------------------
{
  check(readConfig({}).libraryDir === FIXTURES, 'default library is the synthetic fixtures');
  const indexFor = async (fileName: string) => {
    const bytes = load(fileName);
    const versionId = `ver_${sha(bytes).slice(0, 16)}`;
    return {
      id: `src_${fileName}`,
      title: fileName,
      fileName,
      versionId,
      sha256: sha(bytes),
      slides: (await listSlides(bytes)).map((s) => ({ id: `${fileName}#${s.number}`, number: s.number, title: `Slide ${s.number}`, text: '', hidden: s.hidden })),
    };
  };
  const index: LibraryIndex = {
    generatedAt: new Date().toISOString(),
    sources: [await indexFor('northwind-capabilities.pptx'), await indexFor('harbor-bank-proposal.pptx')],
  };
  const [nw, hb] = index.sources;
  const item = (s: (typeof index.sources)[number], n: number) => ({ slideId: `${s.fileName}#${n}`, sourceVersionId: s.versionId });
  const request = (items: ReturnType<typeof item>[]) => ({ format: 'pptx' as const, fidelityPolicy: 'preserve-source' as const, items });

  const ok = await exportSlides(index, request([item(nw, 3), item(nw, 2)]));
  check((await listSlides(ok.bytes)).length === 2, 'service exports a valid ID-based request');
  check(ok.fileName === 'SlideVault-export.pptx' && ok.contentType.endsWith('presentationml.presentation') && ok.deckCount === 1,
    'one deck downloads as SlideVault-export.pptx');

  // Slides from two decks, interleaved: one .pptx per deck in a .zip, each keeping its own selected order
  const mixed = await exportSlides(index, request([item(hb, 2), item(nw, 4), item(hb, 1), item(nw, 1)]));
  check(mixed.fileName === 'SlideVault-export.zip' && mixed.contentType === 'application/zip' && mixed.deckCount === 2,
    'slides from two decks download as SlideVault-export.zip');
  const bundle = await JSZip.loadAsync(mixed.bytes);
  const entries = Object.keys(bundle.files).sort();
  check(entries.length === 2 && entries[0].startsWith('1 - ') && entries[1].startsWith('2 - ') && entries.every((n) => n.endsWith('.pptx')),
    'the zip holds two .pptx files, numbered in the order their decks were first selected', entries.join(' | '));
  check(entries[0].includes('(slides 2, 1)') && entries[1].includes('(slides 4, 1)'), 'file names list each deck\'s slide numbers', entries.join(' | '));
  const hbOut = await bundle.file(entries[0])!.async('uint8array');
  const nwOut = await bundle.file(entries[1])!.async('uint8array');
  check((await listSlides(hbOut)).length === 2 && (await listSlides(nwOut)).length === 2, 'each file holds only its deck\'s selected slides');
  const [hbSrc, nwSrc] = [await slideXmls(load('harbor-bank-proposal.pptx')), await slideXmls(load('northwind-capabilities.pptx'))];
  const [hbGot, nwGot] = [await slideXmls(hbOut), await slideXmls(nwOut)];
  check(textOf(hbGot[0].xml) === textOf(hbSrc[1].xml) && textOf(nwGot[0].xml) === textOf(nwSrc[3].xml),
    'each file keeps the selected order of its own slides (2 → 1, 4 → 1)');
  check((await brokenReferences(await JSZip.loadAsync(hbOut))) === 0 && (await brokenReferences(await JSZip.loadAsync(nwOut))) === 0,
    'files inside the zip have no broken internal references');

  const expectError = async (label: string, items: ReturnType<typeof item>[], status: number) => {
    try {
      await exportSlides(index, request(items));
      check(false, label);
    } catch (e) {
      check(e instanceof ServiceError && e.status === status, label, (e as Error).message);
    }
  };
  await expectError('rejects the same slide twice across a mixed selection (400)', [item(nw, 1), item(hb, 1), item(nw, 1)], 400);
  await expectError('rejects an outdated version (400)', [{ slideId: `${nw.fileName}#1`, sourceVersionId: 'ver_outdated' }], 400);
  await expectError('rejects an unknown slide (400)', [{ slideId: 'sld_unknown', sourceVersionId: nw.versionId }], 400);

  // Alina's review #17: the index entry was made from one file, then another file was put at the same path.
  // Here the index records Harbor Bank's hash for northwind-capabilities.pptx, as if Northwind replaced it later.
  const replaced: LibraryIndex = { ...index, sources: [{ ...nw, sha256: hb.sha256 }, hb] };
  try {
    await exportSlides(replaced, request([item(nw, 1)]));
    check(false, 'a file replaced at the indexed path is refused, not exported as the old selection (409)');
  } catch (e) {
    check(e instanceof ServiceError && e.status === 409 && e.code === 'CONFLICT',
      'a file replaced at the indexed path is refused, not exported as the old selection (409)', (e as Error).message);
  }
  const noHash: LibraryIndex = { ...index, sources: [{ ...nw, sha256: '' }, hb] };
  try {
    await exportSlides(noHash, request([item(nw, 1)]));
    check(false, 'a deck with no recorded hash is refused rather than exported unverified (409)');
  } catch (e) {
    check(e instanceof ServiceError && e.status === 409, 'a deck with no recorded hash is refused rather than exported unverified (409)', (e as Error).message);
  }
}

// --- 5b. uploaded decks (Postgres + storage), using a fake store instead of a real Supabase project ---
{
  const northwindBytes = load('northwind-capabilities.pptx');
  const deckId = '11111111-1111-4111-8111-111111111111';
  const up = (n: number, extra: Partial<ExportableSlide> = {}): ExportableSlide => ({
    slideId: `00000000-0000-4000-8000-00000000000${n}`, slideNumber: n, title: `Uploaded slide ${n}`, deckId,
    deckTitle: 'Uploaded Northwind', deckVersionId: sha(northwindBytes), originalStorageKey: `${deckId}/original.pptx`, deckReady: true, ...extra,
  });
  const store: ExportableSlide[] = [up(1), up(2), up(3)];
  const loaded: string[] = [];
  const fake: UploadedDecks = {
    findSlides: async (ids) => store.filter((s) => ids.includes(s.slideId)),
    loadOriginal: async (key) => { loaded.push(key); return northwindBytes; },
  };
  const req = (items: { slideId: string; sourceVersionId: string }[]) => ({ format: 'pptx' as const, fidelityPolicy: 'preserve-source' as const, items });
  const pick = (s: ExportableSlide) => ({ slideId: s.slideId, sourceVersionId: s.deckVersionId });

  const one = await exportSlides(null, req([pick(store[2]), pick(store[0])]), fake);
  const srcXml = await slideXmls(northwindBytes);
  const gotXml = await slideXmls(one.bytes);
  check(one.fileName === 'SlideVault-export.pptx' && gotXml.length === 2 && textOf(gotXml[0].xml) === textOf(srcXml[2].xml),
    'uploaded deck: slides 3 and 1 download as one .pptx in the selected order, with no fixture index at all');
  check(loaded.length === 1 && loaded[0] === `${deckId}/original.pptx`, 'uploaded deck: the original is loaded once, from its storage key');

  // a fixture slide and an uploaded slide together -> a zip of two files
  const fixtureIndex: LibraryIndex = {
    generatedAt: new Date().toISOString(),
    sources: [{ id: 'src_hb', title: 'Harbor Bank', fileName: 'harbor-bank-proposal.pptx', versionId: 'ver_hb', sha256: sha(load('harbor-bank-proposal.pptx')),
      slides: [{ id: 'hb#1', number: 1, title: 'Slide 1', text: '', hidden: false }] }],
  } as LibraryIndex;
  const both = await exportSlides(fixtureIndex, req([{ slideId: 'hb#1', sourceVersionId: 'ver_hb' }, pick(store[1])]), fake);
  const bothZip = await JSZip.loadAsync(both.bytes);
  check(both.fileName === 'SlideVault-export.zip' && Object.keys(bothZip.files).length === 2,
    'a fixture slide plus an uploaded slide download as a zip of two files', Object.keys(bothZip.files).join(' | '));

  const expectUploadError = async (label: string, items: { slideId: string; sourceVersionId: string }[], status: number, store2 = fake) => {
    try {
      await exportSlides(null, req(items), store2);
      check(false, label);
    } catch (e) {
      check(e instanceof ServiceError && e.status === status, label, (e as Error).message);
    }
  };
  await expectUploadError('uploaded deck: rejects an outdated version (400)', [{ slideId: store[0].slideId, sourceVersionId: 'old_hash' }], 400);
  await expectUploadError('uploaded deck: rejects a slide from a deck that is still processing (400)', [pick(store[0])], 400,
    { ...fake, findSlides: async () => [up(1, { deckReady: false })] });
  await expectUploadError('uploaded deck: rejects an unknown slide (400)', [{ slideId: '99999999-9999-4999-8999-999999999999', sourceVersionId: 'x' }], 400);
  await expectUploadError('uploaded deck: different bytes under the same storage key are refused (409, review #17)', [pick(store[0])], 409,
    { ...fake, loadOriginal: async () => load('harbor-bank-proposal.pptx') });
  await expectUploadError('uploaded deck: storage outage gives a clear try-again error (503)', [pick(store[0])], 503,
    { ...fake, loadOriginal: async () => { throw new Error('storage down'); } });
}

// --- 6. sources untouched -----------------------------------------------------------------------------
check(Object.entries(before).every(([f, h]) => sha(load(f)) === h), 'all source decks unchanged (SHA-256 identical)');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll export checks passed');
process.exit(failures ? 1 : 0);
