import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pngIsFullyOpaque } from "./graphic.js";
import { embedPngText, readPngText } from "./pngMeta.js";
import { stackPngs } from "./pngStack.js";

type Picture = { width: number; height: number; channels: 3 | 4; pixels: Uint8Array };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/** A PNG of a picture with each row stored with the filter `filterOf` gives it, as Chrome stores rows with any. */
function encode(picture: Picture, filterOf: (y: number) => number, opts: { idatBytes?: number } = {}): Buffer {
  const { width, height, channels, pixels } = picture, stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const filter = filterOf(y), out = y * (stride + 1);
    raw[out] = filter;
    for (let i = 0; i < stride; i++) {
      const x = pixels[y * stride + i]!, left = i >= channels ? pixels[y * stride + i - channels]! : 0;
      const up = y ? pixels[(y - 1) * stride + i]! : 0, upLeft = y && i >= channels ? pixels[(y - 1) * stride + i - channels]! : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter]!;
      raw[out + 1 + i] = (x - predicted) & 0xff;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const data = deflateSync(raw), size = opts.idatBytes ?? data.length, idat: Buffer[] = [];
  for (let at = 0; at < data.length; at += size) idat.push(chunk("IDAT", data.subarray(at, at + size)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), ...idat, chunk("IEND", Buffer.alloc(0))]);
}

/** The picture a PNG holds, read independently of the code under test. */
function decode(png: Buffer): Picture {
  let width = 0, height = 0, channels: 3 | 4 = 3;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); channels = data[9] === 6 ? 4 : 3; }
    if (type === "IDAT") idat.push(data);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = width * channels, pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[y * stride + i - channels]! : 0, up = y ? pixels[(y - 1) * stride + i]! : 0;
      const upLeft = y && i >= channels ? pixels[(y - 1) * stride + i - channels]! : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter]!;
      pixels[y * stride + i] = (raw[y * (stride + 1) + 1 + i]! + predicted) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/** Noise, so every filter has something to predict and nothing compresses away. */
function noise(width: number, height: number, channels: 3 | 4, seed: number): Picture {
  const pixels = new Uint8Array(width * height * channels);
  let s = seed;
  for (let i = 0; i < pixels.length; i++) { s = (s * 1103515245 + 12345) >>> 0; pixels[i] = s >>> 24; }
  return { width, height, channels, pixels };
}

describe("joining pictures top to bottom", () => {
  it("keeps every pixel of each piece, whatever filter a piece's first row was stored with", async () => {
    const top = noise(37, 5, 3, 1), bottom = noise(37, 6, 3, 2);
    for (let first = 0; first <= 4; first++) {
      const joined = decode(await stackPngs([encode(top, y => (y + 2) % 5), encode(bottom, y => y ? (first + y) % 5 : first)]));
      expect([joined.width, joined.height, joined.channels]).toEqual([37, 11, 3]);
      expect(Buffer.from(joined.pixels).equals(Buffer.concat([top.pixels, bottom.pixels]))).toBe(true);
    }
  });

  it("reads rows that span the pieces of compressed data, across many pieces", async () => {
    const pieces = [noise(1000, 70, 3, 3), noise(1000, 90, 3, 4), noise(1000, 3, 3, 5)];
    const joined = decode(await stackPngs(pieces.map((p, n) => encode(p, y => (y + n) % 5, { idatBytes: 7919 }))));
    expect(joined.height).toBe(163);
    expect(Buffer.from(joined.pixels).equals(Buffer.concat(pieces.map(p => p.pixels)))).toBe(true);
  });

  it("gives a piece without alpha opaque alpha when another piece has it", async () => {
    const solid = noise(9, 4, 3, 6), clear = noise(9, 3, 4, 7);
    const joined = decode(await stackPngs([encode(solid, y => y % 5), encode(clear, y => (y + 3) % 5)]));
    expect([joined.height, joined.channels]).toEqual([7, 4]);
    const expected = new Uint8Array(9 * 7 * 4);
    for (let i = 0; i < 9 * 4; i++) expected.set([...solid.pixels.subarray(i * 3, i * 3 + 3), 255], i * 4);
    expected.set(clear.pixels, 9 * 4 * 4);
    expect(Buffer.from(joined.pixels).equals(Buffer.from(expected))).toBe(true);
  });

  it("refuses pictures it can't join", async () => {
    await expect(stackPngs([encode(noise(4, 2, 3, 8), () => 0), encode(noise(5, 2, 3, 9), () => 0)])).rejects.toThrow(/different widths/);
    await expect(stackPngs([Buffer.from("not a picture")])).rejects.toThrow(/Not a PNG/);
    await expect(stackPngs([])).rejects.toThrow(/No pictures/);
  });
});

describe("PNG graphics and captures", () => {
  it("checks every alpha byte across filtered rows and split chunks, even after tagging or joining", async () => {
    const image = noise(17, 5, 4, 9);
    for (let i = 3; i < image.pixels.length; i += 4) image.pixels[i] = 255;
    const packed = () => encode(image, y => y, { idatBytes: 7 });
    const opaque = embedPngText(packed(), "scarlet:test", "星");
    expect(readPngText(opaque, "scarlet:test")).toBe("星");
    expect(pngIsFullyOpaque(opaque)).toBe(true);
    const rgb = encode(noise(17, 3, 3, 10), () => 4);
    expect(pngIsFullyOpaque(await stackPngs([rgb, opaque]))).toBe(true);
    for (let y = 0; y < image.height; y++) {
      const alpha = (y + 1) * image.width * 4 - 1;
      image.pixels[alpha] = 254;
      expect(pngIsFullyOpaque(packed())).toBe(false);
      image.pixels[alpha] = 255;
    }
  });

  it("keeps alpha for RGB transparency keys and unknown filters, and preserves each reader's error policy", async () => {
    const rgb = encode(noise(4, 2, 3, 11), () => 0);
    expect(pngIsFullyOpaque(rgb)).toBe(true);
    const keyed = Buffer.concat([rgb.subarray(0, 33), chunk("tRNS", Buffer.alloc(6)), rgb.subarray(33)]);
    expect(pngIsFullyOpaque(keyed)).toBe(false);
    expect(pngIsFullyOpaque(encode(noise(4, 2, 4, 12), () => 5))).toBe(false);

    const truncated = rgb.subarray(0, 46);
    expect(pngIsFullyOpaque(truncated)).toBe(false);
    expect(embedPngText(truncated, "key", "value")).toBe(truncated);
    expect(readPngText(truncated, "key")).toBeUndefined();
    await expect(stackPngs([truncated])).rejects.toThrow(/ends early/);
  });
});
