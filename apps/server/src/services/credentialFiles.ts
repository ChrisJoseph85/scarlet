/** Per-library credential files. Only the owning connector knows what the decrypted value means. */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { restrictWindowsAccess } from "../privateStorage.js";

interface EncryptedEnvelope {
  v: 2;
  iv: string;
  tag: string;
  data: string;
}

/**
 * The files this process has already made owner-only on Windows. Doing it launches PowerShell and holds the engine
 * until it ends, and these files are read on every status check and several times in a token refresh, so each is
 * restricted as it is written and once more at most, the first time it is read.
 */
const restrictedOnWindows = new Set<string>();

function protectPrivateFile(file: string, fd: number) {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new Error("Private credential store must be a regular file.");
  if (process.platform !== "win32") {
    if (stat.mode & 0o077) fchmodSync(fd, 0o600);
    return;
  }
  if (restrictedOnWindows.has(file)) return;
  restrictWindowsAccess(file, "File");
  restrictedOnWindows.add(file);
}

function writePrivateFile(file: string, content: string): void {
  const tmp = `${file}.${randomUUID()}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      protectPrivateFile(tmp, fd);
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    // The file moved into place keeps the access it was given, so what was just restricted needn't be again.
    const restricted = restrictedOnWindows.delete(tmp);
    restrictedOnWindows.delete(file);
    renameSync(tmp, file);
    if (restricted) restrictedOnWindows.add(file);
  } finally {
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    }
  }
}

export function readPrivateFile(file: string): string | null {
  if (!existsSync(file)) {
    // Whatever turns up here later is another file.
    restrictedOnWindows.delete(file);
    return null;
  }
  if (!lstatSync(file).isFile()) throw new Error("Invalid private credential file.");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    protectPrivateFile(file, fd);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Forget the cached Windows protection along with the file, even if a replacement appears before the next read. */
export function removePrivateFiles(...files: string[]): void {
  for (const file of files) {
    rmSync(file, { force: true });
    restrictedOnWindows.delete(file);
  }
}

export function readCredentialKey(keyFile: string): string | undefined {
  const key = readPrivateFile(keyFile)?.trim();
  return key && /^[a-f0-9]{64}$/i.test(key) ? key : undefined;
}

function ensureKey(keyFile: string): Buffer {
  const existing = readCredentialKey(keyFile);
  if (existing) return Buffer.from(existing, "hex");
  const key = randomBytes(32);
  writePrivateFile(keyFile, key.toString("hex") + "\n");
  return key;
}

export function writeCredentials(file: string, keyFile: string, payload: object): void {
  const key = ensureKey(keyFile);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope: EncryptedEnvelope = {
    v: 2,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  };
  writePrivateFile(file, JSON.stringify(envelope) + "\n");
}

export function decryptPayload(keyText: string, obj: Pick<EncryptedEnvelope, "iv" | "tag" | "data">): unknown {
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyText, "hex"), Buffer.from(obj.iv, "base64"));
  decipher.setAuthTag(Buffer.from(obj.tag, "base64"));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(obj.data, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(decrypted);
}

/** Connectors without a legacy plaintext format accept only the complete, authenticated envelope. */
export function readCredentials(file: string, keyFile: string, keyFormat: "strict" | "node-hex" = "strict"): unknown {
  const raw = readPrivateFile(file);
  if (!raw) return;
  const key = keyFormat === "strict" ? readCredentialKey(keyFile) : readPrivateFile(keyFile)?.trim();
  if (!key) return;
  const envelope = JSON.parse(raw);
  if (envelope?.v !== 2 || Buffer.from(envelope.tag, "base64").length !== 16) return;
  return decryptPayload(key, envelope);
}
