import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractSlides } from '../../../../workers/slide-vault/processors/extract-text';
import { renderPreviews } from '../../../../workers/slide-vault/processors/render-previews';
import type { DeckSummary, UploadDeckMeta } from '../../contracts/dto';
import { ServiceError } from '../http';
import { describeChanges, detailsToAdd } from '../deck-details';
import { fileClueLooks } from '../../../../workers/slide-vault/processors/file-clues';
import { claimStoppedDeck, fillEmptySlideLooks, findDeckByHash, insertSlides, markDeckFailed, markDeckReady, reserveDeck, restartDeck, touchDeckJob, updateDeckDetails } from '../pg-repository';
import { readFileFacts } from '../file-facts';
import { readSlideSize } from '../slide-size';
import { originalKeyFor, saveOriginal, uploadPreview } from '../storage';
import { assertUploadPackage } from '../upload-guard';
import { cachedPreviewDir } from './upload-preview';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * What the file itself says each new slide looks like (a table, a SmartArt org chart or process, the office map),
 * saved with the slides so search by look covers every upload with no tools run by hand (FD-100). Never fails the
 * upload: a deck is saved whether or not its looks can be, and the look tools and looks:import can fill them later.
 */
async function saveFileClueLooks(deckId: string, bytes: Uint8Array, slides: { number: number; text: string }[]): Promise<void> {
  try {
    await fillEmptySlideLooks(deckId, await fileClueLooks(bytes, new Map(slides.map((s) => [s.number, s.text]))));
  } catch (e) {
    console.warn('Slide looks could not be saved for this upload (run npm run db:setup if the looks column is missing); search finds its slides by words.', e instanceof Error ? e.message : e);
  }
}

/** What processUpload stores files with; tests pass a stand-in instead of M Moser's bucket. */
export type UploadStore = {
  originalKeyFor: (fileHash: string) => string;
  saveOriginal: (key: string, bytes: Uint8Array) => Promise<void>;
  savePreview: (deckId: string, slideNumber: number, bytes: Uint8Array) => Promise<string>;
};
export const bucketStore: UploadStore = { originalKeyFor, saveOriginal, savePreview: uploadPreview };

/** How long a deck can go without word from the upload working on it before a retry may take it over (minutes). */
export const uploadLeaseMinutes = (env: Record<string, string | undefined> = process.env) => {
  const n = Number(env.SV_UPLOAD_LEASE_MIN);
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 15;
};
/** How often a running upload says it is still alive. */
const HEARTBEAT_MS = 60_000;

const inProgress = (title: string) =>
  new ServiceError(409, 'CONFLICT', `"${title}" is being uploaded right now. If that upload was stopped, try again in ${uploadLeaseMinutes()} minutes and it will carry on from where it got to.`);

/**
 * Store a .pptx unchanged, split it into slide records, and save everything in Postgres
 * (docs/foundry/SLIDE_RECORD.md). Runs in the request (FD-03), but every step is recorded on the deck so an upload
 * that stops part-way can be finished by running it again (Alina's review #3, #13):
 *
 *  1. Validate first: the package limits, then the slides, slide size and file details are read before anything is
 *     stored, so a file that can't be read leaves nothing behind (422).
 *  2. Reserve: one deck row keyed by the file's SHA-256, "processing" and held by this upload, with its storage key
 *     worked out from that hash. A second upload of the same file at the same time finds it and gets 409 "being
 *     uploaded right now" instead of storing a second copy.
 *  3. Work: the original goes to its hash key (already there from an earlier attempt counts as done), then the slides
 *     and previews. The upload says it is alive every minute while it works.
 *  4. Finish: ready, or failed with the reason.
 *
 * Retrying the same file: a failed deck, or one left "processing" with no word for SV_UPLOAD_LEASE_MIN (the process
 * stopped), is taken over in one statement and finished under the same deck id and storage key, never as a new deck.
 *
 * uploadedBy: the signed-in person, when the request names one (FD-52); recorded with the deck.
 */
export async function processUpload(fileName: string, bytes: Uint8Array, meta: UploadDeckMeta, uploadedBy: string | null = null, store: UploadStore = bucketStore): Promise<DeckSummary> {
  if (!fileName.toLowerCase().endsWith('.pptx')) {
    throw new ServiceError(415, 'UNSUPPORTED_FILE_TYPE', 'Only .pptx files are accepted.');
  }
  // 1. Validate first (review #2, #13): nothing is stored for a file that can't be read.
  assertUploadPackage(bytes);
  let slides: Awaited<ReturnType<typeof extractSlides>>;
  let slideSize: Awaited<ReturnType<typeof readSlideSize>>;
  let facts: Awaited<ReturnType<typeof readFileFacts>>;
  try {
    slides = await extractSlides(bytes);
    if (slides.length === 0) throw new Error('it has no slides');
    slideSize = await readSlideSize(bytes);
    facts = await readFileFacts(bytes);
  } catch (e) {
    throw new ServiceError(422, 'UPLOAD_FAILED', `This file could not be read as a PowerPoint deck (${(e as Error).message}). Check it opens in PowerPoint and try again.`);
  }

  const fileHash = sha256(bytes);
  const existing = await findDeckByHash(fileHash);
  const changes = existing
    ? detailsToAdd(existing, { client: meta.clientName, year: meta.deckYear, category: meta.category, bestOfTheBest: meta.bestOfTheBest })
    : {};

  if (existing && existing.status !== 'ready') {
    // Failed, or stopped part-way: take it over and finish it under the same deck and storage key (review #3).
    if (!(await claimStoppedDeck(existing.id, uploadLeaseMinutes()))) throw inProgress(existing.title);
    if (describeChanges(changes).length) await updateDeckDetails(existing.id, changes);
    await restartDeck(existing.id);
    return runUpload(existing.id, existing.title, existing.filePath, bytes, slides, store);
  }

  if (existing) {
    // Same file from another folder (e.g. a Best of the Best copy of a past submittal): keep one
    // deck and add whatever this folder knows that the first one didn't (deck-details.ts, FD-11).
    const added = describeChanges(changes);
    if (added.length === 0) throw new ServiceError(409, 'DUPLICATE_DECK', `This file was already uploaded as "${existing.title}".`);
    await updateDeckDetails(existing.id, changes);
    return {
      id: existing.id,
      title: existing.title,
      status: existing.status,
      error: null,
      slideCount: existing.slideCount,
      alreadyUploaded: true,
      addedDetails: added,
    };
  }

  // 2. Reserve the record, and with it the storage key, before anything is stored (review #13).
  const title = fileName.replace(/\.pptx$/i, '');
  const deckId = randomUUID();
  const filePath = store.originalKeyFor(fileHash);
  const reserved = await reserveDeck({
    id: deckId,
    client: meta.clientName ?? 'Unknown client',
    year: meta.deckYear,
    category: meta.category,
    sourcePath: meta.folderPath ?? fileName,
    title,
    sourceFilename: fileName,
    filePath,
    fileHash,
    bestOfTheBest: meta.bestOfTheBest,
    slideSize,
    uploadedBy,
    createdBy: facts.createdBy,
    fileCreatedAt: facts.createdAt,
  });
  if (!reserved) {
    // Another upload of the same file reserved it a moment ago.
    const other = await findDeckByHash(fileHash);
    if (other?.status === 'ready') throw new ServiceError(409, 'DUPLICATE_DECK', `This file was already uploaded as "${other.title}".`);
    throw inProgress(other?.title ?? title);
  }
  return runUpload(deckId, title, filePath, bytes, slides, store);
}

/** 3 and 4: store the original at its key, then the slides; says it is alive meanwhile; ends ready or failed. */
async function runUpload(deckId: string, title: string, filePath: string, bytes: Uint8Array, slides: Awaited<ReturnType<typeof extractSlides>>, store: UploadStore): Promise<DeckSummary> {
  const heartbeat = setInterval(() => void touchDeckJob(deckId).catch(() => {}), HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    try {
      await store.saveOriginal(filePath, bytes);
    } catch (e) {
      const message = (e as Error).message || 'Could not store the original file.';
      await markDeckFailed(deckId, message).catch(() => {});
      throw new ServiceError(503, 'UPLOAD_FAILED', `${message} Upload the same file again to carry on.`);
    }
    return await processSlides(deckId, title, bytes, slides, store);
  } finally {
    clearInterval(heartbeat);
  }
}

/** Previews stored at the same time. Big decks have 50+ slides; all at once overwhelms the connection. */
const PREVIEW_UPLOADS_AT_ONCE = 4;

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return out;
}

/**
 * Split a stored deck into slide records with previews. The deck row exists (status "processing");
 * failures are recorded on it rather than only returned, so the library can show what went wrong
 * and the same upload can be run again to finish it.
 */
async function processSlides(deckId: string, title: string, bytes: Uint8Array, slides: Awaited<ReturnType<typeof extractSlides>>, store: UploadStore): Promise<DeckSummary> {
  try {
    // Pictures already rendered for this exact file by the upload preview (FD-54) are reused.
    const cached = cachedPreviewDir(sha256(bytes));
    const hasAll = !!cached && slides.every((s) => existsSync(path.join(cached, `${s.number}.png`)));
    const previewDir = hasAll ? cached! : mkdtempSync(path.join(tmpdir(), 'slidevault-upload-'));
    try {
      if (!hasAll) await renderPreviews(bytes, previewDir, (n) => `${n}.png`);
      const slideInputs = await inBatches(slides, PREVIEW_UPLOADS_AT_ONCE, async (slide) => {
        const previewBytes = new Uint8Array(readFileSync(path.join(previewDir, `${slide.number}.png`)));
        const thumbnailStorageKey = await store.savePreview(deckId, slide.number, previewBytes);
        return {
          slideNumber: slide.number,
          title: slide.title,
          extractedText: slide.text,
          thumbnailStorageKey,
          isHiddenInSource: slide.hidden,
        };
      });
      await insertSlides(deckId, slideInputs);
      await saveFileClueLooks(deckId, bytes, slides);
    } finally {
      if (!hasAll) rmSync(previewDir, { recursive: true, force: true });
    }

    await markDeckReady(deckId, slides.length);
    return { id: deckId, title, status: 'ready', error: null, slideCount: slides.length };
  } catch (e) {
    const message = (e as Error).message || 'Could not process this deck.';
    await markDeckFailed(deckId, message).catch(() => {});
    throw new ServiceError(422, 'UPLOAD_FAILED', message);
  }
}
