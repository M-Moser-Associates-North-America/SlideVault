/**
 * Render one PNG preview per slide (hidden slides included) with LibreOffice + poppler.
 * Runs on a temporary copy; the source package is never modified.
 * Needs `soffice` and `pdftoppm` on the PATH (override soffice with the SOFFICE variable).
 *
 * The converters run as separate processes, never blocking the server (Alina's review #2):
 *  - each has a time limit, SV_RENDER_TIMEOUT_SEC (default 600), and is killed when it runs over
 *  - at most SV_RENDER_CONCURRENCY run at once (default 2); the rest wait their turn
 *  - LibreOffice uses a profile of its own per slot, so one stuck run can't hold up another or the
 *    person's own LibreOffice
 * Callers check the package's limits (server/package-limits.ts) before calling this.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { listSlides } from '../../../features/slide-vault/server/export-pptx';

// Brand fonts are often not installed, and LibreOffice then falls back to a serif.
// For previews only, map them to the fallbacks the design system lists. Exports keep the original fonts.
const fontSwap = (xml: string) =>
  xml
    .replace(/typeface="(Untitled Sans[^"]*|Helvetica Neue|Maison Neue)"/g, 'typeface="Arial"')
    .replace(/typeface="Bebas Neue[^"]*"/g, 'typeface="Arial Narrow"');

const envNumber = (v: string | undefined, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return v && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
export const renderTimeoutMs = () => envNumber(process.env.SV_RENDER_TIMEOUT_SEC, 600, 5, 7200) * 1000;
const renderSlots = () => envNumber(process.env.SV_RENDER_CONCURRENCY, 2, 1, 16);

export class RenderTimeoutError extends Error {
  constructor(seconds: number) {
    super(`Making the slide pictures took longer than ${seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`}, so it was stopped.`);
    this.name = 'RenderTimeoutError';
  }
}

/** Run one converter with the time limit; a run that goes over is killed outright. */
function run(command: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error) => {
      if (!error) return resolve();
      if ((error as { killed?: boolean }).killed || error.signal === 'SIGKILL') return reject(new RenderTimeoutError(Math.round(timeoutMs / 1000)));
      reject(new Error(`${path.basename(command)} failed: ${error.message.split('\n')[0]}`));
    });
  });
}

// A small queue so only a few renders run at once; each holds a numbered slot (and that slot's LibreOffice profile).
const free: number[] = [];
let made = 0;
const waiting: ((slot: number) => void)[] = [];
async function takeSlot(): Promise<number> {
  if (free.length) return free.pop()!;
  if (made < renderSlots()) return made++;
  return new Promise((resolve) => waiting.push(resolve));
}
function giveBack(slot: number) {
  const next = waiting.shift();
  if (next) next(slot);
  else free.push(slot);
}

/** Writes `${outDir}/${fileNameFor(n)}` for every slide number n. */
export async function renderPreviews(pptx: Uint8Array, outDir: string, fileNameFor: (slideNumber: number) => string) {
  const slot = await takeSlot();
  const work = mkdtempSync(path.join(tmpdir(), 'slidevault-render-'));
  try {
    const copy = await JSZip.loadAsync(pptx);
    for (const name of Object.keys(copy.files).filter((n) => /^ppt\/(slides|slideLayouts|slideMasters|theme)\/[^/]+\.xml$/.test(n))) {
      copy.file(name, fontSwap(await copy.file(name)!.async('string')));
    }
    const slides = await listSlides(pptx);
    for (const s of slides) {
      // Renderers skip hidden slides; un-hide them in the copy so every slide gets a preview.
      const xml = await copy.file(s.part)!.async('string');
      copy.file(s.part, xml.replace(/(<p:sld\b[^>]*?)\sshow="0"/, '$1'));
    }
    const deck = path.join(work, 'deck.pptx');
    writeFileSync(deck, await copy.generateAsync({ type: 'uint8array' }));
    // One time limit for the whole render, shared by both steps.
    const deadline = Date.now() + renderTimeoutMs();
    const left = () => Math.max(1000, deadline - Date.now());
    const profile = path.join(tmpdir(), `slidevault-lo-profile-${process.pid}-${slot}`);
    mkdirSync(profile, { recursive: true });
    await run(process.env.SOFFICE ?? 'soffice', [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', work, deck], left());
    await run('pdftoppm', ['-png', '-scale-to-x', '1280', '-scale-to-y', '-1', path.join(work, 'deck.pdf'), path.join(work, 'page')], left());

    const pages = readdirSync(work).filter((f) => /^page-\d+\.png$/.test(f));
    if (pages.length !== slides.length) throw new Error(`Rendered ${pages.length} previews for ${slides.length} slides`);
    for (const page of pages) {
      const n = Number(page.match(/-(\d+)\.png$/)![1]);
      renameSync(path.join(work, page), path.join(outDir, fileNameFor(n)));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    giveBack(slot);
  }
}
