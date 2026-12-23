#!/usr/bin/env bash
# setup-pi5.sh — Install dns-blocklist-builder on Raspberry Pi 5 (or any Debian-based system)
#
# One-liner:
#   curl -fsSL https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/setup-pi5.sh | sudo bash
#
# Run it again at any time: what an earlier run or you wrote to
# /etc/default/dns-blocklist-builder is kept, an env var given now wins.
#
# Env-var overrides:
#   INSTALL_DIR=/opt/dns-blocklist-builder   Clone location (default shown)
#   CRON_SCHEDULE="20 */6 * * *"            Data update schedule (default: every 6 hours)
#   SOFTWARE_CHECK="0 4 * * 1"              Weekly check for new software (reports only)
#   STATE_DIR=/var/lib/dns-blocklist         State, last-known-good snapshots
#   METRICS_FILE=<path>.prom                 Prometheus textfile (node_exporter textfile collector)
#   DNS_TEST_SERVER=127.0.0.1                Resolver for the hourly DNS functional test
#   SKIP_PIHOLE=1                            Skip Pi-hole gravity integration
#   SKIP_CRON=1                              Skip cron job installation
#   PIHOLE_CONTAINER=pihole                  Name of a Pi-hole Docker container (default shown)
#   TELEGRAM_BOT_TOKEN=<token>               Telegram bot token for update notifications
#   TELEGRAM_CHAT_ID=<id>                    Telegram chat/user ID

set -euo pipefail

REPO_URL="https://github.com/DanielEnki420/dns-blocklist-builder.git"
CONFIG_FILE="${DNSBL_CONFIG:-/etc/default/dns-blocklist-builder}"

# ── Settings: env var, else the config of an earlier run, else the default ────
# setting KEY DEFAULT - sets KEY. An env var set to nothing (METRICS_FILE=) counts:
# that is how a setting is switched off again.
setting() {
  [ -z "${!1+x}" ] || return 0
  local v=""
  if [ -r "$CONFIG_FILE" ]; then
    # shellcheck source=/dev/null
    v=$(set +eu; . "$CONFIG_FILE" >/dev/null; printf '%s' "${!1}")
  fi
  printf -v "$1" '%s' "${v:-$2}"
}
setting INSTALL_DIR      /opt/dns-blocklist-builder
setting CRON_SCHEDULE    "20 */6 * * *"
setting SOFTWARE_CHECK   "0 4 * * 1"
setting STATE_DIR        /var/lib/dns-blocklist
setting METRICS_FILE     ""
setting DNS_TEST_SERVER  127.0.0.1
setting SKIP_PIHOLE      0
setting SKIP_CRON        0
setting PIHOLE_CONTAINER pihole
setting BRANCH           main
# ── end of the settings ───────────────────────────────────────────────────────
LOCK_FILE="/run/dns-blocklist/update.lock"  # root-owned: /run/lock is writable by every user
BOT_USER=dnsbl-bot
# A Pi-hole in Docker cannot read $INSTALL_DIR, so it gets the published list by URL
LIST_URL="https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/lists/blocklist-all.pihole.txt"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-}"
LOG_FILE="/var/log/dns-blocklist-update.log"

# ── Terminal colours (suppressed when not a TTY) ──────────────────────────────
if [ -t 1 ]; then
  RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
  CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
else
  RED=''; GREEN=''; YELLOW=''; CYAN=''; BOLD=''; NC=''
fi

info()    { printf "${CYAN}➤${NC}  %s\n" "$*"; }
ok()      { printf "${GREEN}✓${NC}  %s\n" "$*"; }
warn()    { printf "${YELLOW}⚠${NC}  %s\n" "$*"; }
die()     { printf "${RED}✗  %s${NC}\n" "$*" >&2; exit 1; }
header()  { printf "\n${BOLD}%s${NC}\n$(printf '─%.0s' $(seq 1 60))\n" "$*"; }

# ── Preflight ─────────────────────────────────────────────────────────────────
[ "$(id -u)" -eq 0 ] || die "Run as root: sudo bash $0"
[[ $PIHOLE_CONTAINER =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "PIHOLE_CONTAINER is not a container name: $PIHOLE_CONTAINER"
[[ $SKIP_PIHOLE =~ ^[01]$ ]] || die "SKIP_PIHOLE must be 0 or 1, not: $SKIP_PIHOLE"

if ! grep -qiE 'debian|ubuntu|raspbian' /etc/os-release 2>/dev/null; then
  warn "This script targets Debian/Ubuntu/Raspberry Pi OS. Proceeding anyway…"
fi

# ── Dependency installation ───────────────────────────────────────────────────
install_git() {
  if command -v git &>/dev/null; then
    ok "git $(git --version | awk '{print $3}')"
    return
  fi
  info "Installing git…"
  apt-get install -y -qq git
  ok "git installed"
}

# Node 20 reached end of life on 30 April 2026. An installed Node 22 (supported
# until April 2027) or newer is kept; anything older is replaced by Node 24 LTS.
install_node() {
  local min_version=22 install_version=24
  if command -v node &>/dev/null; then
    local ver
    ver=$(node --version | sed 's/v//' | cut -d. -f1)
    if [ "$ver" -ge "$min_version" ]; then
      ok "Node.js $(node --version)"
      return
    fi
    warn "Node.js $(node --version) < v${min_version} — upgrading to v${install_version} via NodeSource…"
  else
    info "Installing Node.js ${install_version} LTS via NodeSource…"
  fi
  curl -fsSL "https://deb.nodesource.com/setup_${install_version}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs
  ok "Node.js $(node --version) installed"
}

install_sqlite3() {
  if command -v sqlite3 &>/dev/null; then
    ok "sqlite3 $(sqlite3 --version | awk '{print $1}')"
    return
  fi
  info "Installing sqlite3 (for Pi-hole gravity.db)…"
  apt-get install -y -qq sqlite3
  ok "sqlite3 installed"
}

install_flock() {
  command -v flock &>/dev/null && { ok "flock"; return; }
  info "Installing util-linux (flock)…"
  apt-get install -y -qq util-linux
  ok "flock installed"
}

# ── Repository ────────────────────────────────────────────────────────────────
setup_repo() {
  if [ -d "$INSTALL_DIR/.git" ]; then
    info "Updating repo at $INSTALL_DIR…"
    # The data update replaces lists/, so it differs from HEAD, with files HEAD
    # does not know when a category is new. git pulls only over a clean tree: keep
    # the live lists aside, and put them back if the pull fails.
    local keep; keep=$(mktemp -d)
    [ ! -d "$INSTALL_DIR/lists" ] || cp -a "$INSTALL_DIR/lists" "$keep/lists"
    git -C "$INSTALL_DIR" checkout --quiet -- lists/ index.html data/domains.json 2>/dev/null || true
    git -C "$INSTALL_DIR" clean -fdq -- lists/
    if ! git -C "$INSTALL_DIR" pull --ff-only --quiet; then
      [ ! -d "$keep/lists" ] || { rm -rf "$INSTALL_DIR/lists" && cp -a "$keep/lists" "$INSTALL_DIR/lists"; }
      rm -rf "$keep"
      die "git pull failed in $INSTALL_DIR; the lists are as before"
    fi
    rm -rf "$keep"
    ok "Repo updated"
  else
    info "Cloning to $INSTALL_DIR…"
    git clone --quiet "$REPO_URL" "$INSTALL_DIR"
    ok "Repo cloned"
  fi
}

# ── Blocklists ────────────────────────────────────────────────────────────────
# The lists come built and checked from the repository; here they are checked
# again (quality gate, without the database) and become the first
# last-known-good snapshot.
verify_lists() {
  info "Checking the blocklists (quality gate)…"
  mkdir -p "$STATE_DIR"
  node "$INSTALL_DIR/scripts/quality-gate.js" --lists "$INSTALL_DIR/lists" --no-db --no-zone >/dev/null \
    || die "the lists in $INSTALL_DIR/lists fail the quality gate: node $INSTALL_DIR/scripts/quality-gate.js --no-db"
  node -e 'require(process.argv[1]).snapshot(process.argv[2], process.argv[3], { keep: 10, note: "setup" })' \
    "$INSTALL_DIR/lib/lkg.js" "$INSTALL_DIR/lists" "$STATE_DIR/lkg" >/dev/null
  local count
  count=$(grep -c '^[^#[:space:]]' "$INSTALL_DIR/lists/blocklist-all.pihole.txt" 2>/dev/null || echo "?")
  ok "$count domains, quality gate passed, snapshot in $STATE_DIR/lkg"
}

# ── Pi-hole integration ───────────────────────────────────────────────────────
# pihole_container_running - is the Docker container $PIHOLE_CONTAINER up?
# Not "docker ps | grep -q": under pipefail, grep leaving early can fail the pipe.
pihole_container_running() {
  local names
  command -v docker &>/dev/null || return 1
  names=$(docker ps --format '{{.Names}}' 2>/dev/null) || return 1
  grep -qx "$PIHOLE_CONTAINER" <<<"$names"
}

configure_pihole() {
  if [ "$SKIP_PIHOLE" = "1" ]; then
    warn "Pi-hole integration skipped (SKIP_PIHOLE=1)"
    return
  fi

  local comment="dns-blocklist-builder"
  # OR IGNORE: the same address may already be there under another comment
  local add_sql="INSERT OR IGNORE INTO adlist (address, enabled, comment)"

  if command -v pihole &>/dev/null; then
    local gravity_db="/etc/pihole/gravity.db"
    local list_path="$INSTALL_DIR/lists/blocklist-all.pihole.txt"
    if [ ! -f "$gravity_db" ]; then
      die "gravity.db not found at $gravity_db — is Pi-hole fully installed?"
    fi
    info "Adding adlist to Pi-hole gravity.db…"
    sqlite3 "$gravity_db" "DELETE FROM adlist WHERE comment='$comment';"
    sqlite3 "$gravity_db" "$add_sql VALUES ('file://$list_path', 1, '$comment');"
    info "Updating Pi-hole gravity (this may take a moment)…"
    pihole -g
    ok "Pi-hole gravity updated"
  elif pihole_container_running; then
    info "Pi-hole runs in the Docker container '$PIHOLE_CONTAINER' — adding the list by URL…"
    # The Pi-hole image has no sqlite3 binary; pihole-FTL has one built in
    docker exec "$PIHOLE_CONTAINER" pihole-FTL sqlite3 /etc/pihole/gravity.db \
      "DELETE FROM adlist WHERE comment='$comment'; $add_sql VALUES ('$LIST_URL', 1, '$comment');"
    info "Updating Pi-hole gravity (this may take a moment)…"
    docker exec "$PIHOLE_CONTAINER" pihole -g
    ok "Pi-hole gravity updated (container $PIHOLE_CONTAINER)"
  else
    warn "Pi-hole not found (not installed, no running container '$PIHOLE_CONTAINER') — skipping gravity integration"
    info  "Install Pi-hole first: curl -sSL https://install.pi-hole.net | bash"
  fi
}

# ── Telegram notifications ────────────────────────────────────────────────────
configure_telegram() {
  if [ -z "$TELEGRAM_BOT_TOKEN" ] || [ -z "$TELEGRAM_CHAT_ID" ]; then
    warn "Telegram not configured — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable"
    return
  fi

  local cfg="$INSTALL_DIR/.telegram"
  ensure_bot_user
  ( umask 077; printf 'BOT_TOKEN=%s\nCHAT_ID=%s\n' "$TELEGRAM_BOT_TOKEN" "$TELEGRAM_CHAT_ID" > "$cfg" )
  # root writes it, the bot may only read it: it is data, never sourced as code
  chown "root:$BOT_USER" "$cfg"
  chmod 640 "$cfg"
  ok "Telegram credentials saved to $cfg"

  local domain_count
  domain_count=$(grep -c '^[^#[:space:]]' "$INSTALL_DIR/lists/blocklist-all.pihole.txt" 2>/dev/null || echo "?")

  info "Sending test notification…"
  curl -fsSL -X POST \
    "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
    --data-urlencode "text=🛡 <b>DNS Blocklist Builder</b> installed on Raspberry Pi 5
✅ Telegram notifications active
📊 ${domain_count} domains blocked
📅 $(date -u '+%Y-%m-%d %H:%M') UTC" \
    --data-urlencode "parse_mode=HTML" \
    -o /dev/null \
    && ok "Test notification sent" \
    || warn "Test notification failed — check BOT_TOKEN and CHAT_ID"
}

# ── Bot user ──────────────────────────────────────────────────────────────────
ensure_bot_user() {
  id "$BOT_USER" &>/dev/null && return
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$BOT_USER"
  ok "system user $BOT_USER created"
}

# ── Update scripts and config ─────────────────────────────────────────────────
# The data update (scripts/update-data.sh) and the software update
# (scripts/update-software.sh) are files of the repository; this writes their
# configuration and keeps update-pi5.sh as the name people and cron know.
write_update_script() {
  local script="$INSTALL_DIR/update-pi5.sh" k own=""
  local keys="INSTALL_DIR STATE_DIR PIHOLE_CONTAINER SKIP_PIHOLE METRICS_FILE DNS_TEST_SERVER BRANCH CRON_SCHEDULE SOFTWARE_CHECK SKIP_CRON"
  # every other line is the owner's (DNS_TEST_PROFILE, DNS_TEST_REFERENCE, notes): kept as it is
  [ ! -f "$CONFIG_FILE" ] || own=$(grep -vE "^(# written by setup-pi5\.sh|(LOCK_FILE|LOG_FILE|${keys// /|})=)" "$CONFIG_FILE" || true)
  {
    echo "# written by setup-pi5.sh"
    printf 'LOCK_FILE=%q\nLOG_FILE=%q\n' "$LOCK_FILE" "$LOG_FILE"
    for k in $keys; do printf '%s=%q\n' "$k" "${!k}"; done
    [ -z "$own" ] || printf '%s\n' "$own"
  } > "$CONFIG_FILE.tmp"
  chmod 644 "$CONFIG_FILE.tmp"
  mv "$CONFIG_FILE.tmp" "$CONFIG_FILE"
  cat > "$script" << 'UPDATESCRIPT'
#!/usr/bin/env bash
# Written by setup-pi5.sh. The data update: new lists, never new code.
# Software: scripts/update-software.sh (--apply). Rollback: scripts/rollback.js
exec "$(cd "$(dirname "$0")" && pwd)/scripts/update-data.sh" "$@"
UPDATESCRIPT
  chmod +x "$script" "$INSTALL_DIR/scripts/update-data.sh" "$INSTALL_DIR/scripts/update-software.sh" "$INSTALL_DIR/scripts/dns-test.sh"
  ok "Update script: $script (config $CONFIG_FILE)"
}

install_bot_service() {
  # Without .telegram the bot exits at once: no service then
  if [ ! -f "$INSTALL_DIR/.telegram" ]; then
    warn "Telegram bot service skipped (Telegram not configured)"
    return
  fi
  ensure_bot_user
  local f
  for f in dns-blocklist-bot.service dns-blocklist-update.service dns-blocklist-update.path; do
    sed "s#@INSTALL_DIR@#$INSTALL_DIR#g" "$INSTALL_DIR/ops/systemd/$f" > "/etc/systemd/system/$f"
    chmod 644 "/etc/systemd/system/$f"
  done
  install -m 644 "$INSTALL_DIR/ops/systemd/dns-blocklist.tmpfiles.conf" /etc/tmpfiles.d/dns-blocklist.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/dns-blocklist.conf
  chown "root:$BOT_USER" "$INSTALL_DIR/.telegram" && chmod 640 "$INSTALL_DIR/.telegram"
  systemctl daemon-reload
  systemctl enable --now dns-blocklist-update.path
  systemctl enable dns-blocklist-bot
  systemctl restart dns-blocklist-bot
  ok "Bot service runs as $BOT_USER (not root); /update goes through dns-blocklist-update.path"
}

setup_cron() {
  if [ "$SKIP_CRON" = "1" ]; then
    warn "Cron setup skipped (SKIP_CRON=1)"
    return
  fi
  local cron_file="/etc/cron.d/dns-blocklist-builder"
  printf '# dns-blocklist-builder: data every 6 hours, software check weekly (reports only), DNS test hourly\n%s root %s >> %s 2>&1\n%s root %s >> %s 2>&1\n%s root %s >> %s 2>&1\n' \
    "$CRON_SCHEDULE" "$INSTALL_DIR/update-pi5.sh" "$LOG_FILE" \
    "$SOFTWARE_CHECK" "$INSTALL_DIR/scripts/update-software.sh" "$LOG_FILE" \
    "35 * * * *" "$INSTALL_DIR/scripts/dns-test.sh" "$LOG_FILE" > "$cron_file"
  chmod 644 "$cron_file"
  ok "Cron jobs installed: $cron_file (data: $CRON_SCHEDULE, software check: $SOFTWARE_CHECK)"
}

# ── Summary ───────────────────────────────────────────────────────────────────
print_summary() {
  local domain_count
  domain_count=$(grep -c '^[^#[:space:]]' "$INSTALL_DIR/lists/blocklist-all.pihole.txt" 2>/dev/null || echo "?")
  local telegram_status="disabled (set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)"
  [ -f "$INSTALL_DIR/.telegram" ] && telegram_status="enabled ✓"

  header "Setup complete"
  printf "  %-24s %s\n" "Install dir:"       "$INSTALL_DIR"
  printf "  %-24s %s\n" "Domains blocked:"   "$domain_count"
  printf "  %-24s %s\n" "Formats:"           "Pi-hole, dnsmasq, AdGuard, Unbound, hosts, RPZ"
  printf "  %-24s %s\n" "Telegram alerts:"   "$telegram_status"
  if [ "$SKIP_CRON" != "1" ]; then
    printf "  %-24s %s\n" "Auto-update:"     "cron ($CRON_SCHEDULE) → $LOG_FILE"
  fi
  printf "\n"
  info "Update data now:   sudo $INSTALL_DIR/update-pi5.sh"
  info "Update software:   sudo $INSTALL_DIR/scripts/update-software.sh --apply"
  info "Roll back lists:   sudo node $INSTALL_DIR/scripts/rollback.js --lkg $STATE_DIR/lkg --lists $INSTALL_DIR/lists --no-db"
  info "Blocklist files:   $INSTALL_DIR/lists/"
}

# ── Main ──────────────────────────────────────────────────────────────────────
main() {
  header "DNS Blocklist Builder — Raspberry Pi 5 Setup"

  header "1/7  System dependencies"
  apt-get update -qq
  install_git
  install_node
  install_sqlite3
  install_flock

  header "2/7  Repository"
  setup_repo

  header "3/7  Check blocklists"
  verify_lists

  header "4/7  Pi-hole integration"
  configure_pihole

  header "5/7  Telegram notifications"
  configure_telegram

  header "6/7  Update scripts and cron jobs"
  write_update_script
  setup_cron

  header "7/7  Telegram bot service"
  install_bot_service

  print_summary
}

main "$@"
