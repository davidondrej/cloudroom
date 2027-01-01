/** What a tool downloads or builds again on a Cloud disk, each with a NUL after it: package managers' stores, and every
 *  project's Git-ignored node_modules and build folders. Never a build folder holding a .env or another repository. */
export const CACHES = String.raw`caches() {
  for c in /var/lib/cloudroom-cache/npm/_cacache ~/.npm/_cacache ~/.cache/pip ~/.cache/uv ~/.cache/yarn ~/.cache/pnpm ~/.cache/go-build ~/.cache/node-gyp ~/.local/share/pnpm/store ~/.bun/install/cache ~/.cargo/registry ~/.cargo/git ~/go/pkg/mod ~/.gradle/caches ~/.m2/repository; do
    [ ! -e "$c" ] || printf '%s\0' "$c"
  done
  for repo in /code/*/ /repos/*/ /repos/*/*/; do
    [ -e "$repo.git" ] || continue
    git -C "$repo" ls-files -z --others --ignored --exclude-standard --directory 2>/dev/null | while IFS= read -r -d '' path; do
      case "$path" in */) ;; *) continue ;; esac
      case "$(basename "$path")" in
        node_modules|.pnpm-store) printf '%s\0' "$repo$path" ;;
        .next|.nuxt|.svelte-kit|.turbo|.parcel-cache|.vite|dist|build|target|__pycache__|.pytest_cache|.mypy_cache|.ruff_cache|coverage|.gradle)
          [ -n "$(find "$repo$path" \( -name '.env*' -o -name .git \) -print -quit 2>/dev/null)" ] || printf '%s\0' "$repo$path" ;;
      esac
    done
  done
}`;

/** "Clear caches" on a full Cloud disk: moves them to a single trash folder first, then deletes last.
 *  With no inode or block left for the trash, each one is deleted where it is (#4442). Core runs it as the agent
 *  (disk.ts). So does the website before setup when Core can't come up (web/lib/sandbox/runtime.ts), with
 *  `in-place`: no trash, so each folder frees its space at once and a run its time limit cuts short keeps what it freed.
 *  It stops before it deletes anything when HOME is empty, unset, not absolute or not a folder: every path hangs off it.
 *  No imports: the website loads this file as it is. */
export const CLEAR_DISK = String.raw`case $HOME in /?*) [ -d "$HOME" ] || exit 1 ;; *) exit 1 ;; esac
${CACHES}
# Go keeps its modules read-only.
gone() { rm -rf -- "$1" 2>/dev/null || { chmod -R u+w -- "$1" 2>/dev/null; rm -rf -- "$1"; }; }
avail() { df -B1 --output=avail "$HOME" | tail -1; }
before=$(avail)
# Most of the 5% an older image keeps for root (web/sandbox-image.sh).
sudo -n /usr/sbin/tune2fs -m 1 "$(findmnt -no SOURCE /)" >/dev/null 2>&1
trash="$HOME/.cache/cloudroom-trash"
gone "$trash" || exit 1
dev=; [ "$1" = in-place ] || { mkdir -p "$trash" && dev=$(stat -c %d "$trash"); }
caches | while IFS= read -r -d '' c; do
  if [ "$(stat -c %d -- "$c")" = "$dev" ] && d=$(mktemp -d "$trash/XXXXXX") && mv -- "$c" "$d/x"; then :; else gone "$c"; fi
done
gone "$trash"
sync -f "$HOME" 2>/dev/null
echo $(( $(avail) - before ))`;
