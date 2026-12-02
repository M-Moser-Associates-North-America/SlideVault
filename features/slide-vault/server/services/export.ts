import 'server-only';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ExportRequest } from '../../contracts/dto';
import { hasMmoserConfig } from '../config';
import { combineDecks, MixedSlideSizesError, UnverifiedSlideSizeError } from '../combine-pptx';
import { bundleDeckFiles, type DeckFile } from '../export-bundle';
import { exportSelectedSlides, ExportValidationError } from '../export-pptx';
import { ServiceError } from '../http';
import { findSlide, sourceFilePath, type LibraryIndex } from '../library-repository';
import { getSlidesForExport, type ExportableSlide } from '../pg-repository';
import { downloadOriginal } from '../storage';

export const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const ZIP_TYPE = 'application/zip';

export type ExportFile = {
  bytes: Uint8Array;
  fileName: string;
  contentType: string;
  deckCount: number;
  /** Set when a combined file was asked for but a .zip was sent instead, saying why (FD-21) */
  note?: string;
};

/**
 * Where uploaded decks live (Postgres records + the private slide-originals bucket).
 * Passed in so tests can use a fake instead of a real Supabase project.
 */
export type UploadedDecks = {
  findSlides(slideIds: string[]): Promise<ExportableSlide[]>;
  loadOriginal(storageKey: string): Promise<Uint8Array>;
};


/** The real uploaded-deck store. On a checkout without Supabase set up, it simply has no slides. */
export const supabaseUploadedDecks: UploadedDecks = {
  findSlides: async (ids) => (hasMmoserConfig() ? getSlidesForExport(ids) : []),
  loadOriginal: downloadOriginal,
};

/** One selected slide, wherever it came from. */
type Resolved = {
  deckKey: string;
  deckTitle: string;
  slideNumber: number;
  loadDeck: () => Promise<Uint8Array>;
  /** SHA-256 of the exact file the selection was made from: the version it pins (review #17) */
  expectedSha256: string;
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * Validate an export request, then build the download. Slides can come from the fixture
 * library index, from uploaded decks in Postgres, or both in one selection.
 *
 *  - Slides from one deck: one .pptx, in the selected order.
 *  - Slides from several decks: a .zip with one .pptx per deck (FD-09). Each file keeps the selected
 *    order of its own slides; files are numbered in the order their decks first appear.
 *
 * Each original is checked against the SHA-256 its selection pinned before any slide is copied, so a file
 * replaced at the same path or storage key can never stand in for the version that was selected (409).
 *
 * Prototype limits, recorded in docs/DECISIONS.md:
 *  - FD-03: the file is built in the request and returned directly (no job queue yet)
 *  - FD-05 (rule kept): each slide at most once per export
 */
export async function exportSlides(
  index: LibraryIndex | null,
  request: ExportRequest,
  uploaded: UploadedDecks = supabaseUploadedDecks,
): Promise<ExportFile> {
  if (request.format !== 'pptx') throw new ServiceError(400, 'BAD_REQUEST', 'Only "pptx" export is available.');
  if (request.fidelityPolicy !== 'preserve-source')
    throw new ServiceError(400, 'BAD_REQUEST', 'Only the "preserve-source" fidelity policy is available.');
  if (!Array.isArray(request.items) || request.items.length === 0)
    throw new ServiceError(400, 'INVALID_SELECTION', 'Select at least one slide.');
  if (request.items.some((item) => typeof item?.slideId !== 'string'))
    throw new ServiceError(400, 'INVALID_SELECTION', 'A selected slide is no longer in the library. Remove it and try again.');

  // Anything not in the fixture index is looked up among uploaded decks, in one query.
  const notInIndex = request.items.filter((item) => !(index && findSlide(index, item.slideId))).map((item) => item.slideId);
  const uploadedById = new Map((notInIndex.length ? await uploaded.findSlides(notInIndex) : []).map((s) => [s.slideId, s]));

  const resolved: Resolved[] = request.items.map((item) => {
    const fixture = index ? findSlide(index, item.slideId) : null;
    if (fixture) {
      if (fixture.source.versionId !== item.sourceVersionId)
        throw new ServiceError(400, 'INVALID_SELECTION', `"${fixture.slide.title}" has a newer version. Re-add it and try again.`);
      // A PDF has no editable slides to copy: say so rather than fail, and never pass a picture off as PowerPoint.
      if (/\.pdf$/i.test(fixture.source.fileName))
        throw new ServiceError(400, 'INVALID_SELECTION', `"${fixture.slide.title}" comes from a PDF, so it can't be downloaded as editable PowerPoint. Remove it to download the rest.`);
      const file = sourceFilePath(fixture.source);
      return {
        deckKey: `fixture:${fixture.source.id}`,
        deckTitle: fixture.source.title,
        slideNumber: fixture.slide.number,
        loadDeck: async () => new Uint8Array(await readFile(file)),
        expectedSha256: fixture.source.sha256,
      };
    }
    const up = uploadedById.get(item.slideId);
    if (!up) throw new ServiceError(400, 'INVALID_SELECTION', 'A selected slide is no longer in the library. Remove it and try again.');
    if (!up.deckReady)
      throw new ServiceError(400, 'INVALID_SELECTION', `"${up.deckTitle}" is still processing or failed to process. Try again once it's ready.`);
    if (up.deckVersionId !== item.sourceVersionId)
      throw new ServiceError(400, 'INVALID_SELECTION', `"${up.title}" has a newer version. Re-add it and try again.`);
    return {
      deckKey: `upload:${up.deckId}`,
      deckTitle: up.deckTitle,
      slideNumber: up.slideNumber,
      loadDeck: () => uploaded.loadOriginal(up.originalStorageKey),
      // An uploaded deck's version id is the SHA-256 of its original (services/upload.ts).
      expectedSha256: up.deckVersionId,
    };
  });

  // Group by deck, keeping the order decks first appear and the selected order within each deck.
  const groups = new Map<string, { first: Resolved; slideNumbers: number[] }>();
  for (const r of resolved) {
    const group = groups.get(r.deckKey) ?? { first: r, slideNumbers: [] };
    group.slideNumbers.push(r.slideNumber);
    groups.set(r.deckKey, group);
  }

  const files: DeckFile[] = [];
  for (const { first, slideNumbers } of groups.values()) {
    let original: Uint8Array;
    try {
      original = await first.loadDeck();
    } catch (e) {
      console.error('Could not load original deck for export', e);
      throw new ServiceError(503, 'EXPORT_FAILED', `Couldn't load "${first.deckTitle}" right now. Please try again.`);
    }
    // The selection was checked against the index; now check the bytes too. If the file at that path was replaced
    // after the deck was indexed, never export the replacement under the old selection (Alina's review #17).
    if (!first.expectedSha256 || sha256(original) !== first.expectedSha256.toLowerCase())
      throw new ServiceError(409, 'CONFLICT', `"${first.deckTitle}" has changed since its slides were added. Re-add them and try again.`);
    try {
      files.push({ deckTitle: first.deckTitle, slideNumbers, bytes: await exportSelectedSlides(original, slideNumbers) });
    } catch (e) {
      if (e instanceof ExportValidationError) throw new ServiceError(400, 'INVALID_SELECTION', e.message);
      throw e;
    }
  }

  if (files.length === 1) return { bytes: files[0].bytes, fileName: 'SlideVault-export.pptx', contentType: PPTX_TYPE, deckCount: 1 };

  // One combined .pptx across decks, in the selected order (FD-21), when asked for.
  let note: string | undefined;
  if (request.combine === true) {
    const deckIndex = new Map([...groups.keys()].map((key, i) => [key, i]));
    const order = resolved.map((r) => ({ deck: deckIndex.get(r.deckKey)!, slide: groups.get(r.deckKey)!.slideNumbers.indexOf(r.slideNumber) + 1 }));
    try {
      const bytes = await combineDecks(files, order);
      return { bytes, fileName: 'SlideVault-export.pptx', contentType: PPTX_TYPE, deckCount: files.length };
    } catch (e) {
      if (!(e instanceof MixedSlideSizesError)) throw e;
      note = e instanceof UnverifiedSlideSizeError
        ? 'The slide size of one of these decks could not be confirmed, so they come as separate files in a .zip.'
        : 'These decks use different slide sizes (4:3 and 16:9), so they come as separate files in a .zip.';
    }
  }
  return { bytes: await bundleDeckFiles(files), fileName: 'SlideVault-export.zip', contentType: ZIP_TYPE, deckCount: files.length, note };
}
