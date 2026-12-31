import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const reviewPaths = [
  ".github/workflows/", "deploy/", "gui/apps/www/", "core/src/web", "gui/apps/desktop/",
  "gui/apps/android/", "gui/apps/cli/", "gui/plugins/github/", "gui/plugins/computer-use/",
  "gui/apps/server/src/services/cloudroom/", "core/src/computer_use/", "core/src/mac/",
  "core/src/session/", "gui/plugins/accounts/",
];

function git(args, allowed = [0]) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || !allowed.includes(result.status)) {
    throw new Error(result.error?.message || result.stderr.trim() || `git ${args[0]} exited ${result.status}`);
  }
  return result;
}

export function runPreflight(args) {
  if (args.length !== 2) throw new Error("Usage: node repository-upstream-preflight.mjs AGENCY_REF UPSTREAM_REF");
  const resolve = (ref) => git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).stdout.trim();
  const agency = resolve(args[0]);
  const upstream = resolve(args[1]);
  const bases = git(["merge-base", "--all", agency, upstream]).stdout.trim().split("\n");
  if (bases.length !== 1) throw new Error("Multiple merge bases; review upstream history manually.");
  const [ahead, behind] = git(["rev-list", "--left-right", "--count", `${agency}...${upstream}`])
    .stdout.trim().split(/\s+/).map(Number);
  const merge = git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", agency, upstream], [0, 1]);
  const [tree, ...paths] = merge.stdout.split("\0").filter(Boolean);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree ?? "")) {
    throw new Error("Git did not return a merge tree.");
  }
  const pathsFor = (revision) => git(["diff", "--name-only", "--no-renames", "-z", bases[0], revision])
    .stdout.split("\0").filter(Boolean);
  const agencyPaths = new Set(pathsFor(agency));
  const upstreamPaths = pathsFor(upstream);
  return {
    agency, upstream, mergeBase: bases[0], ahead, behind, clean: merge.status === 0,
    conflicts: [...new Set(paths)].sort(),
    overlappingPaths: upstreamPaths.filter((path) => agencyPaths.has(path)).sort(),
    reviewPaths: upstreamPaths.filter((path) =>
      reviewPaths.some((prefix) => path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`) ||
        path === `${prefix}.rs`)).sort(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = runPreflight(process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.clean ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
