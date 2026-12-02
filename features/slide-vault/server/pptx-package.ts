import 'server-only';
import type JSZip from 'jszip';
import { DOMParser, XMLSerializer, type Document, type Element } from '@xmldom/xmldom';

/**
 * Reading a .pptx package: XML namespaces, relationship parsing and part resolution, shared by
 * export-pptx.ts (one deck, trimmed to the picked slides) and combine-pptx.ts (several decks into one),
 * so both read a package the same way (Alina's review of PR #4, comment #36).
 */

export const NS = {
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
};

/** Relationship types SlideVault acts on. */
export const REL = {
  slide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
  slideMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
  notesSlide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide',
  thumbnail: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail',
};

/** The part that holds the slide list, slide size and masters. */
export const PRESENTATION = 'ppt/presentation.xml';

export const parse = (xml: string): Document => new DOMParser().parseFromString(xml, 'application/xml');
export const serialize = (doc: Document): string => new XMLSerializer().serializeToString(doc);
export const elements = (doc: Document | Element, ns: string, name: string): Element[] =>
  Array.from(doc.getElementsByTagNameNS(ns, name)) as Element[];

/** "ppt/slides/slide1.xml" -> "ppt/slides/_rels/slide1.xml.rels" ("" = package root) */
export const relsPathFor = (part: string) => {
  if (part === '') return '_rels/.rels';
  const i = part.lastIndexOf('/');
  return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`;
};

/** The folder of a part, with a trailing slash ("" for the package root). */
export const dirOf = (part: string) => (part.includes('/') ? part.slice(0, part.lastIndexOf('/') + 1) : '');

/** Resolve a relationship Target relative to the part that owns the .rels file. */
export const resolveTarget = (owner: string, target: string) => {
  if (target.startsWith('/')) return target.slice(1);
  const out: string[] = [];
  for (const seg of (dirOf(owner) + target).split('/')) {
    if (seg === '..') out.pop();
    else if (seg !== '.' && seg !== '') out.push(seg);
  }
  return out.join('/');
};

/** The relative Target that points from `owner` to `part`. */
export const relativeTarget = (owner: string, part: string) => {
  const from = dirOf(owner).split('/').filter(Boolean);
  const to = part.split('/');
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...Array(from.length - i).fill('..'), ...to.slice(i)].join('/');
};

export type Rel = { el: Element; id: string; type: string; target: string; external: boolean };

/** A part's relationships, with the parsed .rels document so callers can edit and write it back. Null when it has none. */
export async function readRels(zip: JSZip, owner: string): Promise<{ doc: Document; rels: Rel[] } | null> {
  const file = zip.file(relsPathFor(owner));
  if (!file) return null;
  const doc = parse(await file.async('string'));
  const rels = elements(doc, NS.rel, 'Relationship').map((el) => ({
    el,
    id: el.getAttribute('Id') ?? '',
    type: el.getAttribute('Type') ?? '',
    target: el.getAttribute('Target') ?? '',
    external: el.getAttribute('TargetMode') === 'External',
  }));
  return { doc, rels };
}

/** Slide parts of a package in slide-list order (as PowerPoint shows them), each with its p:sldId entry. */
export async function slideParts(zip: JSZip): Promise<{ part: string; sldId: Element }[]> {
  const pres = parse(await zip.file(PRESENTATION)!.async('string'));
  const rels = (await readRels(zip, PRESENTATION))!.rels;
  const byId = new Map(rels.map((r) => [r.id, resolveTarget(PRESENTATION, r.target)]));
  return elements(pres, NS.p, 'sldId').map((sldId) => ({ part: byId.get(sldId.getAttributeNS(NS.r, 'id') ?? '')!, sldId }));
}
