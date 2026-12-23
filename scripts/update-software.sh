#!/usr/bin/env bash
# scripts/update-software.sh - SOFTWARE update on the Pi, separate from the data.
#
#   update-software.sh           check only: is new code there? (cron, weekly; Telegram)
#   update-software.sh --apply   fast-forward the code to origin/$BRANCH, then a data update
#
# New code runs as root here (the data update), so it is never pulled in
# automatically: the weekly check only reports, a human runs --apply.
# Same lock as the data update: never both at once.
# After --apply, run setup-pi5.sh again when the commits touch setup-pi5.sh or ops/
# (it rewrites the systemd units); the script says so.
set -Eeuo pipefail
# cron starts with PATH=/usr/bin:/bin, but Pi-hole lives in /usr/local/bin (and
# node may): without this line a Pi-hole on the host was "not found" every time
PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

CONFIG=${DNSBL_CONFIG:-/etc/default/dns-blocklist-builder}
# shellcheck source=/dev/null
[ -f "$CONFIG" ] && . "$CONFIG"
INSTALL_DIR=${INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
LOCK_FILE=${LOCK_FILE:-/run/dns-blocklist/update.lock}
BRANCH=${BRANCH:-main}
TELEGRAM_CFG="$INSTALL_DIR/.telegram"

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
send_telegram() {
  local token chat
  [ -r "$TELEGRAM_CFG" ] || return 0
  token=$(sed -n 's/^BOT_TOKEN=//p' "$TELEGRAM_CFG" | head -n 1)
  chat=$(sed -n 's/^CHAT_ID=//p' "$TELEGRAM_CFG" | head -n 1)
  [ -n "$token" ] && [ -n "$chat" ] || return 0
  curl -fsS -m 20 -X POST "https://api.telegram.org/bot${token}/sendMessage" \
    --data-urlencode "chat_id=${chat}" --data-urlencode "text=$1" \
    --data-urlencode "parse_mode=HTML" -o /dev/null || true
}

APPLY=0
[ "${1:-}" = --apply ] && APPLY=1

mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>>"$LOCK_FILE"
if ! flock -n 9; then log "an update is running (lock $LOCK_FILE), try again later"; exit 0; fi

git -C "$INSTALL_DIR" fetch --quiet origin "$BRANCH"
pending=$(git -C "$INSTALL_DIR" rev-list --count "HEAD..origin/$BRANCH" -- . ':(exclude)lists' ':(exclude)data/domains.json' ':(exclude)index.html')
if [ "$pending" -eq 0 ]; then log "software is up to date"; exit 0; fi

# -n 10, not "| head -n 10": under pipefail head leaving early fails the pipe, and
# with more than ten commits the script ended here in half of all runs, saying nothing
changes=$(git -C "$INSTALL_DIR" log -n 10 --oneline "HEAD..origin/$BRANCH" -- . ':(exclude)lists' ':(exclude)data/domains.json' ':(exclude)index.html')
if [ "$APPLY" = 0 ]; then
  log "$pending software commit(s) available:"
  printf '%s\n' "$changes"
  send_telegram "ℹ️ <b>Blocklist software update available</b> (${pending} commits)
Review, then: sudo $INSTALL_DIR/scripts/update-software.sh --apply"
  exit 0
fi

old=$(git -C "$INSTALL_DIR" rev-parse HEAD)
# lists/ is replaced by every data update and differs from HEAD. git needs a
# clean tree for the merge, but the live lists must stay live (HEAD's copy can be
# weeks old) and the data update after it must gate against them: keep them aside.
# "clean" takes away list files HEAD does not know yet (a new category); the merge
# brings them and refuses to overwrite untracked ones. All of lists/ is in $KEEP.
KEEP=$(mktemp -d)
cp -a "$INSTALL_DIR/lists" "$KEEP/lists"
restore_lists() { rm -rf "$INSTALL_DIR/lists.keep" && cp -a "$KEEP/lists" "$INSTALL_DIR/lists.keep" &&
  rm -rf "$INSTALL_DIR/lists" && mv "$INSTALL_DIR/lists.keep" "$INSTALL_DIR/lists"; }
if ! { git -C "$INSTALL_DIR" checkout --quiet -- lists/ index.html data/domains.json 2>/dev/null || true; } ||
   ! git -C "$INSTALL_DIR" clean -fdq -- lists/ ||
   ! git -C "$INSTALL_DIR" merge --ff-only --quiet "origin/$BRANCH"; then
  restore_lists
  rm -rf "$KEEP"
  log "software update failed (merge); the code and the live lists are as before"
  send_telegram "🔴 <b>Blocklist software update failed</b>
git merge --ff-only did not work; code and lists are unchanged."
  exit 1
fi
restore_lists
rm -rf "$KEEP"
log "software updated: $old -> $(git -C "$INSTALL_DIR" rev-parse HEAD)"
if ! git -C "$INSTALL_DIR" diff --quiet "$old" HEAD -- setup-pi5.sh ops bot-listener.js; then
  log "setup-pi5.sh, ops/ or the bot changed: run setup-pi5.sh again to refresh the systemd units"
fi
flock -u 9
exec 9>&-
"$INSTALL_DIR/scripts/update-data.sh"
