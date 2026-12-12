/** Just enough of the zip format to write an editing kit and read one back, one entry at a time. */
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { crc32, createInflateRaw, deflateRawSync } from "node:zlib";
import { badRequest, HttpError } from "./errors.js";

/** One file to write. Its size and checksum go before its bytes, so they are read first. */
export interface ZipEntry { name: string; size: number; crc: number; sha256: string; packed?: Buffer; file?: string }

const MAX_BYTES = 0xffffffff;
const MAX_ENTRIES = 0xffff;
// Media streams independently. The directory of names and offsets is held in memory in both directions.
const MAX_DIRECTORY_BYTES = 32 * 1024 * 1024;
const notKit = () => badRequest("not_a_kit", "That file isn’t a kit Scarlet can read.");

function checkDirectorySize(size: number) {
  if (size > MAX_DIRECTORY_BYTES) throw new HttpError(413, "kit_too_large", "The kit’s file list is too large. Split the kit into smaller parts.");
}

export function textEntry(name: string, text: string): ZipEntry {
  const data = Buffer.from(text);
  return { name, size: data.length, crc: crc32(data), sha256: createHash("sha256").update(data).digest("hex"), packed: deflateRawSync(data) };
}

export async function fileEntry(name: string, file: string): Promise<ZipEntry> {
  const hash = createHash("sha256");
  let crc = 0, size = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    crc = crc32(chunk, crc);
    size += chunk.length;
    hash.update(chunk);
  }
  return { name, size, crc, sha256: hash.digest("hex"), file };
}

/**
 * Refuse, before any of it is sent, a zip larger than one without ZIP64 can say: up to 4 GB in all and 65,534 files.
 * Its sizes, offsets and count are read from the entries, so a download never starts on a kit that can't be written.
 */
export function checkZipFits(entries: readonly ZipEntry[]): void {
  if (entries.length >= MAX_ENTRIES) throw new HttpError(413, "kit_too_large", "A kit can hold up to 65,534 files. Leave out some of the styles.");
  // Each file's local header, name and bytes, its line in the list, then the end record.
  let total = 22, directoryBytes = 0;
  for (const entry of entries) {
    const name = Buffer.byteLength(entry.name);
    if (name > 0xffff) throw new HttpError(413, "kit_too_large", "A file name in this kit is too long.");
    directoryBytes += 46 + name;
    total += 30 + name + (entry.packed?.length ?? entry.size) + 46 + name;
  }
  checkDirectorySize(directoryBytes);
  if (total > MAX_BYTES || entries.some(entry => entry.size > MAX_BYTES)) throw new HttpError(413, "kit_too_large", "A kit can be up to 4 GB. Leave out some of the larger files.");
}

export async function* writeZip(entries: readonly ZipEntry[]): AsyncGenerator<Buffer> {
  checkZipFits(entries);
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const stored = entry.packed?.length ?? entry.size;
    // Version 2.0, names in UTF-8, deflated or stored, no date, checksum and sizes, name length.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(entry.packed ? 8 : 0, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(entry.crc, 10);
    common.writeUInt32LE(stored, 14);
    common.writeUInt32LE(entry.size, 18);
    common.writeUInt16LE(name.length, 22);
    const central = Buffer.alloc(14);
    central.writeUInt32LE(offset, 10);
    directory.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, central, name);
    yield Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, name]);
    if (entry.packed) yield entry.packed;
    else {
      let sent = 0;
      for await (const chunk of createReadStream(entry.file!) as AsyncIterable<Buffer>) {
        sent += chunk.length;
        yield chunk;
      }
      if (sent !== entry.size) throw new Error(`${entry.name} changed while the kit was saved.`);
    }
    offset += 30 + name.length + stored;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  yield list;
  yield end;
}

export interface OpenZip {
  names: string[];
  /** An entry's bytes as they unpack, stopped past `max`. */
  stream(name: string, max: number): Promise<Readable>;
  read(name: string, max: number): Promise<Buffer>;
  close(): Promise<void>;
}

export async function openZip(file: string): Promise<OpenZip> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const bytes = async (at: number, length: number) => {
      if (at < 0 || length < 0 || at + length > size) throw notKit();
      const out = Buffer.alloc(length);
      const { bytesRead } = await handle.read(out, 0, length, at);
      if (bytesRead !== length) throw notKit();
      return out;
    };
    // The end record is last, before a comment of up to 64 KB.
    const tail = await bytes(Math.max(0, size - 65_557), Math.min(size, 65_557));
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (at < 0 || at + 22 > tail.length) throw notKit();
    const count = tail.readUInt16LE(at + 10);
    const directoryBytes = tail.readUInt32LE(at + 12);
    checkDirectorySize(directoryBytes);
    const list = await bytes(tail.readUInt32LE(at + 16), directoryBytes);
    const entries = new Map<string, { method: number; packed: number; offset: number }>();
    for (let i = 0, p = 0; i < count; i++) {
      if (p + 46 > list.length || list.readUInt32LE(p) !== 0x02014b50) throw notKit();
      const nameEnd = p + 46 + list.readUInt16LE(p + 28);
      const next = nameEnd + list.readUInt16LE(p + 30) + list.readUInt16LE(p + 32);
      if (next > list.length) throw notKit();
      entries.set(list.toString("utf8", p + 46, nameEnd), { method: list.readUInt16LE(p + 10), packed: list.readUInt32LE(p + 20), offset: list.readUInt32LE(p + 42) });
      p = next;
    }
    const stream = async (name: string, max: number) => {
      const entry = entries.get(name);
      if (!entry || (entry.method !== 0 && entry.method !== 8)) throw notKit();
      const local = await bytes(entry.offset, 30);
      const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      if (start + entry.packed > size) throw notKit();
      let unpacked = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _, done) {
          unpacked += chunk.length;
          done(unpacked > max ? badRequest("kit_file_too_large", "A file in that kit is too large.") : null, chunk);
        },
      });
      const source = entry.packed ? createReadStream(file, { start, end: start + entry.packed - 1 }) : Readable.from([]);
      const steps: Readable[] = entry.method === 8 ? [source, createInflateRaw(), limit] : [source, limit];
      // Each step's failure ends the last one, which is the one read.
      steps.reduce((from, to) => from.on("error", error => to.destroy(error)).pipe(to as Transform));
      limit.once("close", () => source.destroy());
      return limit as Readable;
    };
    return {
      names: [...entries.keys()],
      stream,
      read: async (name, max) => Buffer.concat(await (await stream(name, max)).toArray() as Buffer[]),
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
