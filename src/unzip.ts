import { join, normalize, resolve, sep } from "node:path";

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const STORED = 0;
const DEFLATED = 8;

/** The EOCD sits at the end, after a comment of at most 65535 bytes. */
function findEndOfCentralDirectory(view: DataView): number {
  const min = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let i = view.byteLength - 22; i >= min; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) return i;
  }
  throw new Error("Not a ZIP archive: no end-of-central-directory record");
}

export type ZipEntry = {
  name: string;
  /** Uncompressed bytes, inflated on demand. */
  data(): Uint8Array;
};

/**
 * Read a ZIP archive's central directory.
 *
 * Sizes come from the central directory rather than the local header: entries
 * written with a streaming data descriptor leave the local header's sizes zero.
 */
export function readZip(buffer: ArrayBuffer): ZipEntry[] {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const eocd = findEndOfCentralDirectory(view);
  const count = view.getUint16(eocd + 10, true);

  const entries: ZipEntry[] = [];
  let p = view.getUint32(eocd + 16, true);

  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== CENTRAL_SIG) {
      throw new Error(`Corrupt ZIP: bad central directory header at offset ${p}`);
    }
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localHeader = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));

    entries.push({
      name,
      data() {
        // The local header repeats the name and carries its own extra field,
        // both of which may differ in length from the central directory's.
        const localNameLen = view.getUint16(localHeader + 26, true);
        const localExtraLen = view.getUint16(localHeader + 28, true);
        const start = localHeader + 30 + localNameLen + localExtraLen;
        if (method === STORED) return bytes.subarray(start, start + uncompressedSize);
        if (method === DEFLATED) {
          // ZIP stores a bare deflate stream, with no zlib header.
          return Bun.inflateSync(bytes.subarray(start, start + compressedSize), {
            windowBits: -15,
          });
        }
        throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
      },
    });

    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Extract a ZIP archive to `destDir`, dropping `stripPrefix` from every path.
 * Returns the number of files written.
 */
export async function unzipTo(
  buffer: ArrayBuffer,
  destDir: string,
  stripPrefix = "",
): Promise<number> {
  const root = resolve(destDir);
  let written = 0;

  for (const entry of readZip(buffer)) {
    if (entry.name.endsWith("/")) continue; // directory marker
    if (stripPrefix && !entry.name.startsWith(stripPrefix)) continue;

    const relative = normalize(entry.name.slice(stripPrefix.length));
    // Zip-slip guard: a crafted "../" entry must not escape the destination.
    const target = resolve(join(root, relative));
    if (target !== root && !target.startsWith(root + sep)) {
      throw new Error(`Refusing to extract outside the destination: ${entry.name}`);
    }

    await Bun.write(target, entry.data()); // creates parent directories
    written++;
  }
  return written;
}
