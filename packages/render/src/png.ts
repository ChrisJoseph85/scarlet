/** PNG framing shared by page captures, embedded metadata and motion graphics. */
import { crc32, inflateSync } from "node:zlib";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Views of each complete chunk, including the original bytes for lossless metadata edits. */
export function* pngChunks(png: Buffer) {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("Not a PNG picture.");
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at);
    if (end > png.length) throw new Error("A PNG picture ends early.");
    yield { type: png.toString("ascii", at + 4, at + 8), data: png.subarray(at + 8, end - 4), bytes: png.subarray(at, end) };
    at = end;
  }
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Leave image data compressed so a tall capture can stream its rows a piece at a time. */
export function pngImage(png: Buffer) {
  if (png.length < 33) throw new Error("Not a PNG picture.");
  let header: Buffer | undefined;
  let hasTrns = false;
  const idat: Buffer[] = [];
  for (const { type, data } of pngChunks(png)) {
    if (type === "IHDR") {
      if (data.length < 13) throw new Error("A PNG picture ends early.");
      header = data;
    } else if (type === "tRNS") hasTrns = true;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (!header) throw new Error("A PNG picture has no pixels.");
  return {
    width: header.readUInt32BE(0), height: header.readUInt32BE(4),
    bitDepth: header[8]!, colorType: header[9]!, interlace: header[12]!, hasTrns, idat,
  };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode a stored row (filter byte followed by pixels) against the previous row, or zeros for the first. */
export function unfilterRow(row: Buffer, prior: Uint8Array, channels: 3 | 4, out: Uint8Array): void {
  const filter = row[0]!;
  if (filter === 0) {
    out.set(row.subarray(1));
  } else if (filter === 1) {
    for (let i = 0; i < out.length; i++) out[i] = (row[i + 1]! + (i >= channels ? out[i - channels]! : 0)) & 0xff;
  } else if (filter === 2) {
    for (let i = 0; i < out.length; i++) out[i] = (row[i + 1]! + prior[i]!) & 0xff;
  } else if (filter === 3 || filter === 4) {
    for (let i = 0; i < out.length; i++) {
      const left = i >= channels ? out[i - channels]! : 0, up = prior[i]!;
      const predicted = filter === 3 ? (left + up) >> 1 : paeth(left, up, i >= channels ? prior[i - channels]! : 0);
      out[i] = (row[i + 1]! + predicted) & 0xff;
    }
  } else {
    throw new Error(`A PNG picture has an unknown row filter ${filter}.`);
  }
}

/** Only discard a graphic's alpha channel when every pixel is known to be opaque. */
export function pngIsFullyOpaque(png: Buffer): boolean {
  try {
    const { width, height, bitDepth, colorType, interlace, hasTrns, idat } = pngImage(png);
    if (!width || !height) return false;
    if (colorType === 0 || colorType === 2) return !hasTrns;
    if (colorType !== 6 || bitDepth !== 8 || interlace !== 0 || !idat.length) return false;
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * 4;
    if (raw.length < height * (stride + 1)) return false;
    let prev = new Uint8Array(stride), curr = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      const start = y * (stride + 1);
      unfilterRow(raw.subarray(start, start + stride + 1), prev, 4, curr);
      for (let i = 3; i < stride; i += 4) if (curr[i] !== 255) return false;
      [prev, curr] = [curr, prev];
    }
    return true;
  } catch {
    return false;
  }
}
