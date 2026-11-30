// Copied `.env` files stay untracked and unignored in a Cloud checkout, as Git sees them on the user's computer, so
// branch switches and clean-checkout checks behave as before. Instead, a Git config hook (Git 2.54+) refuses a commit
// that adds one (#2824). It runs alongside the project's own pre-commit hook, also with `core.hooksPath`, so husky and
// the like keep working. Installed as the agent by the Mac's copy and fork landing (project-copy.ts, fork.ts) and the
// website's setup (web/lib/cloud-start.ts). `--no-verify` still commits them.

/** The hook. A path a parent commit has (a tracked `.env.local`, or one a merge brings) is never refused. */
const HOOK = `#!/bin/bash
# Cloudroom copied the .env files listed in cloudroom-env-files, in this repository's Git folder, into this Cloud checkout (#2824).
list="$(git rev-parse --git-common-dir)/cloudroom-env-files"
[ -f "$list" ] || exit 0
while IFS= read -r -d '' path; do
  git ls-files --error-unmatch -- ":(literal)$path" >/dev/null 2>&1 || continue
  # rev-parse reads only trees, so a blob:none clone never fetches here.
  git rev-parse -q --verify "HEAD:$path" >/dev/null 2>&1 || git rev-parse -q --verify "MERGE_HEAD:$path" >/dev/null 2>&1 && continue
  echo "Cloudroom: $path is a .env file Cloudroom copied here, so it may hold secrets and is not committed. Unstage it: git rm --cached -- '$path'" >&2
  exit 1
done < "$list"`;

/** Run with bash, the checkout as $1 and the copied paths on stdin, NUL-separated: adds the `.env*` ones to
 *  `.git/cloudroom-env-files` and registers the hook, `.git/cloudroom-env-guard`, in the checkout's own Git config.
 *  Only in a checkout with its own `.git` folder; it writes nothing else of the project's. */
export const ENV_GUARD = `cd -- "$1" 2>/dev/null && [ -d .git ] && [ ! -L .git ] || exit 0
list=.git/cloudroom-env-files hook=.git/cloudroom-env-guard new= tmp=
trap 'rm -f -- "$new" "$tmp"' EXIT
new=$(mktemp .git/cloudroom-env-files.XXXXXX) || exit 0
{ cat -- "$list" 2>/dev/null; cat; } | while IFS= read -r -d '' p; do
  p=\${p#./}
  case \${p##*/} in .env*) printf '%s\\0' "$p" ;; esac
done | sort -zu > "$new"
[ -s "$new" ] || exit 0
tmp=$(mktemp .git/cloudroom-env-guard.XXXXXX) || exit 0
cat > "$tmp" <<'CLOUDROOM_HOOK'
${HOOK}
CLOUDROOM_HOOK
chmod 755 "$tmp" && mv -fT -- "$tmp" "$hook" && mv -fT -- "$new" "$list" && git config --local --replace-all hook.cloudroom-env-guard.event pre-commit \\
  && git config --local --replace-all hook.cloudroom-env-guard.command '"$(git rev-parse --git-common-dir)/cloudroom-env-guard"'`;
