import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkZipFits, fileEntry, openZip, textEntry, writeZip, type ZipEntry } from "./zip.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-zip-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function made() {
  writeFileSync(join(dir, "clip.bin"), Buffer.alloc(200_000, 7));
  const file = join(dir, "made.zip");
  const entries = [textEntry("kit.json", "héllo ".repeat(1000)), await fileEntry("files/clïp.bin", join(dir, "clip.bin"))];
  writeFileSync(file, Buffer.concat(await Readable.from(writeZip(entries)).toArray()));
  return file;
}

it("reads back what it wrote", async () => {
  const zip = await openZip(await made());
  try {
    expect(zip.names).toEqual(["kit.json", "files/clïp.bin"]);
    expect((await zip.read("kit.json", 10_000)).toString()).toBe("héllo ".repeat(1000));
    expect((await zip.read("files/clïp.bin", 200_000)).equals(Buffer.alloc(200_000, 7))).toBe(true);
  } finally { await zip.close(); }
});

it.skipIf(process.platform === "win32")("writes an archive other programs open", async () => {
  expect(execFileSync("unzip", ["-t", await made()], { encoding: "utf8" })).toContain("No errors detected");
});

it("stops an entry that unpacks past what was asked for", async () => {
  const zip = await openZip(await made());
  try { await expect(zip.read("kit.json", 100)).rejects.toThrow(/too large/); } finally { await zip.close(); }
});

it("refuses a file that isn't an archive, or one cut short", async () => {
  const file = join(dir, "note.txt");
  writeFileSync(file, "not a zip");
  await expect(openZip(file)).rejects.toThrow(/isn’t a kit/);
  const whole = await made();
  writeFileSync(file, (await import("node:fs")).readFileSync(whole).subarray(0, 500));
  await expect(openZip(file)).rejects.toThrow(/isn’t a kit/);
});

// Sizes as a kit of large files would have them, without writing gigabytes: nothing here reads a file.
const big = (name: string, size: number): ZipEntry => ({ name, size, crc: 0, sha256: "", file: join(dir, "never-read.bin") });

it("bounds the directory independently of media size, on both read and write", async () => {
  const file = join(dir, "large-index.zip");
  const size = 32 * 1024 * 1024 + 1;
  writeFileSync(file, "");
  truncateSync(file, size);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt32LE(size, 12);
  appendFileSync(file, end);
  await expect(openZip(file).then(zip => zip.close())).rejects.toMatchObject({ status: 413, code: "kit_too_large" });
  const many = Array.from({ length: 1024 }, (_, i) => big(i + "é".repeat(16_384), 0));
  expect(() => checkZipFits(many)).toThrow(expect.objectContaining({ status: 413, code: "kit_too_large" }));
  expect(() => checkZipFits([big("é".repeat(32_768), 0)])).toThrow(expect.objectContaining({ status: 413, code: "kit_too_large" }));
  expect(() => checkZipFits([big("large.mp4", size * 10)])).not.toThrow();
});

it("rejects a directory record whose name extends beyond the list", async () => {
  const file = join(dir, "truncated-name.zip");
  const record = Buffer.alloc(46);
  record.writeUInt32LE(0x02014b50);
  record.writeUInt16LE(1, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(record.length, 12);
  writeFileSync(file, Buffer.concat([record, end]));
  await expect(openZip(file).then(zip => zip.close())).rejects.toMatchObject({ code: "not_a_kit" });
});

it("refuses a kit past what a zip can hold before any of it is written", async () => {
  // Together past 4 GB, though each file is under it.
  const over = [big("files/a.mov", 3 * 2 ** 30), big("files/b.mov", 2 ** 30 + 1)];
  expect(() => checkZipFits(over)).toThrow(expect.objectContaining({ status: 413, code: "kit_too_large", message: expect.stringMatching(/up to 4 GB/) }));
  // One file past 4 GB on its own.
  expect(() => checkZipFits([big("files/c.mov", 2 ** 32)])).toThrow(expect.objectContaining({ status: 413, code: "kit_too_large" }));
  // More files than a zip's count can say.
  const many = Array.from({ length: 0xffff }, (_, i) => ({ ...textEntry(`files/${i}.txt`, ""), packed: Buffer.alloc(0) }));
  expect(() => checkZipFits(many)).toThrow(expect.objectContaining({ status: 413, code: "kit_too_large" }));
  expect(() => checkZipFits(many.slice(1))).not.toThrow();
  expect(() => checkZipFits([big("files/d.mov", 2 ** 31)])).not.toThrow();

  // The writer says so too, before its first byte, rather than failing part-way through.
  const chunks = writeZip(over);
  await expect(chunks.next()).rejects.toMatchObject({ status: 413, code: "kit_too_large" });
});
