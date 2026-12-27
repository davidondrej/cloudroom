import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../.bundled-runtimes/", import.meta.url));
const PI_VERSION = "1.8.0";
const PI_TARBALL_URL = `https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${PI_VERSION}.tgz`;
const PI_TARBALL_SHA512 = "0ZsEDc+/Gl/ag6TNpPGecIWfC0DGsaVJonAT/8erGfBbSBwd8y/MQHZ+27uKT6SdWRsNjORQgcOz+dBILLep5g==";
export const PI_RUNTIME_DEPS = [
  "jiti",
  "typebox",
  "undici",
  "@silvia-odwyer/photon-node",
  "quickjs-wasi", // codemode (MCP tool calls) loads quickjs-wasi/quickjs.wasm
];
const piWasm = (pi) => join(pi, "node_modules/quickjs-wasi/quickjs.wasm");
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

async function checksum(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function download([name, url, sha256]) {
  const archive = join(root, name), temporary = archive + ".download";
  try {
    if (await checksum(archive) === sha256) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`${name}: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    if (await checksum(temporary) !== sha256) throw new Error(`${name}: checksum mismatch`);
    await rename(temporary, archive);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function prepareWindowsPython() {
  await mkdir(root, { recursive: true });
  await Promise.all(windowsArchives.map(download));
  await rm(join(root, "python"), { recursive: true, force: true });
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  execFileSync(tar, ["-xf", join(root, "python-windows.tar.gz"), "-C", root]);
  execFileSync(tar, ["-xf", join(root, "python-windows-full.tar.zst"), "-C", root, "python/licenses"]);
  await cp(join(root, "cacert.pem"), join(root, "python/cacert.pem"));
  execFileSync(join(root, "python/python.exe"), ["-I", "-B", "-c", zipWindowsStdlib, join(root, "python")], { stdio: "inherit" });
  execFileSync(join(root, "python/python.exe"), ["-I", "-B", "-c", pythonCheck], { stdio: "inherit" });
  console.log("Bundled Python 3.12.13 for Windows x64: checksums verified; licenses included.");
}

/**
 * Unpacks the checked signing tools where TrustedSigning looks for its packages, %LOCALAPPDATA%\TrustedSigning\<name>\<name>.<version>,
 * replacing whatever was there. Returns the module manifest that electron-builder imports by path.
 */
export async function prepareWindowsSigning() {
  const localAppData = process.env.LOCALAPPDATA;
  if (process.platform !== "win32" || !localAppData) throw new Error("Azure Artifact Signing runs only on Windows.");
  await mkdir(root, { recursive: true });
  const archive = (name, version) => `${name}.${version}.nupkg`;
  await Promise.all(signingTools.map(([name, version, url, sha256]) => download([archive(name, version), url, sha256])));
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  const folders = [];
  for (const [name, version, , , file] of signingTools) {
    const folder = join(localAppData, "TrustedSigning", name, `${name}.${version}`);
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    execFileSync(tar, ["-xf", join(root, archive(name, version)), "-C", folder]);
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
  console.log(`Azure signing: TrustedSigning ${moduleVersion} and its ${packages.length} NuGet packages, checksums verified.`);
  return join(folders[0], "TrustedSigning.psd1");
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
  execFileSync(binary, ["--version"], { stdio: "inherit" });
}

/** Bundled Pi CLI (`@earendil-works/pi-coding-agent`), pure JS/WASM for macOS, Linux, and Windows. */
export async function preparePi() {
  const target = join(root, "pi");
  const targetPkg = join(target, "package.json");
  const cli = join(target, "dist/bundle/cli.js");
  if (
    existsSync(targetPkg) &&
    existsSync(cli) &&
    existsSync(piWasm(target)) &&
    PI_RUNTIME_DEPS.every((dep) =>
      existsSync(join(target, "node_modules", dep, "package.json")),
    )
  ) {
    try {
      if (JSON.parse(readFileSync(targetPkg, "utf8")).version === PI_VERSION) return;
    } catch {}
  }
  const staging = join(root, "pi-staging");
  await mkdir(root, { recursive: true });
  await rm(staging, { recursive: true, force: true });
  await rm(target, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const tarball = join(root, `pi-${PI_VERSION}.tgz`);
  if (!existsSync(tarball)) {
    const res = await fetch(PI_TARBALL_URL, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) throw new Error(`Pi tarball download failed: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tarball + ".tmp"));
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(tarball + ".tmp")) hash.update(chunk);
    if (hash.digest("base64") !== PI_TARBALL_SHA512) {
      await rm(tarball + ".tmp", { force: true });
      throw new Error("Pi tarball checksum mismatch");
    }
    await rename(tarball + ".tmp", tarball);
  }
  execFileSync(
    npm,
    ["install", "--prefix", staging, tarball, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  const pkgRoot = join(staging, "node_modules/@earendil-works/pi-coding-agent");
  await mkdir(join(target, "dist"), { recursive: true });
  await cp(join(pkgRoot, "dist/bundle"), join(target, "dist/bundle"), { recursive: true });
  await cp(join(pkgRoot, "package.json"), targetPkg);
  if (existsSync(join(pkgRoot, "LICENSE"))) await cp(join(pkgRoot, "LICENSE"), join(target, "LICENSE"));
  for (const dep of PI_RUNTIME_DEPS) {
    const from = existsSync(join(pkgRoot, "node_modules", dep))
      ? join(pkgRoot, "node_modules", dep)
      : join(staging, "node_modules", dep);
    if (!existsSync(from)) {
      throw new Error(`Missing Pi runtime dependency: ${dep}`);
    }
    await mkdir(join(target, "node_modules", dep, ".."), { recursive: true });
    await cp(from, join(target, "node_modules", dep), { recursive: true });
  }
  await rm(staging, { recursive: true, force: true });
  if (!existsSync(piWasm(target))) throw new Error("Bundled Pi is missing quickjs-wasi/quickjs.wasm (codemode)");
  execFileSync(process.execPath, [cli, "--version"], { stdio: "inherit" });
  const rpcOut = execFileSync(
    process.execPath,
    [cli, "--mode", "rpc", "--no-session", "--no-extensions"],
    { input: '{"type":"get_available_models","id":"smoke"}\n', encoding: "utf8", timeout: 15_000 },
  );
  if (!rpcOut.includes('"id":"smoke"')) throw new Error("Bundled Pi RPC smoke check failed");
  console.log(`Bundled Pi ${PI_VERSION} (tarball checksum and RPC verified).`);
}

export async function prepareRuntimes() {
  if (process.platform === "win32" && process.arch === "x64") {
    await prepareWindowsPython();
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
  execFileSync("/usr/bin/tar", ["-xf", join(root, "python.tar.gz"), "-C", root]);
  execFileSync("/usr/bin/tar", ["-xf", join(root, "python-full.tar.zst"), "-C", root, "python/licenses"]);
  await cp(join(root, "cacert.pem"), join(root, "python/cacert.pem"));
  // Precompiled, so Python run without -B never writes .pyc into the signed app (#4556). Unchecked hashes stay valid
  // however copying, signing or updates change file times; -s keeps the build folder out of them.
  const python = join(root, "python");
  const compile = "-I -B -m compileall -q -f --invalidation-mode unchecked-hash";
  execFileSync(
    join(python, "bin/python3"),
    [...compile.split(" "), "-s", python, join(python, "lib/python3.12")],
    { stdio: "inherit" },
  );
  const staging = join(root, "git-extract"), git = join(root, "git");
  await mkdir(staging);
  execFileSync("/usr/bin/tar", ["-xf", join(root, "git.tar.gz"), "-C", staging]);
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
  await writeFile(join(git, "COPYING"), execFileSync("/usr/bin/tar", ["-xOf", join(root, "git-source.tar.gz"), `git-${gitCommit}/COPYING`]));
  await writeFile(join(git, "sources/BUILD.txt"), "Git 2.56.1, unmodified core binaries from desktop/dugite-native v2.56.1.\nCorresponding Git sources and compilation scripts are included here.\nGit LFS and Git Credential Manager are not bundled.\n");
  await rm(staging, { recursive: true, force: true });
  execFileSync(join(root, "python/bin/python3"), ["-I", "-B", "-c", pythonCheck], { stdio: "inherit" });
  execFileSync(join(git, "bin/git"), ["--version"], { stdio: "inherit" });
  await prepareCore();
  await preparePi();
  console.log("Bundled Python 3.12.13, Git 2.56.1, and Pi: checksums verified; licenses and Git sources included.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await prepareRuntimes();
