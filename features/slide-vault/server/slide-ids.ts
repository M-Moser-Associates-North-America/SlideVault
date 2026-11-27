import { createHash } from 'node:crypto';

/**
 * The one rule for file-backed slide ids (Alina's review of PR #4, comment #37). A slide's id comes from its deck
 * file's SHA-256 and its slide number, so the same file gives the same ids wherever it is read. Used by ingest
 * (scripts/ingest.mts), the look importer (look-files.ts, scripts/import-looks.mts) and the story importer
 * (scripts/import-story-data.mts): before, each had its own copy, and only the look importer lowercased the hash.
 *
 * DO NOT CHANGE the output: every look file, reading and story import matches slides by these ids.
 * `npm run test:file-clues` pins known values and fails if any of them change.
 * No server-only import: the import scripts run outside the app and share it.
 */
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The deck version id: `ver_` and the first 16 hex characters of the file's SHA-256 (any case). */
export const fileVersionId = (fileHash: string): string => `ver_${fileHash.toLowerCase().slice(0, 16)}`;

/** The slide id: `sld_` and 16 hex characters of SHA-256("<version id>:<slide number>"). */
export const fileSlideId = (fileHash: string, slideNumber: number): string => `sld_${sha256(`${fileVersionId(fileHash)}:${slideNumber}`).slice(0, 16)}`;
