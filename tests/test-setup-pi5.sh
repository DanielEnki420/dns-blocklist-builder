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
# The settings block, from CONFIG_FILE= to its end marker. Both must be there: read
# to the end of the file, eval would run the whole setup, as root if this is root.
settings=$(awk '/^CONFIG_FILE=/ { on = 1 } on { print } on && /^# ── end of the settings/ { end = 1; exit } END { exit !end }' "$setup") ||
  { echo "setup-pi5.sh: no settings block (CONFIG_FILE= ... '# ── end of the settings')"; exit 2; }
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

# write_config - the settings block and write_update_script of setup-pi5.sh with
# $tmp/config, as a run of the setup with the caller's env vars would do it
write_config() {
  local DNSBL_CONFIG=$tmp/config
  eval "$settings"
  LOCK_FILE=$tmp/lock LOG_FILE=$log/update.log
  eval "$(fn write_update_script)"
  write_update_script
}

# fresh [SKIP_PIHOLE] - an installed Pi, then a new list release upstream:
#   upstream: the repository above; install: cloned from it, configured by
#   setup-pi5.sh's write_update_script; upstream again: CI published new lists
fresh() {
  rm -rf "$tmp/up" "$tmp/inst" "$log" "$tmp/state" "$tmp/config"
  mkdir -p "$log"
  git clone -q "$tmp/src" "$tmp/up"
  git clone -q "$tmp/up" "$tmp/inst"
  (export INSTALL_DIR=$tmp/inst PIHOLE_CONTAINER=pihole SKIP_PIHOLE=${1:-0} STATE_DIR=$tmp/state METRICS_FILE=${FRESH_METRICS:-}
    write_config) >/dev/null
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
lacks "  ... without a Telegram message every 6 hours" "$log/curl.log" "sendMessage"
same "an update the bot asked for runs through" "$(NOTIFY_UNCHANGED=1 update pihole)" 0
has "  ... and answers although nothing changed" "$log/curl.log" "No domain changes"

echo "data update, as many domains new as gone"
fresh
update pihole >/dev/null
rm -f "$log/curl.log"
node -e '
  process.chdir(process.argv[1]); const db = require(process.argv[1] + "/lib/db.js"); const d = db.load(db.DB_PATH);
  const r = d.domains.find(x => x.origin === "hand"); r.domain = "swapped-in.example.net"; db.save(d);' "$tmp/up"
(cd "$tmp/up" && node scripts/publish.js --no-zone >/dev/null && "${G[@]}" commit -qam "auto-update blocklists")
same "the update runs through" "$(update pihole)" 0
has "  ... and is reported although the count is the same" "$log/curl.log" "1 domains added, ➖ 1 removed"

echo "data update, live lists still in format 2 (plain names for Pi-hole)"
# the new form of a line, "||d^", is no new domain: neither for the gate nor for the message
fresh
node -e '
  const fs = require("fs"), path = require("path"), lists = process.argv[1] + "/lists/", m = JSON.parse(fs.readFileSync(lists + "manifest.json", "utf8"));
  for (const f of Object.keys(m.files).filter(f => f.endsWith(".pihole.txt"))) {
    const t = fs.readFileSync(lists + f, "utf8").replace(/^\|\|(.*)\^$/gm, "$1"); fs.writeFileSync(lists + f, t);
    m.files[f].sha256 = require("crypto").createHash("sha256").update(t).digest("hex");
  }
  m.schema_version = 2; fs.writeFileSync(lists + "manifest.json", JSON.stringify(m));' "$tmp/inst"
same "the install starts with plain names" "$(grep -c '^||' "$tmp/inst/lists/blocklist-all.pihole.txt")" 0
same "the update runs through" "$(update pihole)" 0
same "  ... and the lists are upstream's" "$(lists_like "$tmp/inst" "$tmp/up")" same
has "  ... and only the one domain that is gone is reported" "$log/curl.log" "➖ 1 domains removed"

echo "data update, several releases missed"
# +20 phishing domains in each of four releases, at most 25 per release: together
# more than the gate allows for one. It refused this, and with it every later update.
missed() { # RELEASES - publishes that many upstream
  local i
  for ((i = 1; i <= $1; i++)); do
    node -e '
      const [, up, tag] = process.argv; const db = require(up + "/lib/db.js"); const d = db.load(db.DB_PATH);
      const like = d.domains.find(x => x.category === "phishing" && x.origin === "auto");
      for (let k = 0; k < 20; k++) d.domains.push({ ...like, domain: `missed-${tag}-${k}.example.net` });
      db.save(d);' "$tmp/up" "$i"
    (cd "$tmp/up" && node scripts/publish.js --no-zone >/dev/null && "${G[@]}" commit -qam "auto-update blocklists") || fail_ "release $i (test setup)"
  done
}
fresh
update pihole >/dev/null
missed 4
same "the update catches up on four releases" "$(update pihole)" 0
same "  ... and the lists are upstream's" "$(lists_like "$tmp/inst" "$tmp/up")" same
has "  ... the gate knew how many there were" "$log/out" "(4 releases)"
(cd "$tmp/inst" && node scripts/rollback.js --lkg "$tmp/state/lkg" --lists "$tmp/inst/lists" --no-db) >"$log/rb" 2>&1
same "after a rollback the next update brings them back" "$(update pihole)" 0
has "  ... counted from the lists that are live" "$log/out" "(4 releases)"
node -e '
  const [, up] = process.argv; const db = require(up + "/lib/db.js"); const d = db.load(db.DB_PATH);
  const like = d.domains.find(x => x.category === "phishing" && x.origin === "auto");
  for (let k = 0; k < 60; k++) d.domains.push({ ...like, domain: `flood-${k}.example.net` });
  db.save(d);' "$tmp/up"
(cd "$tmp/up" && node scripts/publish.js --no-zone --allow-delta test >/dev/null && "${G[@]}" commit -qam "auto-update blocklists")
same "one release with 60 new phishing domains is still refused" "$(update pihole)" 1

echo "data update, many domains taken out on purpose"
# On 23 December 2026 a hand-curated category went from 48 to 16 domains in four
# releases, each within the limits. A Pi that had missed them refused the sum, and
# every later update with it. What stands in docs/removed-domains.json is no collapse.
# The category and the two amounts come from the data (the largest hand-curated category,
# half of it, then half of the rest), so that the next review does not break the test.
# Counted upstream after fresh: it takes one hand domain out, maybe one of this category.
fresh
read -r big first second < <(node -e '
  const db = require(process.argv[1] + "/lib/db.js"); const n = {};
  for (const x of db.load(db.DB_PATH).domains) if (x.origin === "hand") n[x.category] = (n[x.category] || 0) + 1;
  const auto = ["phishing", "malware", "tracking"];
  const [c, k] = Object.entries(n).filter(([c]) => !auto.includes(c)).sort((a, b) => b[1] - a[1])[0];
  const a = Math.floor(k / 2); console.log(c, a, Math.floor((k - a) / 2));' "$tmp/up")
take_out() { # ARCHIVE(0|1) COUNT - one release with COUNT fewer domains in $big
  node -e '
    const [, up, archive, count, big] = process.argv; const fs = require("fs"); const db = require(up + "/lib/db.js"); const d = db.load(db.DB_PATH);
    const out = d.domains.filter(x => x.category === big).slice(0, Number(count));
    d.domains = d.domains.filter(x => !out.includes(x)); db.save(d);
    const f = up + "/docs/removed-domains.json", a = JSON.parse(fs.readFileSync(f, "utf8"));
    if (archive === "1") a.removed.push(...out.map(record => ({ removed: "2026-12-23", why: "test", record })));
    fs.writeFileSync(f, JSON.stringify(a));' "$tmp/up" "$1" "$2" "$big"
  (cd "$tmp/up" && node scripts/publish.js --no-zone >/dev/null && "${G[@]}" commit -qam "review") || fail_ "take_out $2 (test setup)"
}
update pihole >/dev/null
take_out 1 "$first"
take_out 1 "$second"
same "two documented releases, together more than half, arrive" "$(update pihole)" 0
same "  ... and the lists are upstream's" "$(lists_like "$tmp/inst" "$tmp/up")" same
has "  ... the gate says what it did not count" "$log/out" "not counting documented changes: $((first + second)) removed"
fresh
update pihole >/dev/null
take_out 0 "$first"
take_out 0 "$second"
same "the same without an entry in the archive is refused" "$(update pihole)" 1
has "  ... for that category" "$log/out" "category $big"

echo "data update, releases taken back on main"
fresh
update pihole >/dev/null
missed 3
same "the bad releases arrive" "$(update pihole)" 0
"${G[@]}" -C "$tmp/up" revert --no-commit HEAD HEAD~1 HEAD~2 >/dev/null 2>&1 && "${G[@]}" -C "$tmp/up" commit -qm "revert: bad releases"
same "their revert (one commit, -60 domains) arrives too" "$(update pihole)" 0
same "  ... and the lists are upstream's" "$(lists_like "$tmp/inst" "$tmp/up")" same
has "  ... counted as the three releases it takes back" "$log/out" "(3 releases)"
"${G[@]}" -C "$tmp/up" revert --no-commit HEAD >/dev/null 2>&1 && "${G[@]}" -C "$tmp/up" commit -qm "revert the revert"
same "a revert of the revert (+60 domains) as well" "$(update pihole)" 0
"${G[@]}" -C "$tmp/up" revert --no-commit HEAD >/dev/null 2>&1 && "${G[@]}" -C "$tmp/up" commit -qm "revert: bad releases again"
missed 1
same "a missed revert and a release after it" "$(update pihole)" 0
has "  ... counted together" "$log/out" "(4 releases)"

echo "data update, started by cron"
# cron's PATH is /usr/bin:/bin; the fake docker logs the one it is started with
fresh
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$PATH" >"$FAKE_LOG/path"\nexec "%s/docker" "$@"\n' "$bin" >"$tmp/pathbin-docker"
mkdir -p "$tmp/pathbin" && mv "$tmp/pathbin-docker" "$tmp/pathbin/docker" && chmod +x "$tmp/pathbin/docker"
(cd "$tmp" && env -i HOME="$HOME" FAKE_LOG="$log" FAKE_CONTAINERS=pihole DNSBL_CONFIG="$tmp/config" \
  PATH="$tmp/pathbin:$bin:$(dirname "$(command -v node)"):/usr/bin:/bin" bash "$tmp/inst/update-pi5.sh") >"$log/out" 2>&1
same "the update runs through" "$?" 0
has "  ... and looks for pihole in /usr/local/bin too" "$log/path" ":/usr/bin:/bin:/usr/local/sbin:/usr/local/bin:"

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
(cd "$tmp/inst" && node scripts/rollback.js --lkg "$tmp/state/lkg" --lists "$tmp/inst/lists" --no-db) >"$log/rb" 2>&1
has "without --to there is nothing older than the setup's snapshot" "$log/rb" "nothing to go back to"
update pihole >/dev/null
# the command setup-pi5.sh prints at the end
(INSTALL_DIR=$tmp/inst STATE_DIR=$tmp/state SKIP_CRON=1; header() { :; }; eval "$(fn print_summary)"; print_summary) >"$log/summary" 2>&1
cmd=$(sed -n 's/.*Roll back lists: *sudo //p' "$log/summary")
(cd "$tmp" && bash -c "$cmd") >"$log/rb" 2>&1
same "the printed rollback command goes back one version" "$(diff -r "$tmp/old-lists" "$tmp/inst/lists" >/dev/null && echo same || echo different)" same
saved=$(sed -n 's/.*saved as //p' "$log/rb")
(cd "$tmp" && bash -c "$cmd --to $saved") >"$log/rb" 2>&1
same "  ... and can be undone" "$(lists_like "$tmp/inst" "$tmp/up")" same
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

echo "software update, many commits behind"
# more than the ten the check names: "git log | head" failed the pipe in every
# second run, and the script ended without a word
fresh
for i in $(seq 40); do echo "# line $i" >>"$tmp/up/README.md" && "${G[@]}" -C "$tmp/up" commit -qam "docs: software change $i"; done
echo "# new" >>"$tmp/up/setup-pi5.sh" && "${G[@]}" -C "$tmp/up" commit -qam "setup: a change"
rcs=""
for i in 1 2 3 4 5 6; do
  (cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh") >"$log/out" 2>&1
  rcs="$rcs$?"
done
same "the check runs through every time" "$rcs" 000000
same "  ... and names ten of the commits" "$(grep -c 'software change\|setup: a change' "$log/out")" 10
(cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh" --apply) >"$log/out" 2>&1
same "--apply moves the code to upstream" "$(head_of "$tmp/inst")" "$(head_of "$tmp/up")"
has "  ... and says that setup-pi5.sh changed" "$log/out" "run setup-pi5.sh again"

echo "software update, the published lists have a new category"
# the data update brought its files; HEAD does not know them, so git calls them
# untracked and refuses to merge the commit that adds them
new_category() {
  node -e '
    const [, up] = process.argv; const db = require(up + "/lib/db.js"); const d = db.load(db.DB_PATH);
    d.categories.push({ ...d.categories[0], id: "newcat" });
    const like = d.domains.find(x => x.origin === "hand");
    d.domains.push({ ...like, domain: "newcat.example.net", category: "newcat" }); db.save(d);' "$tmp/up"
  (cd "$tmp/up" && node scripts/publish.js --no-zone >/dev/null && "${G[@]}" add -A && "${G[@]}" commit -qm "a new category") || fail_ "new category (test setup)"
}
fresh
new_category
same "the data update brings the new files" "$(update pihole)$([ -f "$tmp/inst/lists/by-category/newcat.pihole.txt" ] && echo " there")" "0 there"
echo "# new line" >>"$tmp/up/README.md" && "${G[@]}" -C "$tmp/up" commit -qam "docs: a software change"
(cd "$tmp" && PATH="$bin:$PATH" DNSBL_CONFIG=$tmp/config bash "$tmp/inst/scripts/update-software.sh" --apply) >"$log/out" 2>&1
same "--apply works over them" "$?" 0
same "  ... the code is upstream's" "$(head_of "$tmp/inst")" "$(head_of "$tmp/up")"
same "  ... and so are the lists" "$(lists_like "$tmp/inst" "$tmp/up")" same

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

fresh
new_category
update pihole >/dev/null
(INSTALL_DIR=$tmp/inst; eval "$(fn setup_repo)"; setup_repo) >"$log/out" 2>&1
same "  ... also when they contain a new category" "$(head_of "$tmp/inst")" "$(head_of "$tmp/up")"
git -C "$tmp/inst" reset -q --hard HEAD~1 && update pihole >/dev/null
git -C "$tmp/inst" remote set-url origin "$tmp/gone"
(INSTALL_DIR=$tmp/inst; eval "$(fn setup_repo)"; setup_repo) >"$log/out" 2>&1
has "a failed pull ends the setup" "$log/out" "die: git pull failed"
same "  ... and the live lists stay live" "$(lists_like "$tmp/inst" "$tmp/up")" same

echo "setup: run again"
fresh
rm -f "$tmp/config"
(export INSTALL_DIR=$tmp/inst METRICS_FILE=/m/x.prom PIHOLE_CONTAINER=my-pihole CRON_SCHEDULE="7 */4 * * *"; write_config) >/dev/null
printf 'DNS_TEST_PROFILE=security-core\n# my note\nDNS_TEST_REFERENCE=9.9.9.9\n' >>"$tmp/config"
cp "$tmp/config" "$tmp/config.first"
(write_config) >/dev/null
same "the settings of the first run and the owner's own lines stay" "$(cat "$tmp/config")" "$(cat "$tmp/config.first")"
has "  ... the metrics file among them" "$tmp/config" "METRICS_FILE=/m/x.prom"
has "  ... and the profile of the DNS test" "$tmp/config" "DNS_TEST_PROFILE=security-core"
(export METRICS_FILE='' PIHOLE_CONTAINER=other; write_config) >/dev/null
has "a variable given now wins" "$tmp/config" "PIHOLE_CONTAINER=other"
lacks "  ... an empty one switches the setting off" "$tmp/config" "/m/x.prom"
has "  ... and the rest stays" "$tmp/config" "INSTALL_DIR=$tmp/inst"
(CRON_SCHEDULE='' ; unset CRON_SCHEDULE; DNSBL_CONFIG=$tmp/config; eval "$settings"; echo "$CRON_SCHEDULE") >"$log/out"
has "the schedule survives with its asterisks" "$log/out" "7 */4 * * *"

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
