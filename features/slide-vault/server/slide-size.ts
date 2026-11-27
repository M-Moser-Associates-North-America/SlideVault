import 'server-only';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';

const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';

/**
 * The slide size in presentation.xml (p:sldSz, in EMU), read as XML: any attribute order, any namespace prefix.
 * Null when it is missing or not two positive whole numbers. Shared by upload (readSlideSize) and combining decks
 * (combine-pptx.ts), so both read a size the same way (Alina's review of PR #4, comment #22: a regex that expected
 * cx before cy turned valid decks into "unknown").
 */
export function slideDimensions(presentationXml: string): { cx: number; cy: number } | null {
  let doc;
  try {
    doc = new DOMParser({ onError: () => {} }).parseFromString(presentationXml, 'application/xml');
  } catch {
    return null;
  }
  const el = doc.getElementsByTagNameNS(P_NS, 'sldSz')[0];
  if (!el) return null;
  const whole = (v: string | null) => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : null);
  const cx = whole(el.getAttribute('cx'));
  const cy = whole(el.getAttribute('cy'));
  return cx && cy ? { cx, cy } : null;
}

/** Reads the deck's slide size from presentation.xml and classifies it as 16:9 or 4:3. */
export async function readSlideSize(pptx: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(pptx);
  const xml = await zip.file('ppt/presentation.xml')?.async('string');
  const size = xml ? slideDimensions(xml) : null;
  if (!size) return 'unknown';
  const ratio = size.cx / size.cy;
  const closestTo = (target: number) => Math.abs(ratio - target);
  return closestTo(16 / 9) <= closestTo(4 / 3) ? '16:9' : '4:3';
}
