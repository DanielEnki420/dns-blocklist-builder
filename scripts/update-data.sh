#!/usr/bin/env bash
# scripts/update-data.sh - DATA update on the Pi: new blocklists, never new code.
#
# Run by cron (every 6 hours) and by dns-blocklist-update.service (the Telegram
# bot's /update). Configuration: /etc/default/dns-blocklist-builder, written by
# setup-pi5.sh (DNSBL_CONFIG=<file> for another one).
#
#  1. one update at a time: flock on $LOCK_FILE (a second one exits at once)
#  2. git fetch, then take ONLY data of origin/$BRANCH, lists/ (git archive): the
#     code in $INSTALL_DIR stays as it is; that is update-software.sh's job
#  3. data format newer than this code: stop, say so (Telegram), keep the lists
#  4. scripts/promote.js: quality gate on the new lists, compared with the live
#     ones and told how many releases lie between them and which domains were
#     taken out on purpose (docs/removed-domains.json); only if it passes they
#     replace lists/ (one rename) and become a last-known-good snapshot in
#     $STATE_DIR/lkg
#  5. Pi-hole gravity, state file, Prometheus metrics, Telegram
#
# NOTIFY_UNCHANGED=1: a Telegram message even when nothing changed (set for the
# updates the bot asks for: it promises an answer).
# Rollback: node $INSTALL_DIR/scripts/rollback.js --lkg $STATE_DIR/lkg --lists $INSTALL_DIR/lists --no-db
set -Eeuo pipefail
# cron starts with PATH=/usr/bin:/bin, but Pi-hole lives in /usr/local/bin (and
# node may): without this line a Pi-hole on the host was "not found" every time
PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

CONFIG=${DNSBL_CONFIG:-/etc/default/dns-blocklist-builder}
# shellcheck source=/dev/null
[ -f "$CONFIG" ] && . "$CONFIG"
INSTALL_DIR=${INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
STATE_DIR=${STATE_DIR:-/var/lib/dns-blocklist}
LOCK_FILE=${LOCK_FILE:-/run/dns-blocklist/update.lock}
LOG_FILE=${LOG_FILE:-/var/log/dns-blocklist-update.log}
BRANCH=${BRANCH:-main}
PIHOLE_CONTAINER=${PIHOLE_CONTAINER:-pihole}
SKIP_PIHOLE=${SKIP_PIHOLE:-0}
METRICS_FILE=${METRICS_FILE:-}
TELEGRAM_CFG="$INSTALL_DIR/.telegram"
PIHOLE_LIST="$INSTALL_DIR/lists/blocklist-all.pihole.txt"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

# ── Telegram ──────────────────────────────────────────────────────────────────
# .telegram is read, never sourced: it is shell-free key=value data
send_telegram() {
  local msg="$1" token chat
  [ -r "$TELEGRAM_CFG" ] || return 0
  token=$(sed -n 's/^BOT_TOKEN=//p' "$TELEGRAM_CFG" | head -n 1)
  chat=$(sed -n 's/^CHAT_ID=//p' "$TELEGRAM_CFG" | head -n 1)
  [ -n "$token" ] && [ -n "$chat" ] || return 0
  curl -fsS -m 20 -X POST "https://api.telegram.org/bot${token}/sendMessage" \
    --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" \
    --data-urlencode "parse_mode=HTML" -o /dev/null || true
}

# domains - the live list, sorted; count_domains - how many. The bare names: lists
# before schema 3 have "d", later ones "||d^", and a new format is no new domain
domains() { { grep '^[^#[:space:]]' "$PIHOLE_LIST" 2>/dev/null || true; } | sed -e 's/^||//' -e 's/\^$//' | LC_ALL=C sort; }
count_domains() { domains | wc -l | tr -d ' '; }

# releases_behind - how many published releases the live lists are behind
# origin/$BRANCH, for the limits of the gate. Every release changes
# lists/manifest.json, so its versions are counted, oldest first: a new version is
# one step; one that was there before (a revert, docs/ROLLBACK.md) is as many steps
# as it takes back, or this Pi would refuse the revert of a few bad releases.
# Unknown live lists (edited by hand): from the version this software came with.
releases_behind() {
  local f=lists/manifest.json versions blob n
  versions=$(git -C "$INSTALL_DIR" rev-list --reverse "origin/$BRANCH" -- "$f" | sed "s|\$|:$f|" | git -C "$INSTALL_DIR" cat-file --batch-check='%(objectname)')
  for blob in "$(git -C "$INSTALL_DIR" hash-object "$INSTALL_DIR/$f" 2>/dev/null || true)" "$(git -C "$INSTALL_DIR" rev-parse "HEAD:$f")"; do
    n=$(awk -v live="$blob" '{ total += ($1 in at) ? total - at[$1] : 1; at[$1] = total }
      END { if (live in at) print total - at[live] }' <<<"$versions")
    [ -z "$n" ] || { echo "$(( n > 0 ? n : 1 ))"; return; }
  done
  echo 1
}

# write_state RESULT DOMAINS - $STATE_DIR/state.json, read by the bot and metrics
write_state() {
  local now; now=$(date +%s)
  mkdir -p "$STATE_DIR"
  local ok_ts=0
  [ -f "$STATE_DIR/state.json" ] && ok_ts=$(sed -n 's/.*"last_success": *\([0-9]*\).*/\1/p' "$STATE_DIR/state.json" | head -n 1)
  [ "$1" = ok ] && ok_ts=$now
  printf '{"last_run": %s, "last_success": %s, "result": "%s", "domains": %s, "duration_s": %s}\n' \
    "$now" "${ok_ts:-0}" "$1" "$2" "$(( now - STARTED ))" >"$STATE_DIR/state.json.tmp"
  mv "$STATE_DIR/state.json.tmp" "$STATE_DIR/state.json"
  chmod 0644 "$STATE_DIR/state.json"
  if [ -n "$METRICS_FILE" ]; then
    node "$INSTALL_DIR/scripts/metrics.js" --state "$STATE_DIR" --lists "$INSTALL_DIR/lists" --out "$METRICS_FILE" \
      || log "metrics not written (the update itself is not affected)"
  fi
}

# pihole_container_running - is the Docker container $PIHOLE_CONTAINER up?
# Not "docker ps | grep -q": under pipefail, grep leaving early can fail the pipe.
pihole_container_running() {
  local names
  command -v docker &>/dev/null || return 1
  names=$(docker ps --format '{{.Names}}' 2>/dev/null) || return 1
  grep -qx "$PIHOLE_CONTAINER" <<<"$names"
}

STARTED=$(date +%s)
STAGING=""
OLD_DOMAINS=""
PROMOTED=0
cleanup() { [ -z "$STAGING" ] || rm -rf "$STAGING"; [ -z "$OLD_DOMAINS" ] || rm -f "$OLD_DOMAINS"; }
trap cleanup EXIT

# Any failing command ends this script (set -e). Say so instead of going quiet:
# a refused "git pull" once stopped every weekly update without a word.
on_error() {
  local rc=$? line=$1
  trap - ERR
  log "FAILED: exit $rc at line $line"
  write_state error "$(count_domains)" || true
  local which="The previous lists stay active."
  [ "$PROMOTED" = 1 ] && which="The new lists are already active (they passed the quality gate); only the step after it failed."
  send_telegram "🔴 <b>Blocklist update failed</b>
Exit ${rc} at line ${line} of update-data.sh, details in ${LOG_FILE}. ${which}
📅 $(date -u '+%Y-%m-%d %H:%M') UTC"
  exit "$rc"
}
trap 'on_error $LINENO' ERR

# ── one at a time ─────────────────────────────────────────────────────────────
mkdir -p "$(dirname "$LOCK_FILE")" "$STATE_DIR"
exec 9>>"$LOCK_FILE"
if ! flock -n 9; then
  log "another update is running (lock $LOCK_FILE), nothing to do"
  [ "${NOTIFY_UNCHANGED:-0}" != 1 ] || send_telegram "⏳ Another blocklist update is running right now, nothing more to do"
  exit 0
fi

BEFORE=$(count_domains)
OLD_DOMAINS=$(mktemp)
domains >"$OLD_DOMAINS"
log "Starting data update (current: $BEFORE domains)"

# ── fetch the published lists, not the code ──────────────────────────────────
git -C "$INSTALL_DIR" fetch --quiet origin "$BRANCH"
STAGING=$(mktemp -d)
git -C "$INSTALL_DIR" archive "origin/$BRANCH" lists | tar -x -C "$STAGING"
# only plain files and directories: a symlink would make this root process read
# whatever it points to into lists/
if [ -n "$(find "$STAGING" ! -type f ! -type d -print -quit)" ]; then
  log "the published lists contain a link or special file: refused"
  write_state rejected "$(count_domains)"
  send_telegram "🔴 <b>Blocklist update rejected</b>
The published lists contain a link or special file. The previous lists stay active."
  exit 1
fi

remote_schema=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).schema_version)' "$STAGING/lists/manifest.json")
local_schema=$(node -e 'console.log(require(process.argv[1]).LISTS_SCHEMA)' "$INSTALL_DIR/lib/formats.js")
if ! [[ $remote_schema =~ ^[0-9]+$ ]] || [ "$remote_schema" -gt "$local_schema" ]; then
  log "data format $remote_schema, this software reads up to $local_schema: run update-software.sh"
  write_state schema "$BEFORE"
  send_telegram "⚠️ <b>Blocklist data not updated</b>
The published lists use data format ${remote_schema}, this install reads up to ${local_schema}. The previous lists stay active.
Update the software: sudo $INSTALL_DIR/scripts/update-software.sh --apply"
  exit 3
fi

# ── quality gate, then swap ───────────────────────────────────────────────────
BEHIND=$(releases_behind)
# data like the lists, read and never run. Missing or damaged: the limits count
# every domain that is gone
git -C "$INSTALL_DIR" show "origin/$BRANCH:docs/removed-domains.json" >"$STAGING/removed-domains.json" 2>/dev/null || true
if ! node "$INSTALL_DIR/scripts/promote.js" --from "$STAGING/lists" --to "$INSTALL_DIR/lists" --releases "$BEHIND" \
     --reviewed "$STAGING/removed-domains.json" \
     --lkg "$STATE_DIR/lkg" --keep 10 --no-db --no-zone --run-report "$STATE_DIR/last-gate.json"; then
  log "the new lists failed the quality gate: the previous lists stay"
  write_state rejected "$BEFORE"
  send_telegram "🔴 <b>Blocklist update rejected</b>
The published lists failed the quality gate (details: $STATE_DIR/last-gate.json). The previous lists stay active.
📅 $(date -u '+%Y-%m-%d %H:%M') UTC"
  exit 1
fi

PROMOTED=1
AFTER=$(count_domains)
# the domains themselves, not the count: 25 new and 25 gone are 50 changes, not none
ADDED=$(domains | LC_ALL=C comm -13 "$OLD_DOMAINS" - | wc -l | tr -d ' ')
REMOVED=$(domains | LC_ALL=C comm -23 "$OLD_DOMAINS" - | wc -l | tr -d ' ')
PIHOLE_LINE=""

if [ "$SKIP_PIHOLE" = 1 ]; then
  :
elif command -v pihole &>/dev/null && [ -f /etc/pihole/gravity.db ]; then
  pihole -g
  PIHOLE_LINE=$'\n✅ Pi-hole gravity refreshed'
  log "Pi-hole gravity updated"
elif pihole_container_running; then
  docker exec "$PIHOLE_CONTAINER" pihole -g
  PIHOLE_LINE=$'\n✅ Pi-hole gravity refreshed'
  log "Pi-hole gravity updated (container $PIHOLE_CONTAINER)"
else
  PIHOLE_LINE=$'\n⚠️ No Pi-hole found, gravity not refreshed'
  log "No Pi-hole found (host or container $PIHOLE_CONTAINER), gravity not refreshed"
fi

write_state ok "$AFTER"
log "Done — $AFTER domains total (+$ADDED -$REMOVED)"

# ── Notification ──────────────────────────────────────────────────────────────
TITLE="Blocklist updated"
if [ "$ADDED" -gt 0 ] && [ "$REMOVED" -gt 0 ]; then
  DELTA_STR="➕ ${ADDED} domains added, ➖ ${REMOVED} removed"
elif [ "$ADDED" -gt 0 ]; then
  DELTA_STR="➕ ${ADDED} domains added"
elif [ "$REMOVED" -gt 0 ]; then
  DELTA_STR="➖ ${REMOVED} domains removed"
else
  TITLE="Blocklist checked"
  DELTA_STR="↔️  No domain changes"
fi

# no message every 6 hours when nothing changed
if [ "$((ADDED + REMOVED))" -ne 0 ] || [ "${NOTIFY_UNCHANGED:-0}" = 1 ]; then
  send_telegram "🛡 <b>${TITLE}</b>
${DELTA_STR}
📊 Total: ${AFTER} domains
📅 $(date -u '+%Y-%m-%d %H:%M') UTC${PIHOLE_LINE}"
fi
