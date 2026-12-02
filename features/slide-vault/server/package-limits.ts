/**
 * Limits on what is inside a .pptx before anything unpacks or converts it (Alina's review #2; FD-93).
 *
 * A .pptx is a zip. The upload guard (upload-guard.ts) already caps the file's size and checks it really is a zip;
 * this reads only the zip's table of contents (the central directory at the end of the file), which costs nothing to
 * read, and turns the file away when unpacking it would be unreasonable: too many parts, too many bytes once unpacked,
 * or one part that unpacks to far more than it takes up (a "zip bomb"). Nothing is decompressed here.
 *
 * Settings (env.example), all optional:
 *   SV_PPTX_MAX_PARTS        most parts in one package           (default 20,000)
 *   SV_PPTX_MAX_UNZIPPED_MB  most bytes once unpacked, in MB     (default 4,096)
 *   SV_PPTX_MAX_RATIO        most a large part may expand, x     (default 200; parts under 1 MB unpacked are not checked)
 */

export class PackageLimitError extends Error {
  constructor(
    message: string,
    /** 413 when the package is simply too big once unpacked, 422 when it isn't a readable package */
    readonly status: 413 | 422,
  ) {
    super(message);
    this.name = 'PackageLimitError';
  }
}

export type PackageLimits = { maxParts: number; maxUnzippedBytes: number; maxRatio: number };

const num = (v: string | undefined, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

export function packageLimits(env: Record<string, string | undefined> = process.env): PackageLimits {
  return {
    maxParts: num(env.SV_PPTX_MAX_PARTS, 20_000, 10, 1_000_000),
    maxUnzippedBytes: num(env.SV_PPTX_MAX_UNZIPPED_MB, 4096, 1, 65_536) * 1024 * 1024,
    maxRatio: num(env.SV_PPTX_MAX_RATIO, 200, 2, 100_000),
  };
}

export type PackageSummary = { parts: number; unzippedBytes: number };

const RATIO_FLOOR = 1024 * 1024;

/** Read the zip's table of contents and check it against the limits. Throws PackageLimitError; returns a summary. */
export function checkPackageLimits(bytes: Uint8Array, limits: PackageLimits = packageLimits()): PackageSummary {
  const bad = (why: string) => new PackageLimitError(`This file is not a readable PowerPoint package (${why}).`, 422);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o: number) => view.getUint16(o, true);
  const u32 = (o: number) => view.getUint32(o, true);
  const u64 = (o: number) => Number(view.getBigUint64(o, true));

  // End of central directory: the last 22 bytes, or up to 64 KB earlier when there is a file comment.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
    if (u32(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad('no zip directory');

  let entries = u16(eocd + 10);
  let cdSize = u32(eocd + 12);
  let cdOffset = u32(eocd + 16);
  // Large packages use the zip64 record, found through the locator just before the end record.
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || u32(loc) !== 0x07064b50) throw bad('missing zip64 locator');
    const z64 = u64(loc + 8);
    if (z64 + 56 > bytes.length || u32(z64) !== 0x06064b50) throw bad('missing zip64 directory');
    entries = u64(z64 + 32);
    cdSize = u64(z64 + 40);
    cdOffset = u64(z64 + 48);
  }
  if (entries > limits.maxParts)
    throw new PackageLimitError(`This file has ${entries.toLocaleString('en-US')} parts inside; the most allowed is ${limits.maxParts.toLocaleString('en-US')}.`, 413);
  if (cdOffset + cdSize > bytes.length) throw bad('directory outside the file');

  let unzipped = 0;
  let p = cdOffset;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > bytes.length || u32(p) !== 0x02014b50) throw bad('damaged directory');
    let compressed = u32(p + 20);
    let size = u32(p + 24);
    const nameLen = u16(p + 28);
    const extraLen = u16(p + 30);
    const commentLen = u16(p + 32);
    // Sizes too big for 32 bits are in the zip64 extra field, uncompressed size first.
    if (size === 0xffffffff || compressed === 0xffffffff) {
      let e = p + 46 + nameLen;
      const end = e + extraLen;
      while (e + 4 <= end) {
        const id = u16(e);
        const len = u16(e + 2);
        if (id === 0x0001) {
          let f = e + 4;
          if (size === 0xffffffff) { size = u64(f); f += 8; }
          if (compressed === 0xffffffff) compressed = u64(f);
          break;
        }
        e += 4 + len;
      }
    }
    unzipped += size;
    if (unzipped > limits.maxUnzippedBytes)
      throw new PackageLimitError(`This file unpacks to more than ${Math.round(limits.maxUnzippedBytes / 1048576).toLocaleString('en-US')} MB, the most allowed.`, 413);
    if (size >= RATIO_FLOOR && size > Math.max(compressed, 1) * limits.maxRatio)
      throw new PackageLimitError('A part of this file unpacks to far more than its size, which PowerPoint files never do, so it was not opened.', 413);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { parts: entries, unzippedBytes: unzipped };
}
