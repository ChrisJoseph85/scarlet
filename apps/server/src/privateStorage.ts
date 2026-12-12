import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { windowsAclShell } from "@scarlet/agent/dist/private-files.js";

// The desktop reads these startup exit codes even when stderr is still in the pipe.
// Use only the branch PowerShell actually took. Its raw exception echoes the entire
// command, including all the other branches and potentially private paths.
const privacyFailures = {
  79: "Windows could not verify private access to the Scarlet library.",
  80: "Windows could not protect a private file.",
  81: "The Scarlet library contains a linked item. Move it outside the library or choose an empty directory for --data.",
  82: "A Scarlet library item belongs to another account. Use an owner-only library or choose an empty directory for --data.",
  83: "The Scarlet library still grants access to another account. Restrict its existing files to your account or choose an empty directory for --data.",
  84: "Choose an empty directory or an existing Scarlet library for --data so its files can be made private.",
  85: "Windows blocked access during startup.",
};

export class WindowsPrivacyError extends Error {
  constructor(readonly exitCode: keyof typeof privacyFailures) {
    super(privacyFailures[exitCode]);
  }
}

/** Only OS codes are evidence of a denied operation. A stack includes unrelated access-check names. */
export function windowsStartupAccess(error: unknown, platform = process.platform): WindowsPrivacyError | undefined {
  if (error instanceof WindowsPrivacyError) return error;
  if (platform !== "win32") return undefined;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return new WindowsPrivacyError(85);
}

// An elevated Windows session can create files owned by BUILTIN\Administrators even in a
// private library. Never adopt a shared tree by tightening its root and then treating it as
// already private on the next launch. Check owners first, before changing a legacy root.
const checkWindowsChildren = `
function Check-Children([bool]$beforeTightening) {
  $pending=[System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
  $pending.Push([System.IO.DirectoryInfo]::new($env:SCARLET_PRIVATE_PATH))
  $repairs=[System.Collections.Generic.List[object]]::new()
  while ($pending.Count) {
    foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 81 }
      $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')
      $owner=$security.GetOwner([System.Security.Principal.SecurityIdentifier])
      if ($beforeTightening) {
        if ($owner -ne $id) { exit 82 }
      } else {
        $rules=$security.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
        foreach ($rule in $rules) {
          if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $id) { exit 83 }
        }
        if ($owner -ne $id) {
          if (!$same -or $env:SCARLET_REFUSE_DACL_CHANGE -or $owner.Value -ne 'S-1-5-32-544' -or
              $security.AreAccessRulesProtected -or $rules.Count -ne 1 -or !$rules[0].IsInherited -or
              $rules[0].AccessControlType -ne 'Allow' -or $rules[0].IdentityReference -ne $id -or
              $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) { exit 82 }
          $repairs.Add($entry)
        }
      }
      if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }
    }
  }
  if (!$repairs.Count) { return }
  if (!$env:SCARLET_REPAIR_OWNERS) {
    foreach ($entry in $repairs) {
      [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName)))
    }
    exit 86
  }
  foreach ($entry in $repairs) {
    if ([Console]::ReadLine() -cne [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName))) { exit 82 }
  }
  foreach ($entry in $repairs) {
    $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)
    if ($security.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544') { exit 82 }
    $security.SetOwner($id)
    $entry.SetAccessControl($security)
    if ($entry.GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $id) { exit 82 }
  }
}
`;

// Windows PowerShell's FileInfo has no reliable link count. Only retry with the exact list
// checked here. The second pass checks the private root, every child and every grant again.
function checkedRepairs(root: string, output: Buffer) {
  const names = output.toString("ascii").trim().split(/\r?\n/);
  // PowerShell can expand a short Windows profile name. Compare the real locations,
  // then check the original directory entry itself for links before sending it back.
  const library = realpathSync.native(root);
  for (const name of names) {
    const file = Buffer.from(name, "base64").toString("utf16le");
    if (!isAbsolute(file)) throw new WindowsPrivacyError(82);
    const child = relative(library, realpathSync.native(file));
    if (!child || isAbsolute(child) || child.split(sep)[0] === "..") throw new WindowsPrivacyError(82);
    const info = lstatSync(file);
    if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) throw new WindowsPrivacyError(81);
  }
  return names.join("\n") + "\n";
}

/** Replace inherited and explicit access rules with an owner-only DACL. Library children inherit it. */
export function restrictWindowsAccess(path: string, kind: "File" | "Directory", refuseChange?: string) {
  const inheritance = kind === "Directory" ? "'ContainerInherit,ObjectInherit','None'," : "";
  const command = [
    "$ErrorActionPreference='Stop'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    `$acl=[System.Security.AccessControl.${kind}Security]::new()`,
    "$acl.SetOwner($id)",
    "$acl.SetAccessRuleProtection($true,$false)",
    `$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl',${inheritance}'Allow'))`,
    `$current=[System.IO.${kind}]::GetAccessControl($env:SCARLET_PRIVATE_PATH)`,
    // Windows may mark even a protected DACL auto-inherited after persisting it. Rewriting equivalent grants
    // propagates to the children and changes the NTFS timestamps used to identify cached source media.
    "$desired=[System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
    "$actual=[System.Security.AccessControl.RawSecurityDescriptor]::new($current.GetSecurityDescriptorBinaryForm(),0)",
    "$same=$current.AreAccessRulesProtected -and $actual.Owner -eq $id -and $null -ne $actual.DiscretionaryAcl -and $actual.DiscretionaryAcl.Count -eq 1 -and $actual.DiscretionaryAcl[0].Equals($desired.DiscretionaryAcl[0])",
    kind === "Directory" ? checkWindowsChildren : "",
    `if (!$same) { if ($env:SCARLET_REFUSE_DACL_CHANGE) { exit 84 }; ${kind === "Directory" ? "Check-Children $true;" : ""} [System.IO.${kind}]::SetAccessControl($env:SCARLET_PRIVATE_PATH,$acl) }`,
    kind === "Directory" ? "Check-Children $false" : "",
  ].join(";");
  const shell = windowsAclShell();
  let input: string | undefined;
  for (;;) {
    try {
      execFileSync(shell.executable, ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: { ...shell.env, SCARLET_PRIVATE_PATH: path, SCARLET_REFUSE_DACL_CHANGE: refuseChange ?? "", SCARLET_REPAIR_OWNERS: input ? "1" : "" },
        windowsHide: true, stdio: "pipe", input,
      });
      return;
    } catch (error) {
      const { status, stdout } = error as { status?: number; stdout?: Buffer };
      if (kind === "File") throw new WindowsPrivacyError(80);
      if (status === 86 && !refuseChange && !input && stdout?.length) {
        try { input = checkedRepairs(path, stdout); }
        catch (problem) { throw problem instanceof WindowsPrivacyError ? problem : new WindowsPrivacyError(79); }
        continue;
      }
      throw new WindowsPrivacyError(status === 81 || status === 82 || status === 83 || status === 84 ? status : 79);
    }
  }
}
