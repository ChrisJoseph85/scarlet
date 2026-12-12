// Prepare the three community manifests from the public stable release. Never rebuild an installer here.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { verifyWindowsProduct } from "../../apps/desktop/scripts/verify-desktop-package.mjs";
import { updatePlatforms } from "./prepare-desktop-updates.mjs";
import { catalog, github, id, needsUpdate, stable } from "./winget-submissions.mjs";

const repo = "Forward-Future/scarlet";
const home = `https://github.com/${repo}`;
const schema = "1.28.0";
const upgradeCode = "{D96DE3A0-97FE-5BD6-9F44-0303C6DC1566}";

export function stablePackage(release) {
  const version = release.tag_name?.slice(1);
  if (!stable.test(version) || release.tag_name !== `v${version}` || release.draft !== false || release.prerelease !== false ||
      release.html_url !== `${home}/releases/tag/v${version}`) throw new Error("Expected a published stable Scarlet release");
  function installer(type) {
    const name = `Scarlet-${version}-${updatePlatforms[`windows-x86_64-${type}`]}`;
    const url = `${home}/releases/download/v${version}/${name}`;
    const matches = release.assets.filter(asset => asset.name === name);
    const [asset] = matches;
    if (matches.length !== 1 || asset.state !== "uploaded" || asset.browser_download_url !== url ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) {
      throw new Error(`Missing or invalid stable installer: ${name}`);
    }
    return { name, url, size: asset.size, sha256: asset.digest.slice(7).toUpperCase() };
  }
  return { version, setup: installer("nsis"), msi: installer("msi") };
}

export function manifests({ version, setup, msi }, properties) {
  const { productCode, publisher, allUsers } = properties;
  if (!/^\{[\dA-F]{8}-(?:[\dA-F]{4}-){3}[\dA-F]{12}\}$/i.test(productCode) ||
      properties.upgradeCode?.toUpperCase() !== upgradeCode || publisher !== "Forward Future" || allUsers !== "1") {
    throw new Error("Unexpected stable Windows Installer identity or scope");
  }
  const manifest = (type, body) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.${schema}.schema.json

PackageIdentifier: ${id}
PackageVersion: ${version}
${body}
ManifestType: ${type}
ManifestVersion: ${schema}
`;
  return {
    [`${id}.yaml`]: manifest("version", "DefaultLocale: en-US"),
    [`${id}.locale.en-US.yaml`]: manifest("defaultLocale", `PackageLocale: en-US
Publisher: Forward Future
PublisherUrl: https://github.com/Forward-Future
PublisherSupportUrl: ${home}/issues
PackageName: Scarlet
PackageUrl: ${home}
License: MIT
LicenseUrl: ${home}/blob/v${version}/LICENSE
ShortDescription: Desktop video editor for cutting footage, adding captions and reviewing edits.
Tags:
- video
- video-editing
ReleaseNotesUrl: ${home}/releases/tag/v${version}`),
    [`${id}.installer.yaml`]: manifest("installer", `UpgradeBehavior: install
Dependencies:
  PackageDependencies:
  - PackageIdentifier: Gyan.FFmpeg.Essentials
Installers:
- Architecture: x64
  InstallerType: nullsoft
  Scope: user
  InstallerSwitches:
    SilentWithProgress: /P
    Upgrade: /UPDATE
  InstallerUrl: ${setup.url}
  InstallerSha256: ${setup.sha256}
  ProductCode: Scarlet
  AppsAndFeaturesEntries:
  - DisplayName: Scarlet
    Publisher: Forward Future
    ProductCode: Scarlet
- Architecture: x64
  InstallerType: wix
  Scope: machine
  InstallerUrl: ${msi.url}
  InstallerSha256: ${msi.sha256}
  ProductCode: '${productCode}'
  AppsAndFeaturesEntries:
  - DisplayName: Scarlet
    Publisher: Forward Future
    ProductCode: '${productCode}'
    UpgradeCode: '${upgradeCode}'`),
  };
}

export async function download(asset, directory, request = fetch) {
  const file = join(directory, asset.name);
  const res = await request(asset.url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`Download failed for ${asset.name}: ${res.status}`);
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(res.body, async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(file, { flags: "wx" }));
  if (asset.size !== size || hash.digest("hex").toUpperCase() !== asset.sha256) throw new Error(`Invalid download: ${asset.name}`);
  return file;
}

export async function writeManifests(root, pkg, properties) {
  const files = manifests(pkg, properties);
  const directory = join(root, catalog, pkg.version);
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(directory, name), content);
  return directory;
}

async function main() {
  const pkg = stablePackage(await github(`repos/${repo}/releases/latest`));
  if (process.argv.includes("--update") && !await needsUpdate(pkg.version)) {
    console.log("No new WinGet submission needed.");
    return;
  }
  const scratch = await mkdtemp(join(tmpdir(), "scarlet-winget-"));
  try {
    verifyWindowsProduct(await download(pkg.setup, scratch), pkg.version, "Scarlet");
    const properties = verifyWindowsProduct(await download(pkg.msi, scratch), pkg.version, "Scarlet", true);
    const directory = await writeManifests(process.argv[2], pkg, properties);
    console.log(`Prepared ${id} ${pkg.version} in ${directory}`);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${pkg.version}\ndirectory=${directory}\n`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
