import 'server-only';
import JSZip from 'jszip';
import { NS, REL, PRESENTATION, parse, serialize, elements, relsPathFor, resolveTarget, readRels, slideParts, type Rel } from './pptx-package';

/**
 * Build a client-ready .pptx containing ONLY the requested slides, in the requested order.
 *
 * Works on a copy of the source package (the source bytes are never modified):
 *  1. rewrite the slide list (p:sldIdLst) to the selection order
 *  2. drop relationships to unselected slides, comments and (by default) speaker notes
 *  3. garbage-collect every part no longer reachable from the package root,
 *     so unselected slides, their media and notes are physically removed
 *  4. replace document properties that would leak the source deck (author, slide titles, cover thumbnail)
 *
 * Limitation (v1): one source deck per export, and each slide at most once.
 */

// Reviewer comments and comment authors are internal; never ship them.
const isCommentRel = (type: string) => /\/(comments|commentAuthors|authors)$/i.test(type);

export class ExportValidationError extends Error {}

export type ExportOptions = { includeNotes?: boolean };

/** Remove hyperlink actions (click / hover) that use one of these relationship ids; everything else is kept. */
function removeLinksTo(slideXml: string, relIds: Set<string>): string {
  const doc = parse(slideXml);
  for (const name of ['hlinkClick', 'hlinkHover', 'hlinkMouseOver']) {
    for (const el of elements(doc, NS.a, name)) {
      if (relIds.has(el.getAttributeNS(NS.r, 'id') ?? '')) el.parentNode!.removeChild(el);
    }
  }
  return serialize(doc);
}

export type SourceSlide = { number: number; part: string; hidden: boolean };

/** Ordered slide list of a deck, as PowerPoint shows it (1-based numbers). */
export async function listSlides(source: Uint8Array): Promise<SourceSlide[]> {
  const zip = await JSZip.loadAsync(source);
  const out: SourceSlide[] = [];
  for (const [i, { part }] of (await slideParts(zip)).entries()) {
    const slideXml = await zip.file(part)!.async('string');
    out.push({ number: i + 1, part, hidden: /<p:sld\b[^>]*\sshow="0"/.test(slideXml) });
  }
  return out;
}

export async function exportSelectedSlides(
  source: Uint8Array,
  slideNumbers: number[],
  opts: ExportOptions = {},
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(source); // independent copy; `source` is never written
  const presPart = PRESENTATION;
  const presDoc = parse(await zip.file(presPart)!.async('string'));
  const presRels = (await readRels(zip, presPart))!;
  const sldIdLst = elements(presDoc, NS.p, 'sldIdLst')[0];
  const sldIds = elements(presDoc, NS.p, 'sldId');

  // ---- validate ------------------------------------------------------------
  if (!Array.isArray(slideNumbers) || slideNumbers.length === 0)
    throw new ExportValidationError('Select at least one slide.');
  if (slideNumbers.some((n) => !Number.isInteger(n) || n < 1 || n > sldIds.length))
    throw new ExportValidationError(`Slide numbers must be whole numbers from 1 to ${sldIds.length}.`);
  if (new Set(slideNumbers).size !== slideNumbers.length)
    throw new ExportValidationError('Each slide can be used once per export in this version.');

  // ---- 1. slide list in selection order ---------------------------------------
  const keptRelIds = new Set<string>();
  const ordered = slideNumbers.map((n) => sldIds[n - 1]);
  for (const el of sldIds) sldIdLst.removeChild(el);
  for (const el of ordered) {
    sldIdLst.appendChild(el);
    keptRelIds.add(el.getAttributeNS(NS.r, 'id') ?? '');
  }

  // ---- 2. drop relationships we don't ship ------------------------------------
  for (const r of presRels.rels) {
    if ((r.type === REL.slide && !keptRelIds.has(r.id)) || isCommentRel(r.type)) {
      presRels.doc.documentElement!.removeChild(r.el);
    }
  }
  zip.file(presPart, serialize(presDoc));
  zip.file(relsPathFor(presPart), serialize(presRels.doc));

  const keptSlideParts = new Set(
    [...keptRelIds].map((relId) => resolveTarget(presPart, presRels.rels.find((r) => r.id === relId)!.target)),
  );
  for (const slidePart of keptSlideParts) {
    // A selected slide should be visible in the export even if it was hidden in the source.
    let slideXml = (await zip.file(slidePart)!.async('string')).replace(/(<p:sld\b[^>]*?)\sshow="0"/, '$1');
    const sr = await readRels(zip, slidePart);
    if (sr) {
      // A selected slide can link to another slide (a "jump to slide" hyperlink or action button). A link to
      // an unselected slide would carry that slide, its notes and media into the file, so the link is cut and
      // the click action that used it is removed; the text or shape stays, it just stops being a link.
      // Links to slides that are in this export keep working (Alina's PR #4 review, comment #5).
      const cutLinkIds = new Set<string>();
      for (const r of sr.rels) {
        const toUnselectedSlide = r.type === REL.slide && !r.external && !keptSlideParts.has(resolveTarget(slidePart, r.target));
        if (toUnselectedSlide) cutLinkIds.add(r.id);
        if (toUnselectedSlide || isCommentRel(r.type) || (!opts.includeNotes && r.type === REL.notesSlide)) {
          sr.doc.documentElement!.removeChild(r.el);
        }
      }
      zip.file(relsPathFor(slidePart), serialize(sr.doc));
      if (cutLinkIds.size) slideXml = removeLinksTo(slideXml, cutLinkIds);
    }
    zip.file(slidePart, slideXml);
  }

  // Drop the source deck's cover thumbnail from the package root.
  const rootRels = (await readRels(zip, ''))!;
  for (const r of rootRels.rels) if (r.type === REL.thumbnail) rootRels.doc.documentElement!.removeChild(r.el);
  zip.file('_rels/.rels', serialize(rootRels.doc));

  // ---- 3. garbage-collect unreachable parts ------------------------------------
  // Only permitted dependencies are followed: a slide only if it was selected, and speaker notes only for a
  // selected slide when notes are included. Layouts, masters, themes, media, charts and fonts are followed as
  // before. So even a link that step 2 did not cut cannot pull an unselected slide or its notes back in.
  const permitted = (owner: string, r: Rel, target: string) => {
    if (r.type === REL.slide) return keptSlideParts.has(target);
    if (r.type === REL.notesSlide) return !!opts.includeNotes && keptSlideParts.has(owner);
    return !isCommentRel(r.type);
  };
  const reachable = new Set<string>();
  const queue = [''];
  while (queue.length) {
    const owner = queue.shift()!;
    const rels = await readRels(zip, owner);
    if (!rels) continue;
    for (const r of rels.rels) {
      if (r.external) continue;
      const target = resolveTarget(owner, r.target);
      if (!permitted(owner, r, target)) continue;
      if (!reachable.has(target) && zip.file(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }
  const removed: string[] = [];
  for (const name of Object.keys(zip.files)) {
    const f = zip.files[name];
    if (!f || f.dir || name === '[Content_Types].xml' || name.endsWith('.rels')) continue; // !f: removed earlier in this loop
    if (!reachable.has(name)) {
      zip.remove(name);
      zip.remove(relsPathFor(name));
      removed.push(name);
    }
  }
  // Remove any orphaned .rels whose owner part is gone.
  for (const name of Object.keys(zip.files)) {
    if (!name.endsWith('.rels') || name === '_rels/.rels') continue;
    const owner = name.replace(/_rels\/([^/]+)\.rels$/, '$1');
    if (!zip.file(owner)) zip.remove(name);
  }
  const ctDoc = parse(await zip.file('[Content_Types].xml')!.async('string'));
  for (const o of elements(ctDoc, NS.ct, 'Override')) {
    const part = (o.getAttribute('PartName') ?? '').replace(/^\//, '');
    if (!zip.file(part)) ctDoc.documentElement!.removeChild(o);
  }
  zip.file('[Content_Types].xml', serialize(ctDoc));

  // ---- 4. neutral document properties ------------------------------------------
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  if (zip.file('docProps/core.xml')) {
    zip.file(
      'docProps/core.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title></dc:title><dc:creator>SlideVault</dc:creator><cp:lastModifiedBy>SlideVault</cp:lastModifiedBy><cp:revision>1</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`,
    );
  }
  if (zip.file('docProps/app.xml')) {
    zip.file(
      'docProps/app.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>SlideVault</Application><Slides>${slideNumbers.length}</Slides></Properties>`,
    );
  }

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
