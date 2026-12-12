import { describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import {
  embedCaptureMeta,
  embedMediaMeta,
  embedPngText,
  readCaptureMeta,
  readMediaMeta,
  readPngText,
} from "./pngMeta.js";

/** Minimal valid 1×1 RGBA PNG for pure unit tests without ffmpeg. */
function tinyPng(text?: string): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, "ascii");
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    t.copy(out, 4);
    data.copy(out, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) c = crcTable[(c ^ out[i]!) & 0xff]! ^ (c >>> 8);
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(Buffer.from([0, 20, 20, 20, 255]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    ...(text ? [chunk("tEXt", Buffer.from(text))] : []),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("pngMeta", () => {
  it("embeds and reads tEXt metadata idempotently while preserving PNG dimensions", () => {
    const base = tinyPng();
    const withMeta = embedPngText(base, "scarlet:test", "hello world");
    expect(withMeta).toEqual(tinyPng("scarlet:test\0hello world"));
    expect(withMeta.readUInt32BE(16)).toBe(1);
    expect(withMeta.readUInt32BE(20)).toBe(1);
    expect(readPngText(withMeta, "scarlet:test")).toBe("hello world");
    expect(readPngText(withMeta, "scarlet:other")).toBeUndefined();

    const replaced = embedPngText(withMeta, "scarlet:test", "updated");
    expect(readPngText(replaced, "scarlet:test")).toBe("updated");
    expect(replaced).toEqual(tinyPng("scarlet:test\0updated"));
  });

  it("round-trips capture and media metadata and ignores non-PNG input", () => {
    const base = tinyPng();
    const captureMeta = {
      cssWidth: 1920,
      scale: 4,
      headingFontPx: 36,
      bodyFontPx: 16,
      contentWidth: 1120,
      blocks: [{ l: 0.2, t: 0.2, r: 0.8, b: 0.4, fs: 16, chars: 180 }],
    };
    const capPng = embedCaptureMeta(base, captureMeta);
    expect(readCaptureMeta(capPng)).toEqual(captureMeta);

    const mediaMeta = { mediaId: "med_screen", t: 741.8, area: [0.1, 0.2, 0.9, 0.8] as [number, number, number, number] };
    const medPng = embedMediaMeta(base, mediaMeta);
    expect(readMediaMeta(medPng)).toEqual(mediaMeta);

    const notPng = Buffer.from("not-a-png");
    expect(embedCaptureMeta(notPng, captureMeta)).toBe(notPng);
    expect(readCaptureMeta(notPng)).toBeUndefined();
    expect(readMediaMeta(notPng)).toBeUndefined();
  });
});
