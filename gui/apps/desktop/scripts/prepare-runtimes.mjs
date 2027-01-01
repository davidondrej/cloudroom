import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../.bundled-runtimes/", import.meta.url));
// Bundled Pi CLI (`@earendil-works/pi-coding-agent`) and its five external runtime packages.
// Every package is fetched as its pinned npm tarball and checked by SHA-512 on every run (no `npm install`,
// no floating transitive resolution). Pin only versions at least 48 hours old (ADR 20261101-000509).
// tools/vuln-watch.py reads PI_VERSION and PI_PACKAGES directly for CVE monitoring.
const PI_VERSION = "1.8.0";
const npmTarball = (name, version) =>
  `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
export const PI_PACKAGES = [
  ["@earendil-works/pi-coding-agent", PI_VERSION, "sha512-0ZsEDc+/Gl/ag6TNpPGecIWfC0DGsaVJonAT/8erGfBbSBwd8y/MQHZ+27uKT6SdWRsNjORQgcOz+dBILLep5g=="],
  ["jiti", "2.7.0", "sha512-AC/7JofJvZGrrneWNaEnJeOLUx+JlGt7tNa0wZiRPT4MY1wmfKjt2+6O2p2uz2+skll8OZZmJMNqeke7kKbNgQ=="],
  ["typebox", "1.3.27", "sha512-zu+jc1pcy4UiNThxikUr36f0Rybk9PEeCg/NE6adeWr/SKsdNO4EzZHYRDlv2YCVAfj3Odq3dESSo/jNyoBXzA=="],
  ["undici", "8.12.4", "sha512-8Mx+uNKKER2bA4AdtedkqRbwUCIJFr2nJckXRe5yrDqzePqwLP7VNcctN8/XdmDSbF7mS+jJKIszlL+vbam1VA=="],
  ["@silvia-odwyer/photon-node", "0.3.4", "sha512-bnly4BKB3KDTFxrUIcgCLbaeVVS8lrAkri1pEzskpmxu9MdfGQTy8b8EgcD83ywD3RPMsIulY8xJH5Awa+t9fA=="],
  ["quickjs-wasi", "3.6.2", "sha512-FCqGtGOrMgzUiIrMNMA2YnsOxCNwo31dzqXvclXUC6xeT35NJLKXQJsvbeCTjvoFAwZgEAPg8U6+KAPDGXn8Mg=="],
];
export const PI_RUNTIME_DEPS = PI_PACKAGES.slice(1).map(([name]) => name);
const piWasm = (pi) => join(pi, "node_modules/quickjs-wasi/quickjs.wasm");
const piStampPath = join(root, "pi.verified.json");
const piPinsDigest = () => createHash("sha256").update(JSON.stringify(PI_PACKAGES)).digest("hex");
const tarBin = () =>
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : process.platform === "darwin" ? "/usr/bin/tar" : "tar";
const CLEAN_ENV_KEYS = new Set([
  "path", "home", "userprofile", "homedrive", "homepath",
  "tmpdir", "tmp", "temp", "systemroot", "comspec",
  "windir", "lang", "lc_all",
]);

/** Minimal environment for build/smoke child processes so signing and CI secrets never leak (#5436). */
export function cleanChildEnv(env = process.env, overrides = {}) {
  const clean = {};
  const seen = new Set();
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") {
      clean[key] = value;
      seen.add(key.toLowerCase());
    }
  }
  for (const [key, value] of Object.entries(env)) {
    const lower = key.toLowerCase();
    if (!seen.has(lower) && CLEAN_ENV_KEYS.has(lower) && typeof value === "string" && value.length > 0) {
      clean[key] = value;
      seen.add(lower);
    }
  }
  return clean;
}
const gitCommit = "03b41523c576f26ad34085378717a0c1b287470f";
const pythonRelease = "https://github.com/astral-sh/python-build-standalone/releases/download/20260510/";
const archives = [
  ["python.tar.gz", pythonRelease + "cpython-3.12.13+20260510-aarch64-apple-darwin-install_only_stripped.tar.gz", "55bc1a5edbc8ac4da0081f4f5731ed2d1ed10c57cb37a820b2a0dbc7cad742e9"],
  ["python-full.tar.zst", pythonRelease + "cpython-3.12.13+20260510-aarch64-apple-darwin-pgo+lto-full.tar.zst", "0750a735a09181ce203fb357df7221eab78d8ff4372d5cb6d58a2053765befdb"],
  ["git.tar.gz", "https://github.com/desktop/dugite-native/releases/download/v2.56.1/dugite-native-v2.56.1-238326e-macOS-arm64.tar.gz", "a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79"],
  ["git-source.tar.gz", `https://github.com/git/git/archive/${gitCommit}.tar.gz`, "234c011d07f7a7c8420ad3a1b692e71ec5b5a62a4626b07bc8d20a332eb3b1a8"],
  ["git-build-source.tar.gz", "https://github.com/desktop/dugite-native/archive/refs/tags/v2.56.1.tar.gz", "5d02183296b2e3b711c71d23f495739359245ead00c36f810620dba653f5c936"],
  ["cacert.pem", "https://curl.se/ca/cacert-2026-10-20.pem", "796f1389bfea13c0ed78f663b765baaff54a508e5483786bd6ece73c5e3e3cbe"],
];
// Windows bundles only Python; Git for Windows is required instead (scope decision, #323).
const windowsArchives = [
  ["python-windows.tar.gz", pythonRelease + "cpython-3.12.13+20260510-x86_64-pc-windows-msvc-install_only_stripped.tar.gz", "24168aff2e7d93784c6a436124c4ebb79b076a4e289bde4902c08333507b71d0"],
  ["python-windows-full.tar.zst", pythonRelease + "cpython-3.12.13+20260510-x86_64-pc-windows-msvc-pgo-full.tar.zst", "e6dd25775677966bde76d1764cabd81be87611cbe5c3ce0a91b69ee1ac686a3d"],
  archives.at(-1),
];
// Azure Artifact Signing (Windows): the TrustedSigning PowerShell module, and the exact NuGet packages it signs with
// (its NugetInstall.psm1), with the one file it uses from each. Signing then downloads nothing. A module bump may need
// other package versions: check all four, and pin only versions at least 48 hours old
// (docs/adr/20261101-000509-supply-chain-48-hour-wait-and-cve-watch.md).
const nuget = "https://api.nuget.org/v3-flatcontainer/";
const signingTools = [
  ["TrustedSigning", "0.5.8", "https://www.powershellgallery.com/api/v2/package/TrustedSigning/0.5.8", "a6efb194854ccf028249db9549c3fddc1160a2d6f6e83c4b608bc89050c43bbd", "TrustedSigning.psd1"],
  ["Microsoft.Windows.SDK.BuildTools", "10.0.26100.4188", nuget + "microsoft.windows.sdk.buildtools/10.0.26100.4188/microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg", "180deb372659029864c10a0c04787833234d64aacd1d2c0661d2c00295d8e022", "bin/10.0.26100.0/x64/signtool.exe"],
  ["Microsoft.Trusted.Signing.Client", "1.0.95", nuget + "microsoft.trusted.signing.client/1.0.95/microsoft.trusted.signing.client.1.0.95.nupkg", "3bfcf1e0a3cb42af1692f0a8ed45c15de070c2de86f28a59b2795d904d8a920f", "bin/x64/Azure.CodeSigning.Dlib.dll"],
  ["sign", "0.9.1-beta.24469.1", nuget + "sign/0.9.1-beta.24469.1/sign.0.9.1-beta.24469.1.nupkg", "08547275544d32ecc1fadac466b93da6b71075a98e9a72c21124f8b8c2340019", "tools/net8.0/any/sign.dll"],
];
// Windows: the standard library goes into python312.zip (precompiled, read in place by Python), and pip and the C
// headers' import libraries are dropped. ~1,100 fewer files, which Defender would scan on every install and update.
const zipWindowsStdlib = `
import os, py_compile, shutil, sys, tempfile, zipfile
root = sys.argv[1]; lib = os.path.join(root, "Lib"); pyc = os.path.join(tempfile.mkdtemp(), "m.pyc")
skip = {"site-packages", "__pycache__", "test", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3"}
with zipfile.ZipFile(os.path.join(root, "python312.zip"), "w", zipfile.ZIP_DEFLATED) as z:
    for folder, folders, files in os.walk(lib):
        folders[:] = [name for name in folders if name not in skip]
        for name in files:
            path = os.path.join(folder, name); entry = os.path.relpath(path, lib).replace(os.sep, "/")
            if not name.endswith(".py"):
                z.write(path, entry); continue
            py_compile.compile(path, cfile=pyc, dfile=entry, doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
            z.write(pyc, entry + "c")
for name in ("Lib", "libs", "Scripts"):
    shutil.rmtree(os.path.join(root, name))
`;
const pythonCheck = "import ssl, sqlite3, sys, tomllib; assert ssl.create_default_context(cafile=sys.prefix + '/cacert.pem').cert_store_stats()['x509_ca'] > 100";

async function checksum(path, algorithm = "sha256", encoding = "hex") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

async function matchesDigest(path, expected) {
  if (expected.startsWith("sha512-")) {
    return `sha512-${await checksum(path, "sha512", "base64")}` === expected;
  }
  return await checksum(path, "sha256", "hex") === expected;
}

async function download([name, url, expected], { offline = false } = {}) {
  const archive = join(root, name), temporary = archive + ".download";
  try {
    if (await matchesDigest(archive, expected)) return archive;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (offline) throw new Error(`${name}: missing or checksum mismatch. Run \`node scripts/prepare-runtimes.mjs\` first.`);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`${name}: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    if (!(await matchesDigest(temporary, expected))) throw new Error(`${name}: checksum mismatch`);
    await rename(temporary, archive);
    return archive;
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Rename a staged folder into place, tolerating brief Windows Defender locks right after a smoke exec. */
async function moveDirectory(from, to) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
  await cp(from, to, { recursive: true });
}

async function hashDirectory(dir) {
  const hash = createHash("sha256");
  async function visit(current, rel) {
    const stat = await lstat(current);
    if (stat.isDirectory()) {
      hash.update(`dir:${rel}\n`);
      for (const name of (await readdir(current)).sort()) {
        await visit(join(current, name), rel ? `${rel}/${name}` : name);
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(`link:${rel}->${await readlink(current)}\n`);
    } else {
      hash.update(`file:${rel}:${stat.size}\n`);
      hash.update(await readFile(current));
    }
  }
  await visit(dir, "");
  return hash.digest("hex");
}

function checkWindowsSigningLayout(localAppData) {
  const folders = [];
  for (const [name, version, , , file] of signingTools) {
    const folder = join(localAppData, "TrustedSigning", name, `${name}.${version}`);
    if (!existsSync(join(folder, file))) throw new Error(`${name} ${version}: ${file} is missing.`);
    folders.push(folder);
  }
  // A module bump that wants other package versions would download them unchecked while signing.
  const [[, moduleVersion], ...packages] = signingTools;
  const wanted = readFileSync(join(folders[0], "NugetInstall", "NugetInstall.psm1"), "utf8").replace(/\s+/g, " ");
  for (const [name, version] of packages) {
    if (!wanted.includes(`PackageName = "${name}" PackageVersion = "${version}"`)) {
      throw new Error(`TrustedSigning ${moduleVersion} doesn't sign with ${name} ${version}: pin the versions its NugetInstall.psm1 names.`);
    }
  }
  return { moduleVersion, packages, manifest: join(folders[0], "TrustedSigning.psd1") };
}

async function prepareWindowsPython() {
  await mkdir(root, { recursive: true });
  await Promise.all(windowsArchives.map(download));
  await rm(join(root, "python"), { recursive: true, force: true });
  const tar = tarBin();
  execFileSync(tar, ["-xf", join(root, "python-windows.tar.gz"), "-C", root], { env: cleanChildEnv() });
  execFileSync(tar, ["-xf", join(root, "python-windows-full.tar.zst"), "-C", root, "python/licenses"], { env: cleanChildEnv() });
  await cp(join(root, "cacert.pem"), join(root, "python/cacert.pem"));
  execFileSync(join(root, "python/python.exe"), ["-I", "-B", "-c", zipWindowsStdlib, join(root, "python")], { stdio: "inherit", env: cleanChildEnv() });
  execFileSync(join(root, "python/python.exe"), ["-I", "-B", "-c", pythonCheck], { stdio: "inherit", env: cleanChildEnv() });
  console.log("Bundled Python 3.12.13 for Windows x64: checksums verified; licenses included.");
}

/**
 * Unpacks the checked signing tools where TrustedSigning looks for its packages, %LOCALAPPDATA%\TrustedSigning\<name>\<name>.<version>,
 * replacing whatever was there. Returns the module manifest that electron-builder imports by path.
 * With `{ offline: true }`, re-verifies cached `.nupkg` SHA-256 digests and unpacks without any network access.
 */
export async function prepareWindowsSigning({ offline = false } = {}) {
  const localAppData = process.env.LOCALAPPDATA;
  if (process.platform !== "win32" || !localAppData) throw new Error("Azure Artifact Signing runs only on Windows.");
  await mkdir(root, { recursive: true });
  const archive = (name, version) => `${name}.${version}.nupkg`;
  await Promise.all(signingTools.map(([name, version, url, sha256]) => download([archive(name, version), url, sha256], { offline })));
  const tar = tarBin();
  for (const [name, version] of signingTools) {
    const folder = join(localAppData, "TrustedSigning", name, `${name}.${version}`);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    execFileSync(tar, ["-xf", join(root, archive(name, version)), "-C", folder], { env: cleanChildEnv() });
  }
  const { moduleVersion, packages, manifest } = checkWindowsSigningLayout(localAppData);
  console.log(`Azure signing: TrustedSigning ${moduleVersion} and its ${packages.length} NuGet packages, checksums verified.`);
  return manifest;
}

/** Core's binary: the Git panel's `cloudroom git` everywhere, and on macOS the Rust Mac helper (`cloudroom helper`). */
export async function prepareCore() {
  const core = fileURLToPath(new URL("../../../../core/", import.meta.url));
  const rustup = join(homedir(), ".cargo/bin/cargo");
  const cargo = process.env.CARGO ?? (existsSync(rustup) ? rustup : "cargo");
  execFileSync(cargo, ["build", "--release", "--locked", "--manifest-path", join(core, "Cargo.toml")], { stdio: "inherit" });
  const name = process.platform === "win32" ? "cloudroom.exe" : "cloudroom";
  const binary = join(root, "cloudroom-core", name);
  await rm(join(root, "cloudroom-core"), { recursive: true, force: true });
  await mkdir(join(root, "cloudroom-core"), { recursive: true });
  await cp(join(process.env.CARGO_TARGET_DIR ?? join(core, "target"), "release", name), binary);
  if (process.platform === "darwin") execFileSync("/usr/bin/strip", ["-x", binary]);
  execFileSync(binary, ["--version"], { stdio: "inherit", env: cleanChildEnv() });
}

/** Read-only integrity check of `.bundled-runtimes/pi` against its pinned SHA-512 bundle stamp. */
export async function verifyPreparedPi() {
  const target = join(root, "pi");
  const targetPkg = join(target, "package.json");
  const cli = join(target, "dist/bundle/cli.js");
  if (
    !existsSync(targetPkg) ||
    !existsSync(cli) ||
    !existsSync(piWasm(target)) ||
    !existsSync(piStampPath) ||
    !PI_RUNTIME_DEPS.every((dep) => existsSync(join(target, "node_modules", dep, "package.json")))
  ) {
    throw new Error("Bundled Pi is missing or incomplete. Run `node scripts/prepare-runtimes.mjs` first.");
  }
  const stamp = JSON.parse(await readFile(piStampPath, "utf8"));
  if (stamp.version !== PI_VERSION || stamp.pinsDigest !== piPinsDigest()) {
    throw new Error("Bundled Pi pin stamp does not match current PI_PACKAGES. Re-run `node scripts/prepare-runtimes.mjs`.");
  }
  const actualHash = await hashDirectory(target);
  if (actualHash !== stamp.treeSha256) {
    throw new Error("Bundled Pi integrity check failed: files changed after verification.");
  }
  return true;
}

/** Read-only check that all required runtimes were prepared before the secret-bearing signing step. */
export async function verifyPreparedRuntimes({ linux = false, windowsSigning = false } = {}) {
  await verifyPreparedPi();
  const coreBin = join(root, "cloudroom-core", process.platform === "win32" ? "cloudroom.exe" : "cloudroom");
  if (!existsSync(coreBin)) {
    throw new Error(`Bundled Core is missing (${coreBin}). Run \`node scripts/prepare-runtimes.mjs\` first.`);
  }
  if (!linux && process.platform === "darwin") {
    for (const rel of ["python/bin/python3", "git/bin/git"]) {
      if (!existsSync(join(root, rel))) {
        throw new Error(`Bundled runtime is missing (${rel}). Run \`node scripts/prepare-runtimes.mjs\` first.`);
      }
    }
  }
  if (!linux && process.platform === "win32") {
    if (!existsSync(join(root, "python/python.exe"))) {
      throw new Error("Bundled Python is missing (python/python.exe). Run `node scripts/prepare-runtimes.mjs` first.");
    }
    if (windowsSigning) return await prepareWindowsSigning({ offline: true });
  }
  return undefined;
}

/** Bundled Pi CLI (`@earendil-works/pi-coding-agent`), pure JS/WASM for macOS, Linux, and Windows. */
export async function preparePi() {
  if (await verifyPreparedPi().catch(() => false)) return;
  const target = join(root, "pi");
  await mkdir(root, { recursive: true });
  const archiveName = (name, version) => `pi-${name.replace(/^@/, "").replace(/\//g, "-")}-${version}.tgz`;
  const downloaded = await Promise.all(
    PI_PACKAGES.map(async ([name, version, integrity]) => ({
      name,
      version,
      archive: await download([archiveName(name, version), npmTarball(name, version), integrity]),
    })),
  );
  const staging = await mkdtemp(join(root, "pi-staging-"));
  const smokeHome = await mkdtemp(join(tmpdir(), "cloudroom-pi-smoke-"));
  try {
    const tar = tarBin();
    const tarEnv = cleanChildEnv();
    const extracted = new Map();
    for (const [index, entry] of downloaded.entries()) {
      const dir = join(staging, `pkg-${index}`);
      await mkdir(dir, { recursive: true });
      execFileSync(tar, ["-xf", entry.archive, "-C", dir], { env: tarEnv });
      const pkgDir = join(dir, "package");
      const manifestPath = join(pkgDir, "package.json");
      if (!existsSync(manifestPath)) throw new Error(`${entry.name}@${entry.version}: missing package/package.json`);
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      if (manifest.name !== entry.name || manifest.version !== entry.version) {
        throw new Error(`Tarball manifest mismatch for ${entry.name}@${entry.version}: got ${manifest.name}@${manifest.version}`);
      }
      extracted.set(entry.name, { pkgDir, manifest });
    }
    const piEntry = extracted.get("@earendil-works/pi-coding-agent");
    const piDeps = piEntry.manifest.dependencies ?? {};
    for (const [depName, depVersion] of PI_PACKAGES.slice(1)) {
      if (piDeps[depName] !== depVersion) {
        throw new Error(`@earendil-works/pi-coding-agent@${PI_VERSION} expects ${depName}@${piDeps[depName] ?? "missing"}, but PI_PACKAGES pins ${depVersion}.`);
      }
      const depManifest = extracted.get(depName).manifest;
      if (depManifest.dependencies && Object.keys(depManifest.dependencies).length > 0) {
        throw new Error(`Pinned Pi runtime dep ${depName}@${depVersion} gained transitive dependencies: ${Object.keys(depManifest.dependencies).join(", ")}.`);
      }
    }
    const stagedTarget = join(staging, "pi");
    await mkdir(join(stagedTarget, "dist"), { recursive: true });
    await cp(join(piEntry.pkgDir, "dist/bundle"), join(stagedTarget, "dist/bundle"), { recursive: true });
    await cp(join(piEntry.pkgDir, "package.json"), join(stagedTarget, "package.json"));
    if (existsSync(join(piEntry.pkgDir, "LICENSE"))) {
      await cp(join(piEntry.pkgDir, "LICENSE"), join(stagedTarget, "LICENSE"));
    }
    for (const dep of PI_RUNTIME_DEPS) {
      await mkdir(join(stagedTarget, "node_modules", dep, ".."), { recursive: true });
      await cp(extracted.get(dep).pkgDir, join(stagedTarget, "node_modules", dep), { recursive: true });
    }
    if (!existsSync(piWasm(stagedTarget))) {
      throw new Error("Bundled Pi is missing quickjs-wasi/quickjs.wasm (codemode)");
    }
    const stagedCli = join(stagedTarget, "dist/bundle/cli.js");
    const smokeEnv = cleanChildEnv(process.env, {
      HOME: smokeHome,
      USERPROFILE: smokeHome,
      APPDATA: smokeHome,
      LOCALAPPDATA: smokeHome,
      TMPDIR: smokeHome,
      TMP: smokeHome,
      TEMP: smokeHome,
    });
    execFileSync(process.execPath, [stagedCli, "--version"], { stdio: "inherit", env: smokeEnv });
    const rpcOut = execFileSync(
      process.execPath,
      [stagedCli, "--mode", "rpc", "--no-session", "--no-extensions"],
      { input: '{"type":"get_available_models","id":"smoke"}\n', encoding: "utf8", timeout: 15_000, env: smokeEnv },
    );
    if (!rpcOut.includes('"id":"smoke"')) throw new Error("Bundled Pi RPC smoke check failed");
    const treeSha256 = await hashDirectory(stagedTarget);
    await rm(piStampPath, { force: true });
    await rm(target, { recursive: true, force: true });
    await moveDirectory(stagedTarget, target);
    await writeFile(
      piStampPath,
      `${JSON.stringify({ version: PI_VERSION, pinsDigest: piPinsDigest(), treeSha256 }, null, 2)}\n`,
    );
    console.log(`Bundled Pi ${PI_VERSION} (${PI_PACKAGES.length} SHA-512 tarballs and scrubbed-env RPC verified).`);
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(smokeHome, { recursive: true, force: true });
  }
}

export async function prepareRuntimes() {
  if (process.platform === "win32" && process.arch === "x64") {
    await prepareWindowsPython();
    await prepareCore();
    return preparePi();
  }
  if (process.platform === "linux") {
    await prepareCore();
    return preparePi();
  }
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Bundled runtimes require an Apple Silicon macOS build host.");
  }
  await mkdir(root, { recursive: true });
  await Promise.all(archives.map(download));
  for (const name of ["python", "git", "git-extract"]) {
    await rm(join(root, name), { recursive: true, force: true });
  }
  execFileSync("/usr/bin/tar", ["-xf", join(root, "python.tar.gz"), "-C", root], { env: cleanChildEnv() });
  execFileSync("/usr/bin/tar", ["-xf", join(root, "python-full.tar.zst"), "-C", root, "python/licenses"], { env: cleanChildEnv() });
  await cp(join(root, "cacert.pem"), join(root, "python/cacert.pem"));
  // Precompiled, so Python run without -B never writes .pyc into the signed app (#4556). Unchecked hashes stay valid
  // however copying, signing or updates change file times; -s keeps the build folder out of them.
  const python = join(root, "python");
  const compile = "-I -B -m compileall -q -f --invalidation-mode unchecked-hash";
  execFileSync(
    join(python, "bin/python3"),
    [...compile.split(" "), "-s", python, join(python, "lib/python3.12")],
    { stdio: "inherit", env: cleanChildEnv() },
  );
  const staging = join(root, "git-extract"), git = join(root, "git");
  await mkdir(staging);
  execFileSync("/usr/bin/tar", ["-xf", join(root, "git.tar.gz"), "-C", staging], { env: cleanChildEnv() });
  const copy = (from, to) => cp(from, to, { recursive: true, verbatimSymlinks: true });
  await mkdir(join(git, "libexec/git-core"), { recursive: true });
  for (const name of ["bin/git", "etc/gitconfig", "share/git-core"]) {
    await copy(join(staging, name), join(git, name));
  }
  for (const name of await readdir(join(staging, "libexec/git-core"))) {
    if ((name === "git" || name.startsWith("git-")) && !name.startsWith("git-credential-manager") && name !== "git-lfs") {
      await copy(join(staging, "libexec/git-core", name), join(git, "libexec/git-core", name));
    }
  }
  await writeFile(join(git, "bin/git"), '#!/bin/sh\nroot=$(CDPATH= cd -- "${0%/*}/.." && pwd)\nexec "$root/libexec/git-core/git" --exec-path="$root/libexec/git-core" -c "init.templateDir=$root/share/git-core/templates" "$@"\n', { mode: 0o755 });
  await mkdir(join(git, "sources"));
  for (const name of ["git-source.tar.gz", "git-build-source.tar.gz"]) await copy(join(root, name), join(git, "sources", name));
  await writeFile(join(git, "COPYING"), execFileSync("/usr/bin/tar", ["-xOf", join(root, "git-source.tar.gz"), `git-${gitCommit}/COPYING`], { env: cleanChildEnv() }));
  await writeFile(join(git, "sources/BUILD.txt"), "Git 2.56.1, unmodified core binaries from desktop/dugite-native v2.56.1.\nCorresponding Git sources and compilation scripts are included here.\nGit LFS and Git Credential Manager are not bundled.\n");
  await rm(staging, { recursive: true, force: true });
  execFileSync(join(root, "python/bin/python3"), ["-I", "-B", "-c", pythonCheck], { stdio: "inherit", env: cleanChildEnv() });
  execFileSync(join(git, "bin/git"), ["--version"], { stdio: "inherit", env: cleanChildEnv() });
  await prepareCore();
  await preparePi();
  console.log("Bundled Python 3.12.13, Git 2.56.1, and Pi: checksums verified; licenses and Git sources included.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--pi-only")) {
    await preparePi();
  } else {
    await prepareRuntimes();
    if (process.argv.includes("--windows-signing") && process.platform === "win32") {
      await prepareWindowsSigning();
    }
  }
}
