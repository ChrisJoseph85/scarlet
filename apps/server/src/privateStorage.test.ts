import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { restrictWindowsAccess, windowsStartupAccess } from "./privateStorage.js";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
}));

it.each([
  ["Directory", 81, 81, "linked item"],
  ["Directory", 82, 82, "belongs to another account"],
  ["Directory", 83, 83, "grants access to another account"],
  ["Directory", 84, 84, "Choose an empty directory"],
  ["Directory", 1, 79, "library"],
  ["File", 1, 80, "file"],
] as const)("reports only the actual Windows %s check failure (exit %s)", (kind, status, expected, hint) => {
  // execFileSync echoes the whole command on failure, including checks that never ran.
  vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("private name AreAccessRulesProtected linked item grants access to another account"), {
      status, stderr: Buffer.from("secret folder and user"),
    });
  });
  const check = () => restrictWindowsAccess("private location", kind);
  let failure: unknown;
  try { check(); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ exitCode: expected, message: expect.stringContaining(hint) });
  expect(String(failure)).not.toMatch(/private name|private location|secret folder|AreAccessRulesProtected/);
  expect(vi.mocked(execFileSync).mock.lastCall?.[2]).toMatchObject({ stdio: "pipe" });
});

it("distinguishes real Windows startup denials from text in a call stack", () => {
  for (const code of ["EACCES", "EPERM", "EBUSY"]) {
    const blocked = Object.assign(new Error("private path"), { code });
    expect(windowsStartupAccess(blocked, "win32")?.exitCode).toBe(85);
    expect(windowsStartupAccess(blocked, "darwin")).toBeUndefined();
  }
  expect(windowsStartupAccess(new Error("at startupFileAccess"), "win32")).toBeUndefined();
  expect(windowsStartupAccess({ code: "ENOENT" }, "win32")).toBeUndefined();
});

it("only retries Windows owner repair for checked, single-link library entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-repair-"));
  try {
    const parent = join(dir, "profile");
    const root = join(parent, "library");
    const alias = join(dir, "alias");
    const file = join(root, "évidence.txt");
    const other = join(dir, "outside.txt");
    mkdirSync(root, { recursive: true });
    symlinkSync(parent, alias, "junction");
    writeFileSync(file, "fixture");
    const run = vi.mocked(execFileSync);
    function request(entry: string) {
      run.mockClear();
      const encoded = Buffer.from(entry, "utf16le").toString("base64");
      run.mockImplementationOnce(() => {
        throw Object.assign(new Error("private"), { status: 86, stdout: Buffer.from(encoded + "\r\n") });
      });
      return encoded;
    }
    const checked = request(file);
    restrictWindowsAccess(root, "Directory");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.lastCall?.[2]).toMatchObject({ input: checked + "\n", env: { SCARLET_REPAIR_OWNERS: "1" } });

    // Windows may give Node the short profile path while PowerShell expands it.
    request(file);
    restrictWindowsAccess(join(alias, "library"), "Directory");
    expect(run).toHaveBeenCalledTimes(2);

    linkSync(file, other);
    request(file);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/linked item/);
    expect(run).toHaveBeenCalledTimes(1);
    request(other);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/belongs to another account/);
    expect(run).toHaveBeenCalledTimes(1);
    request(file);
    expect(() => restrictWindowsAccess(root, "Directory", "not a library")).toThrow(/could not verify/);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
