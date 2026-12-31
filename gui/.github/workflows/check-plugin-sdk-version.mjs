import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { compareSemver } from "../../scripts/lib/semver.mjs";

// Restore the public SDK contract boundary from e6f5470b. Run from the GUI
// workspace, whether it is at the Git root or nested under gui/.
const surface = [
  "app-contract.ts",
  "app.ts",
  "backend-contract.ts",
  "host-contract.ts",
  "host.ts",
  "index.ts",
  "provider-bridge.ts",
  "rpc-contract.ts",
].map((name) => `packages/plugin-sdk/src/${name}`);
const versionPath = "packages/domain/src/plugin-sdk-version.ts";
const manifestPath = "packages/plugin-sdk/package.json";

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function mergeBase() {
  const branch = process.env.GITHUB_BASE_REF || "main";
  const remote = `refs/remotes/origin/${branch}`;
  const pinned = process.env.SDK_BASE_SHA;
  if (pinned && !/^[0-9a-f]{40}$/u.test(pinned)) {
    throw new Error("Invalid SDK_BASE_SHA.");
  }
  // A local branch is a fallback only for repositories without the remote ref.
  // Missing ancestry on a shallow checkout must never select a different base.
  const ref =
    pinned ||
    (git("for-each-ref", "--format=%(refname)", remote)
      .split("\n")
      .includes(remote)
      ? remote
      : `refs/heads/${branch}`);
  try {
    return git("merge-base", ref, "HEAD");
  } catch {
    throw new Error(
      `Cannot resolve a merge base for ${ref}. Fetch its history first.`,
    );
  }
}

function sdkVersion(commit) {
  // Parse the committed module without evaluating it. Ignore comments and
  // count all declarations of this binding, including computed initializers.
  const ts = createRequire(import.meta.url)("typescript");
  const source = ts.createSourceFile(
    versionPath,
    git("show", `${commit}:./${versionPath}`),
    ts.ScriptTarget.Latest,
  );
  const matches = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === "PLUGIN_SDK_VERSION"
      ) {
        matches.push({ statement, declaration });
      }
    }
  }
  const match = matches[0];
  if (
    source.parseDiagnostics.length ||
    matches.length !== 1 ||
    !(match.statement.declarationList.flags & ts.NodeFlags.Const) ||
    !match.statement.modifiers?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    ) ||
    !match.declaration.initializer ||
    !ts.isStringLiteral(match.declaration.initializer)
  ) {
    throw new Error(
      `Expected one exported PLUGIN_SDK_VERSION string constant in ${versionPath}.`,
    );
  }
  return match.declaration.initializer.text;
}

function check() {
  const base = mergeBase();
  const files = git(
    "diff",
    "--relative",
    "--name-only",
    "--no-renames",
    base,
    "HEAD",
    "--",
    ...surface,
  );
  if (!files) return;

  try {
    const current = sdkVersion("HEAD");
    const previous = sdkVersion(base);
    const manifest = JSON.parse(git("show", `HEAD:./${manifestPath}`));
    if (manifest.version !== current || compareSemver(current, previous) <= 0) {
      throw new Error(
        `Expected matching SDK and manifest versions greater than ${previous}.`,
      );
    }
  } catch (error) {
    throw new Error(
      `Plugin SDK surface changed without a version bump:\n${files}\n${error.message}`,
    );
  }
}

try {
  check();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
