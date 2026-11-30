#!/usr/bin/env bash
# tests/test-setup-pi5.sh - tests for setup-pi5.sh and the update script it writes
#
#   bash tests/test-setup-pi5.sh
#
# setup-pi5.sh needs root and changes the system, so it never runs here as a
# whole. The tests take single functions out of it and run the data update
# (update-pi5.sh -> scripts/update-data.sh) and the software check against a
# throwaway repository built from the WORKING TREE (uncommitted changes
# included): real git, real scripts/publish.js and quality gate (needs node),
# fake docker, curl, apt-get and systemctl; a fake flock where there is none
# (macOS). Nothing leaves the temporary directory; Telegram messages end up in
# a log file.
# The settings in ( … ) are read by functions loaded with eval, in a subshell on
# purpose; single quotes keep $ literal for the fakes and the expected text.
# shellcheck disable=SC2016,SC2030,SC2031,SC2034
set -uo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
setup=$root/setup-pi5.sh
tmp=$(mktemp -d)
trap '[ -n "${KEEP_TMP:-}" ] || rm -rf "$tmp"' EXIT
pass=0 nfail=0

ok_() { pass=$((pass + 1)); printf '  ok    %s\n' "$1"; }
fail_() { nfail=$((nfail + 1)); printf '  FAIL  %s\n' "$1"; [ -z "${2:-}" ] || printf '        %s\n' "$2"; }
# same NAME ACTUAL EXPECTED
same() { if [ "$2" = "$3" ]; then ok_ "$1"; else fail_ "$1" "got '$2', expected '$3'"; fi; }
# has NAME FILE TEXT - FILE contains TEXT
has() { if grep -qF -- "$3" "$2" 2>/dev/null; then ok_ "$1"; else fail_ "$1" "'$3' not in $(basename "$2"): $(head -c 300 "$2" 2>/dev/null)"; fi; }
# lacks NAME FILE TEXT - FILE does not contain TEXT
lacks() { if grep -qF -- "$3" "$2" 2>/dev/null; then fail_ "$1" "'$3' found in $(basename "$2")"; else ok_ "$1"; fi; }

command -v node >/dev/null || { echo "node is needed (generate-lists.js)"; exit 2; }
# The scripts call a host Pi-hole directly (pihole -g, sqlite3 on its gravity.db);
# there is no fake for that, so never run where a real one is installed.
if command -v pihole >/dev/null; then
  echo "Pi-hole is installed here ($(command -v pihole)); the tests would call it. Run them on another machine."
  exit 2
fi
G=(git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false)

# fn NAME - the function NAME from setup-pi5.sh as text; a brace at the start
# of a line inside the update script's heredoc does not end it
fn() {
  awk -v n="$1" '
    $0 ~ "^" n "\\(\\) \\{" { on = 1 }
    on { print }
    on && /<</ && /UPDATESCRIPT.$/ { here = 1 }
    on && /^UPDATESCRIPT$/ { here = 0; next }
    on && !here && /^}$/ { exit }
  ' "$setup"
}
eval "$(grep '^LIST_URL=' "$setup")"
# a placeholder that matches nothing, so the URL checks fail instead of the run
[ -n "${LIST_URL:-}" ] || LIST_URL="(setup-pi5.sh defines no LIST_URL)"
ok() { echo "ok: $*"; }
warn() { echo "warn: $*"; }
info() { echo "info: $*"; }
die() { echo "die: $*"; exit 1; }

# --- fakes -----------------------------------------------------------------
bin=$tmp/bin log=$tmp/log
mkdir -p "$bin" "$tmp/fakenode"
cat >"$bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/curl.log"
EOF
cat >"$bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/docker.log"
if [ "$1" = ps ]; then printf '%s' "${FAKE_CONTAINERS:-}" | tr ' ' '\n'; fi
exit 0
EOF
for t in apt-get systemctl; do
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"$FAKE_LOG/%s.log"\n' "$t" >"$bin/$t"
done
cat >"$tmp/fakenode/node" <<'EOF'
#!/usr/bin/env bash
echo "$FAKE_NODE_VERSION"
EOF
# flock: the real one where there is one (Linux, CI); else a stand-in that
# says "held" when FAKE_FLOCK_HELD=1
REAL_FLOCK=$(command -v flock || true)
if [ -z "$REAL_FLOCK" ]; then
  printf '#!/usr/bin/env bash\n[ "${FAKE_FLOCK_HELD:-0}" = 1 ] && exit 1\nexit 0\n' >"$bin/flock"
fi
chmod +x "$bin"/* "$tmp/fakenode/node"
export FAKE_LOG=$log

# the working tree as a repository (tracked and new files, not ignored ones)
mkdir -p "$tmp/src"
(cd "$root" && git ls-files -co --exclude-standard -z | xargs -0 tar cf - 2>/dev/null) | tar xf - -C "$tmp/src"
(cd "$tmp/src" && git init -q -b main && "${G[@]}" add -A && "${G[@]}" commit -qm "working tree") >/dev/null

# publish_upstream - what the CI does: one hand domain less, publish.js (gate),
# commit; prints nothing, fails when the gate fails
publish_upstream() {
  (cd "$tmp/up" &&
    node -e '
      const db = require("./lib/db.js"); const d = db.load(db.DB_PATH);
      const i = d.domains.findIndex(r => r.origin === "hand"); d.domains.splice(i, 1);
      db.save(d);' &&
    node scripts/publish.js --no-zone >/dev/null &&
    "${G[@]}" commit -qam "auto-update blocklists")
}

# fresh [SKIP_PIHOLE] - an installed Pi, then a new list release upstream:
#   upstream: the repository above; install: cloned from it, configured by
#   setup-pi5.sh's write_update_script; upstream again: CI published new lists
fresh() {
  rm -rf "$tmp/up" "$tmp/inst" "$log" "$tmp/state" "$tmp/config"
  mkdir -p "$log"
  git clone -q "$tmp/src" "$tmp/up"
  git clone -q "$tmp/up" "$tmp/inst"
  (INSTALL_DIR=$tmp/inst PIHOLE_CONTAINER=pihole SKIP_PIHOLE=${1:-0} STATE_DIR=$tmp/state
    LOCK_FILE=$tmp/lock LOG_FILE=$log/update.log METRICS_FILE=${FRESH_METRICS:-} DNSBL_CONFIG=$tmp/config
    eval "$(fn write_update_script)"
    write_update_script) >/dev/null
  printf 'BOT_TOKEN=1:fake\nCHAT_ID=1\n' >"$tmp/inst/.telegram"
  OLD_HEAD=$(head_of "$tmp/inst")
  publish_upstream || fail_ "upstream publish (test setup)"
}
# update [CONTAINERS] - runs the installed update-pi5.sh, prints its exit code
update() {
  (cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config FAKE_CONTAINERS="${1:-}" bash "$tmp/inst/update-pi5.sh") >"$log/out" 2>&1
  echo $?
}
head_of() { git -C "$1" rev-parse HEAD; }
lists_like() { diff -r "$1/lists" "$2/lists" >/dev/null && echo same || echo different; }
state_result() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).result' "$tmp/state/state.json" 2>/dev/null; }

echo "data update, new lists published"
fresh
same "the install starts with the old lists" "$(lists_like "$tmp/inst" "$tmp/up")" different
same "the update runs through" "$(update pihole)" 0
same "  ... and the lists are upstream's" "$(lists_like "$tmp/inst" "$tmp/up")" same
same "  ... while the code stays where it was (HEAD not moved)" "$(head_of "$tmp/inst")" "$OLD_HEAD"
same "  ... and no code file changed" "$(git -C "$tmp/inst" status --porcelain -- . ':(exclude)lists' | grep -c .)" 0
same "  ... the state says ok" "$(state_result)" ok
same "  ... and a last-known-good snapshot is taken" "$([ -f "$tmp/state/lkg/current.json" ] && echo yes)" yes
has "  ... and reports on Telegram" "$log/curl.log" "Blocklist updated"
has "a Pi-hole in Docker gets its gravity refreshed" "$log/docker.log" "exec pihole pihole -g"
has "  ... and the message says so" "$log/curl.log" "Pi-hole gravity refreshed"
rm -f "$log/curl.log"
same "a second run with nothing new runs through" "$(update pihole)" 0
lacks "  ... without a Telegram message every 6 hours" "$log/curl.log" "Blocklist updated"

echo "rollback on the Pi"
fresh
cp -R "$tmp/inst/lists" "$tmp/old-lists"
(INSTALL_DIR=$tmp/inst STATE_DIR=$tmp/state; eval "$(fn verify_lists)"; verify_lists) >"$log/verify" 2>&1
has "setup checks the lists and keeps them as the first snapshot" "$log/verify" "quality gate passed"
same "the update runs through" "$(update pihole)" 0
(cd "$tmp/inst" && node scripts/rollback.js --lkg "$tmp/state/lkg" --to "$(node scripts/rollback.js --lkg "$tmp/state/lkg" --list | tail -1)" --lists "$tmp/inst/lists" --no-db) >"$log/rb" 2>&1
same "rolling back to the setup's snapshot works" "$?" 0
same "  ... and the old lists are live again" "$(diff -r "$tmp/old-lists" "$tmp/inst/lists" >/dev/null && echo same || echo different)" same
same "  ... without touching code, database or index.html" "$(git -C "$tmp/inst" status --porcelain | grep -v '^?? \(.telegram\|update-pi5.sh\)' | grep -c .)" 0
rm -rf "$tmp/old-lists"

echo "data update with Prometheus metrics"
FRESH_METRICS=$tmp/m.prom fresh
same "the update runs through" "$(update pihole)" 0
has "  ... and writes the textfile for node_exporter" "$tmp/m.prom" 'dnsbl_update_result{result="ok"} 1'
has "  ... with the gate result" "$tmp/m.prom" "dnsbl_gate_pass 1"

echo "data update, no Pi-hole"
fresh
same "the update runs through" "$(update)" 0
has "  ... and says that gravity was not refreshed" "$log/curl.log" "No Pi-hole found"
lacks "  ... without calling docker exec" "$log/docker.log" "exec"

echo "data update, SKIP_PIHOLE=1 at setup"
fresh 1
same "the update runs through" "$(update pihole)" 0
lacks "  ... and leaves Pi-hole alone" "$log/docker.log" "exec"
lacks "  ... without a warning about it" "$log/curl.log" "No Pi-hole found"

echo "data update, fetch fails"
fresh
git -C "$tmp/inst" remote set-url origin "$tmp/gone"
rc=$(update pihole)
same "a failing fetch ends the update with an error" "$([ "$rc" != 0 ] && echo error || echo "rc 0")" error
has "  ... and Telegram is told" "$log/curl.log" "Blocklist update failed"
same "  ... the old lists stay" "$(git -C "$tmp/inst" status --porcelain lists | grep -c .)" 0
same "  ... and the state says error" "$(state_result)" error

echo "data update, published lists fail the quality gate"
fresh
echo "not_a_domain" >>"$tmp/up/lists/blocklist-all.pihole.txt"
"${G[@]}" -C "$tmp/up" commit -qam "broken lists"
same "the update is refused (exit 1)" "$(update pihole)" 1
same "  ... the old lists stay" "$(git -C "$tmp/inst" status --porcelain lists | grep -c .)" 0
has "  ... and Telegram is told" "$log/curl.log" "Blocklist update rejected"
same "  ... the state says rejected" "$(state_result)" rejected
lacks "  ... and gravity is not refreshed" "$log/docker.log" "exec"

echo "data update, data format newer than the software"
fresh
node -e 'const f=process.argv[1], m=JSON.parse(require("fs").readFileSync(f,"utf8")); m.schema_version=99; require("fs").writeFileSync(f, JSON.stringify(m))' "$tmp/up/lists/manifest.json"
"${G[@]}" -C "$tmp/up" commit -qam "schema 99"
same "the update stops (exit 3)" "$(update pihole)" 3
same "  ... the old lists stay" "$(git -C "$tmp/inst" status --porcelain lists | grep -c .)" 0
has "  ... and Telegram asks for a software update" "$log/curl.log" "update-software.sh --apply"

echo "data update, a symlink in the published lists"
fresh
ln -s /etc/hosts "$tmp/up/lists/stolen.txt"
"${G[@]}" -C "$tmp/up" add lists/stolen.txt && "${G[@]}" -C "$tmp/up" commit -qm "link"
same "the update is refused (exit 1)" "$(update pihole)" 1
same "  ... nothing of it reaches the lists" "$([ -e "$tmp/inst/lists/stolen.txt" ] && echo there || echo absent)" absent

echo "data update, another update holds the lock"
fresh
if [ -n "$REAL_FLOCK" ]; then
  # hold the lock in this shell and let go of it right after: a background
  # "flock … sleep" would keep it (through sleep) into the following tests
  exec 8>>"$tmp/lock"
  "$REAL_FLOCK" -n 8 || fail_ "could not take the lock for the test"
  rc=$(update pihole)
  exec 8>&-
else
  rc=$(FAKE_FLOCK_HELD=1 update pihole)
fi
same "the second update ends at once without error" "$rc" 0
has "  ... and says why" "$log/out" "another update is running"
same "  ... the lists are not touched" "$(git -C "$tmp/inst" status --porcelain lists | grep -c .)" 0

echo "data update, empty list before the update"
fresh
grep '^#' "$tmp/inst/lists/blocklist-all.pihole.txt" >"$tmp/header" && cp "$tmp/header" "$tmp/inst/lists/blocklist-all.pihole.txt"
rc=$(update)
# the live lists no longer match their manifest: the gate compares with them,
# but a broken live list must never block the way back to good ones
same "a list without domains is counted as 0, not '0 0', and replaced" "$rc" 0
lacks "  ... by a real run, not skipped for a held lock" "$log/out" "another update is running"

echo "software update"
fresh
echo "# new line" >>"$tmp/up/README.md"
"${G[@]}" -C "$tmp/up" commit -qam "docs: a software change"
(cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh") >"$log/out" 2>&1
lacks "the software check is not skipped for a held lock" "$log/out" "an update is running"
same "the weekly check does not move the code" "$(head_of "$tmp/inst")" "$OLD_HEAD"
has "  ... but reports the new commit on Telegram" "$log/curl.log" "software update available"
lacks "  ... counting no list commits as software" "$log/out" "auto-update blocklists"
(cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh" --apply) >"$log/out" 2>&1
same "--apply moves the code to upstream" "$(head_of "$tmp/inst")" "$(head_of "$tmp/up")"
same "  ... and the data update after it leaves a clean tree" "$(git -C "$tmp/inst" status --porcelain | grep -v '^?? .telegram' | grep -c .)" 0

echo "software update, merge not possible"
fresh
(update pihole) >/dev/null
live=$(cat "$tmp/inst/lists/manifest.json")
# a local commit on the Pi: origin/main can no longer be fast-forwarded to
echo "# local" >>"$tmp/inst/CONTRIBUTING.md" && "${G[@]}" -C "$tmp/inst" commit -qm "local change" -- CONTRIBUTING.md
OLD_HEAD=$(head_of "$tmp/inst")
echo "# new" >>"$tmp/up/README.md" && "${G[@]}" -C "$tmp/up" commit -qam "a software change"
(cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh" --apply) >"$log/out" 2>&1
same "--apply fails without a fast-forward" "$?" 1
same "  ... the code stays" "$(head_of "$tmp/inst")" "$OLD_HEAD"
same "  ... and the live (updated) lists stay live, not HEAD's old copy" "$(cat "$tmp/inst/lists/manifest.json")" "$live"
has "  ... and Telegram is told" "$log/curl.log" "software update failed"

echo "the generated files"
fresh
script=$tmp/inst/update-pi5.sh
has "the config holds the container name of the setup run" "$tmp/config" "PIHOLE_CONTAINER=pihole"
has "update-pi5.sh hands over to the data update" "$script" "scripts/update-data.sh"
lacks "  ... and pulls no code" "$script" "git pull"
if command -v shellcheck >/dev/null; then
  if shellcheck "$script" "$tmp/inst/scripts/update-data.sh" "$tmp/inst/scripts/update-software.sh" >"$log/sc" 2>&1; then ok_ "they pass shellcheck"; else fail_ "they pass shellcheck" "$(head -5 "$log/sc")"; fi
fi

echo "setup: repository update"
fresh
(INSTALL_DIR=$tmp/inst; eval "$(fn setup_repo)"; setup_repo) >"$log/out" 2>&1
same "running setup again over updated lists works" "$(head_of "$tmp/inst")" "$(head_of "$tmp/up")"

echo "setup: Node.js"
node_case() { # VERSION - runs install_node with "node --version" = VERSION
  rm -rf "$log" && mkdir -p "$log"
  (PATH="$tmp/fakenode:$bin:$PATH"; export FAKE_NODE_VERSION=$1; eval "$(fn install_node)"; install_node) >"$log/out" 2>&1
}
node_case v20.19.0
has "Node 20 (end of life) is replaced by Node 24" "$log/curl.log" "setup_24.x"
node_case v22.12.0
lacks "Node 22 (still supported) is kept" "$log/curl.log" "nodesource"

echo "setup: Pi-hole"
pihole_case() { # CONTAINERS
  rm -rf "$log" && mkdir -p "$log"
  (PATH="$bin:$PATH" INSTALL_DIR=$tmp/inst SKIP_PIHOLE=0 PIHOLE_CONTAINER=pihole
    export FAKE_CONTAINERS=$1
    eval "$(fn pihole_container_running)"; eval "$(fn configure_pihole)"; configure_pihole) >"$log/out" 2>&1
}
pihole_case pihole
has "a Pi-hole in Docker gets the list by URL" "$log/docker.log" "exec pihole pihole-FTL sqlite3 /etc/pihole/gravity.db"
has "  ... as the published list" "$log/docker.log" "$LIST_URL"
has "  ... without failing on an existing entry" "$log/docker.log" "INSERT OR IGNORE"
has "  ... and gravity is refreshed" "$log/docker.log" "exec pihole pihole -g"
pihole_case ""
has "no Pi-hole at all: a warning" "$log/out" "Pi-hole not found"

echo "setup: Telegram bot service"
rm -rf "$log" && mkdir -p "$log" && rm -f "$tmp/inst/.telegram"
(PATH="$bin:$PATH" INSTALL_DIR=$tmp/inst; eval "$(fn install_bot_service)"; install_bot_service) >"$log/out" 2>&1
has "without Telegram the bot is not installed" "$log/out" "bot service skipped"
lacks "  ... and systemd is not touched" "$log/systemctl.log" "enable"

printf '\n%d passed, %d failed\n' "$pass" "$nfail"
[ "$nfail" -eq 0 ]
