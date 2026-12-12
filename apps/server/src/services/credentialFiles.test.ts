import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readCredentials, removePrivateFiles, writeCredentials } from "./credentialFiles.js";

let directory: string;
let file: string;
let key: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-credential-files-"));
  file = join(directory, "account.json");
  key = join(directory, "account.key");
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("reads an existing v2 sign-in and rejects incomplete or unencrypted replacements", () => {
  // A fixed fixture keeps this check independent of changes to the writer.
  const envelope = { v: 2, iv: "ISEhISEhISEhISEh", tag: "oOMd7U7uVPvY7cZKYRlQkA==", data: "KooJ5kgrW2+J7zDhj4RDr5OcSzXy" };
  writeFileSync(key, "7d".repeat(32) + "\n", { mode: 0o600 });
  writeFileSync(file, JSON.stringify(envelope), { mode: 0o600 });
  expect(readCredentials(file, key)).toEqual({ account: "fixture" });

  const shortTag = Buffer.from(envelope.tag, "base64").subarray(0, 12).toString("base64");
  for (const invalid of [{ account: "plaintext" }, { ...envelope, v: 1 }, { ...envelope, tag: shortTag }]) {
    writeFileSync(file, JSON.stringify(invalid));
    expect(readCredentials(file, key)).toBeUndefined();
  }
});

it("keeps keys separate, reuses the same key on refresh and forgets only the requested sign-in", () => {
  const other = join(directory, "other.json");
  const otherKey = join(directory, "other.key");
  writeCredentials(file, key, { account: "first" });
  writeCredentials(other, otherKey, { account: "other" });
  const originalKey = readFileSync(key);
  expect(() => readCredentials(file, otherKey)).toThrow();
  writeCredentials(file, key, { account: "refreshed" });
  expect(readFileSync(key)).toEqual(originalKey);
  expect(readCredentials(file, key)).toEqual({ account: "refreshed" });

  removePrivateFiles(file, key);
  expect(readCredentials(file, key)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(key)).toBe(false);
  expect(readCredentials(other, otherKey)).toEqual({ account: "other" });
});
