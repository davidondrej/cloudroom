#!/usr/bin/env bash
# Behaviour tests for the upstream automation scripts. No new dependencies.
# Run from anywhere: automations/test/collect.test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
scripts="$root/automations/scripts"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/opencode/upstream-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

pass=0
fail=0
ok()  { pass=$((pass + 1)); printf 'ok - %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'not ok - %s\n' "$1"; }

assert_contains() {
  local haystack="$1" needle="$2" name="$3"
  if printf '%s' "$haystack" | grep -Fq -- "$needle"; then
    ok "$name"
  else
    bad "$name (missing: $needle)"
  fi
}

assert_not_contains() {
  local haystack="$1" needle="$2" name="$3"
  if printf '%s' "$haystack" | grep -Fq -- "$needle"; then
    bad "$name (unexpected: $needle)"
  else
    ok "$name"
  fi
}

assert_eq() {
  local actual="$1" expected="$2" name="$3"
  if [ "$actual" = "$expected" ]; then
    ok "$name"
  else
    bad "$name (expected '$expected', got '$actual')"
  fi
}

count_sections() {
  printf '%s\n' "$1" | grep -c '^## [0-9a-f]\{7,\} — ' || true
}

# ---------------------------------------------------------------- fixture ---
remote="$tmp/upstream.git"
repo="$tmp/repo"
up="$tmp/upstream-work"
git init -q --bare "$remote"
git -C "$remote" symbolic-ref HEAD refs/heads/main
git init -q "$repo"
git -C "$repo" config user.email test@example.com
git -C "$repo" config user.name Test
mkdir -p "$repo/gui/apps/app/src" "$repo/gui/packages/pkg" "$repo/core/docs"
cat > "$repo/gui/CHANGELOG.md" <<'EOF'
# Changelog

## v1
- Base item.
EOF
cat > "$repo/gui/apps/app/src/ForkOwned.tsx" <<'EOF'
export const value = "base";
EOF
cat > "$repo/core/docs/api.md" <<'EOF'
# API

GET /v1/health
EOF
printf 'export const pkg = 1;\n' > "$repo/gui/packages/pkg/index.ts"
git -C "$repo" add .
git -C "$repo" commit -qm "base"
git -C "$repo" branch -M main
git -C "$repo" remote add upstream "$remote"
git -C "$repo" push -q upstream main

git clone -q "$remote" "$up"
git -C "$up" config user.email test@example.com
git -C "$up" config user.name Upstream
cat > "$up/gui/CHANGELOG.md" <<'EOF'
# Changelog

## v1
- Base item.

## v2
- **Thing** — does a thing.
- **Other** — does another thing.
EOF
printf 'export const value = "upstream";\n' > "$up/gui/apps/app/src/ForkOwned.tsx"
printf 'export const fresh = true;\n' > "$up/gui/apps/app/src/New.tsx"
cat >> "$up/core/docs/api.md" <<'EOF'
GET /v1/things
EOF
git -C "$up" add .
git -C "$up" commit -qm "Publish GUI v2 and core 0.1.1"
sha_a="$(git -C "$up" rev-parse HEAD)"
printf 'export const pkg = 2;\n' > "$up/gui/packages/pkg/index.ts"
git -C "$up" add .
git -C "$up" commit -qm "Publish GUI v3 and core 0.1.2"
sha_b="$(git -C "$up" rev-parse HEAD)"
git -C "$up" push -q origin main

printf 'export const value = "fork";\n' > "$repo/gui/apps/app/src/ForkOwned.tsx"
git -C "$repo" add .
git -C "$repo" commit -qm "fork divergence"
base="$(git -C "$repo" merge-base upstream/main HEAD 2>/dev/null || true)"
if [ -z "$base" ]; then
  git -C "$repo" fetch -q upstream main
  base="$(git -C "$repo" merge-base upstream/main HEAD)"
fi
git -C "$repo" fetch -q upstream main

# --------------------------------------------------------------- collect ---
if out="$(CLOUDROOM_REPO="$repo" bash "$scripts/collect.sh" "$base" upstream/main 2>&1)"; then
  status=0
else
  status=$?
fi
assert_eq "$status" "0" "collect exits 0 on a real range"
assert_eq "$(count_sections "$out")" "2" "collect emits one section per commit"
assert_contains "$out" "Changelog additions" "collect shows changelog additions"
assert_contains "$out" "**Thing**" "collect keeps the changelog entry text"
assert_contains "$out" "core/docs/api.md additions" "collect flags the API surface"
assert_contains "$out" "collides with fork: 1" "collect computes a collision count"
assert_contains "$out" "collides with fork: 0" "collect reports a clean commit"

if CLOUDROOM_REPO="$repo" bash "$scripts/collect.sh" upstream/main upstream/main >/dev/null 2>&1; then
  bad "collect exits 1 on an empty range"
else
  ok "collect exits 1 on an empty range"
fi

# --------------------------------------------------------------- watcher ---
# Fake room-cli: record the trigger call, never start a real loop.
watch_bin="$tmp/watch-bin"
mkdir -p "$watch_bin"
cat > "$watch_bin/room-cli" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_LOOP_LOG:?}"
if [ "${1:-} ${2:-}" = "loop run" ]; then
  printf '{"run": {"id": "arun_test"}}\n'
  exit 0
fi
exit 1
EOF
chmod +x "$watch_bin/room-cli"
export FAKE_LOOP_LOG="$tmp/watch-loop.log"
: > "$FAKE_LOOP_LOG"
watch_run() {
  CLOUDROOM_REPO="$repo" ROOM_CLI="$watch_bin/room-cli" \
    CLOUDROOM_REVIEW_LOOP_ID="auto_test" \
    CLOUDROOM_TRIGGER_FRESH_SECONDS="${WATCH_FRESH:-5400}" \
    bash "$scripts/watch-upstream.sh"
}

if out="$(watch_run 2>&1)"; then
  status=0
else
  status=$?
fi
pending="$repo/automations/state/pending.json"
triggered="$repo/automations/state/triggered"
assert_eq "$status" "0" "watcher exits 0"
assert_eq "$out" "" "watcher is silent on a new batch"
assert_contains "$(cat "$pending")" '"count": 2' "watcher parks both commits"
assert_eq "$(grep -o '"sha"' "$pending" | wc -l | tr -d ' ')" "2" "watcher writes two SHAs"
assert_contains "$(cat "$FAKE_LOOP_LOG")" "loop run auto_test --project proj_ht6svf2z25 --json" "watcher starts the review loop"
assert_eq "$(grep -c 'loop run' "$FAKE_LOOP_LOG" || true)" "1" "watcher writes one trigger"
if [ -s "$triggered" ]; then ok "watcher writes a trigger marker"; else bad "watcher writes a trigger marker"; fi

if out="$(watch_run 2>&1)"; then status=0; else status=$?; fi
assert_eq "$status" "0" "watcher second run exits 0"
assert_eq "$out" "" "watcher second run is silent"
assert_eq "$(grep -o '"sha"' "$pending" | wc -l | tr -d ' ')" "2" "watcher does not duplicate SHAs"
assert_eq "$(grep -c 'loop run' "$FAKE_LOOP_LOG" || true)" "1" "fresh marker suppresses a duplicate trigger"

# ---------------------------------------------------------------- ledger ---
CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" add "$sha_a"
CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" add "${sha_a:0:7}"
assert_eq "$(wc -l < "$repo/automations/state/seen.txt" | tr -d ' ')" "1" "ledger add is idempotent"

watch_run
assert_contains "$(cat "$pending")" '"count": 1' "watcher drops a ledgered SHA"
assert_not_contains "$(cat "$pending")" "$sha_a" "watcher no longer reports the ledgered SHA"
assert_eq "$(grep -c 'loop run' "$FAKE_LOOP_LOG" || true)" "1" "fresh marker survives a ledger update"

# A stale marker means the review failed or was stopped: retry once.
printf '0\narun_test\n' > "$triggered"
watch_run
assert_eq "$(grep -c 'loop run' "$FAKE_LOOP_LOG" || true)" "2" "stale marker retriggers once"
if [ "$(sed -n '1p' "$triggered")" = "0" ]; then
  bad "stale marker is refreshed"
else
  ok "stale marker is refreshed"
fi

# A failed trigger clears the marker so the next tick can retry.
fail_bin="$tmp/fail-bin"
mkdir -p "$fail_bin"
cat > "$fail_bin/room-cli" <<'EOF'
#!/usr/bin/env bash
printf 'trigger failed\n' >&2
exit 1
EOF
chmod +x "$fail_bin/room-cli"
rm -f "$triggered"
if out="$(CLOUDROOM_REPO="$repo" ROOM_CLI="$fail_bin/room-cli" CLOUDROOM_REVIEW_LOOP_ID="auto_test" bash "$scripts/watch-upstream.sh" 2>&1)"; then status=0; else status=$?; fi
assert_eq "$status" "0" "failed trigger does not fail the watcher"
assert_contains "$out" "could not trigger review loop" "failed trigger is reported once"
if [ -e "$triggered" ]; then bad "failed trigger clears the marker"; else ok "failed trigger clears the marker"; fi

CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" mark "$sha_b" "skip:release plumbing"
if out="$(watch_run 2>&1)"; then status=0; else status=$?; fi
assert_eq "$status" "0" "watcher exits 0 when everything is seen"
assert_eq "$out" "" "watcher is silent when everything is seen"
if [ -e "$pending" ]; then bad "watcher clears pending when everything is seen"; else ok "watcher clears pending when everything is seen"; fi
if [ -e "$triggered" ]; then bad "watcher clears the marker when everything is seen"; else ok "watcher clears the marker when everything is seen"; fi
assert_eq "$(grep -c 'loop run' "$FAKE_LOOP_LOG" || true)" "2" "empty queue does not trigger a review"
assert_eq "$(grep -c '^- ' "$repo/automations/decisions.md")" "1" "ledger records one decision"
assert_contains "$(CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" list)" "Seen: 2" "ledger list reports seen count"
assert_contains "$(CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" list)" "skip — release plumbing" "ledger list shows the decision"

if CLOUDROOM_REPO="$repo" bash "$scripts/ledger.sh" add deadbeef >/dev/null 2>&1; then
  bad "ledger rejects a non-commit"
else
  ok "ledger rejects a non-commit"
fi

cat > "$pending" <<EOF
{"count": 2, "commits": [
  {"sha": "$sha_a", "subject": "a"},
  {"sha": "$sha_b", "subject": "b"}
]}
EOF
if CLOUDROOM_REPO="$repo" bash "$scripts/collect.sh" >/dev/null 2>&1; then
  bad "collect skips commits already in the ledger"
else
  ok "collect skips commits already in the ledger"
fi
rm -f "$pending"

# ------------------------------------------------------------ plan-areas ---
if out="$(CLOUDROOM_REPO="$repo" bash "$scripts/plan-areas.sh" "$base" upstream/main 2>&1)"; then status=0; else status=$?; fi
assert_eq "$status" "0" "plan-areas accepts a two-arg range"
assert_contains "$out" "Commits: 2" "plan-areas counts commits"
assert_contains "$out" "Files: 5" "plan-areas counts unique files"
assert_contains "$out" "gui/apps" "plan-areas lists gui/apps"
assert_contains "$out" "gui/packages" "plan-areas lists gui/packages"
assert_contains "$out" "core" "plan-areas lists core"
assert_contains "$out" "Fan-out: NO" "plan-areas stays single-agent under the threshold"

out="$(CLOUDROOM_REPO="$repo" FANOUT_FILE_LIMIT=2 FANOUT_LINE_LIMIT=999999 bash "$scripts/plan-areas.sh" "$base..upstream/main" 2>&1)"
assert_contains "$out" "Fan-out: YES" "plan-areas fans out over the file threshold"

out="$(CLOUDROOM_REPO="$repo" FANOUT_FILE_LIMIT=0 FANOUT_LINE_LIMIT=0 bash "$scripts/plan-areas.sh" "$sha_a" "$sha_b" 2>&1)"
assert_contains "$out" "Fan-out: NO (single area; one agent)" "plan-areas never fans out a single-area release"

if CLOUDROOM_REPO="$repo" bash "$scripts/plan-areas.sh" nope..upstream/main >/dev/null 2>&1; then
  bad "plan-areas rejects a bad range"
else
  ok "plan-areas rejects a bad range"
fi

# --------------------------------------------------------- model resolve ---
dead_config="$tmp/dead-config.json"
cat > "$dead_config" <<'EOF'
{
  "areas": {
    "gui/apps": { "provider": "acp-dead", "model": "dead/model" }
  },
  "fallback": [
    { "provider": "acp-ok", "model": "ok/model" }
  ]
}
EOF
mkdir -p "$tmp/fakebin"
cat > "$tmp/fakebin/room-cli" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-} ${2:-} ${3:-}" = "provider models acp-ok" ]; then
  printf '[{"model": "ok/model"}]\n'
  exit 0
fi
exit 1
EOF
chmod +x "$tmp/fakebin/room-cli"
out="$(MODEL_CONFIG="$dead_config" ROOM_CLI="$tmp/fakebin/room-cli" bash "$scripts/resolve-model.sh" gui/apps 2>&1)"
assert_contains "$out" "provider=acp-ok" "resolver falls back when the first model is dead"
assert_contains "$out" "model=ok/model" "resolver prints the fallback model"
assert_contains "$out" "source=fallback" "resolver names the fallback source"

cat > "$tmp/dead-config-2.json" <<'EOF'
{
  "areas": { "gui/apps": { "provider": "acp-dead", "model": "dead/model" } },
  "fallback": [ { "provider": "acp-dead-2", "model": "dead/model-2" } ]
}
EOF
if out="$(MODEL_CONFIG="$tmp/dead-config-2.json" ROOM_CLI="$tmp/fakebin/room-cli" bash "$scripts/resolve-model.sh" gui/apps 2>&1)"; then
  bad "resolver exits 1 when every model is dead"
else
  ok "resolver exits 1 when every model is dead"
fi
assert_contains "$out" "source=unreviewed" "resolver marks the area unreviewed"
assert_contains "$out" "failed=" "resolver names the models that failed"

for area in gui/apps gui/packages gui/plugins core; do
  assert_contains "$(cat "$root/automations/config.json")" "\"$area\":" "config has $area"
done
assert_contains "$(cat "$root/automations/config.json")" '"fallback":' "config has a fallback chain"

# --------------------------------------------------------------- prompts ---
area_prompt="$(cat "$root/automations/prompts/area.md")"
for placeholder in '{{AREA}}' '{{BATCH}}' '{{RANGE}}' '{{FILES}}' '{{HANDOFF}}' '{{MODEL}}' '{{COLLISIONS}}'; do
  assert_contains "$area_prompt" "$placeholder" "area prompt has $placeholder"
done
assert_contains "$area_prompt" "15 lines" "area prompt sets the 15-line summary contract"
assert_contains "$area_prompt" "Never resolve a collision" "area prompt forbids collision resolution"

apply_prompt="$(cat "$root/automations/prompts/apply.md")"
for placeholder in '{{BATCH}}' '{{ITEMS}}' '{{BRANCH}}' '{{WORKTREE}}' '{{BASE}}' '{{CHECKS}}' '{{COMMIT_PREFIX}}'; do
  assert_contains "$apply_prompt" "$placeholder" "apply prompt has $placeholder"
done
assert_contains "$apply_prompt" "Never push" "apply prompt stops before push"
assert_contains "$apply_prompt" "Never run \`git merge upstream/main\`" "apply prompt forbids merging upstream"

pass1_prompt="$(cat "$root/automations/prompts/pass1.md")"
assert_contains "$pass1_prompt" "No pending upstream commits." "pass1 handles an empty queue"
assert_contains "$pass1_prompt" "room-cli thread update --self" "pass1 renames its fresh thread"
assert_contains "$pass1_prompt" "Production path" "pass1 includes the production path"
assert_contains "$pass1_prompt" "Fan-out: YES" "pass1 auto-fans out a large batch"
assert_contains "$pass1_prompt" "Never archive, delete, hide, or stop" "pass1 keeps every thread"
assert_contains "$pass1_prompt" "area children" "pass1 spawns area children for detail"
assert_contains "$pass1_prompt" '--environment "$PWD"' "area children share the checkout"
assert_contains "$pass1_prompt" "Exact scope" "area prompt scope is checked"

graph="$(awk '/^```mermaid$/{inside=1;next} inside && /^```$/{exit} inside{print}' "$root/automations/prompts/pass1.md")"
if [ -n "$graph" ]; then
  ok "pass1 prompt contains a mermaid block"
else
  bad "pass1 prompt contains a mermaid block"
fi
assert_eq "$(printf '%s' "$graph" | tr -cd '[' | wc -c | tr -d ' ')" "$(printf '%s' "$graph" | tr -cd ']' | wc -c | tr -d ' ')" "mermaid brackets balance"
quotes="$(printf '%s' "$graph" | tr -cd '"' | wc -c | tr -d ' ')"
if [ $((quotes % 2)) -eq 0 ]; then
  ok "mermaid quotes are balanced"
else
  bad "mermaid quotes are balanced"
fi
if printf '%s\n' "$graph" | grep -Eq '\[[^"]*:[^"]*\]'; then
  bad "mermaid has no unquoted colon labels"
else
  ok "mermaid has no unquoted colon labels"
fi

# --------------------------------------------------------------- cleanup ---
cleanup_bin="$tmp/cleanup-bin"
mkdir -p "$cleanup_bin"
cat > "$cleanup_bin/room-cli" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_ROOM_LOG:?}"
case "${1:-} ${2:-}" in
  "thread show")
    if [ -e "${FAKE_ARCHIVED:?}" ]; then archived=123; else archived=null; fi
    printf '{"archivedAt": %s, "environmentId": "env_test"}\n' "$archived"
    ;;
  "thread archive") touch "${FAKE_ARCHIVED:?}" ;;
  "environment show")
    if [ "${FAKE_UNMANAGED:-0}" = "1" ]; then
      printf '{"id": "env_test", "path": "/tmp/wt", "isWorktree": false, "managed": false, "status": "ready"}\n'
    elif [ -e "${FAKE_DESTROYED:?}" ]; then
      printf '{"id": "env_test", "path": "/tmp/wt", "isWorktree": true, "managed": true, "status": "ready", "lifecycle": {"phase": "parked"}}\n'
    else
      printf '{"id": "env_test", "path": "/tmp/wt", "isWorktree": true, "managed": true, "status": "ready", "lifecycle": {"phase": "active"}}\n'
    fi
    ;;
  "environment delete") touch "${FAKE_DESTROYED:?}" ;;
  *) printf 'unexpected call: %s\n' "$*" >&2; exit 1 ;;
esac
EOF
chmod +x "$cleanup_bin/room-cli"

export FAKE_ROOM_LOG="$tmp/cleanup.log"
export FAKE_ARCHIVED="$tmp/archived.marker"
export FAKE_DESTROYED="$tmp/destroyed.marker"
: > "$FAKE_ROOM_LOG"
out="$(PATH="$cleanup_bin:$PATH" bash "$scripts/cleanup.sh" --dry-run thr_test 2>&1)"
assert_contains "$out" "dry run: would archive thread" "cleanup dry-run plans the archive"
assert_contains "$out" "dry run: would delete environment" "cleanup dry-run plans the delete"
assert_not_contains "$(cat "$FAKE_ROOM_LOG")" "thread archive" "cleanup dry-run does not archive"

: > "$FAKE_ROOM_LOG"
out="$(PATH="$cleanup_bin:$PATH" bash "$scripts/cleanup.sh" thr_test 2>&1)"
assert_contains "$out" "done: thread archived, environment parked/destroyed" "cleanup archives and deletes"
archive_line="$(grep -n 'thread archive' "$FAKE_ROOM_LOG" | head -1 | cut -d: -f1)"
delete_line="$(grep -n 'environment delete' "$FAKE_ROOM_LOG" | head -1 | cut -d: -f1)"
if [ -n "$archive_line" ] && [ -n "$delete_line" ] && [ "$archive_line" -lt "$delete_line" ]; then
  ok "cleanup archives before deleting the environment"
else
  bad "cleanup archives before deleting the environment"
fi

rm -f "$FAKE_ARCHIVED" "$FAKE_DESTROYED"
: > "$FAKE_ROOM_LOG"
if out="$(PATH="$cleanup_bin:$PATH" FAKE_UNMANAGED=1 bash "$scripts/cleanup.sh" thr_test 2>&1)"; then
  bad "cleanup refuses an unmanaged environment"
else
  ok "cleanup refuses an unmanaged environment"
fi
assert_contains "$out" "refusing to delete unmanaged" "cleanup explains the unmanaged refusal"
assert_not_contains "$(cat "$FAKE_ROOM_LOG")" "thread archive" "cleanup does not archive on refusal"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
