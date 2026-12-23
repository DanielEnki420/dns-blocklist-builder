#!/usr/bin/env bash
# scripts/dns-test.sh - hourly (cron, setup-pi5.sh): the DNS functional test
# against the local resolver, then the Prometheus textfile.
# Settings from /etc/default/dns-blocklist-builder: DNS_TEST_SERVER (default
# 127.0.0.1), DNS_TEST_PROFILE (the profile the resolver subscribes to; empty:
# the editorial part of the complete list), DNS_TEST_REFERENCE (resolver that proves a sample exists, default
# 1.1.1.1), STATE_DIR, METRICS_FILE (empty: no metrics).
set -uo pipefail
# cron starts with PATH=/usr/bin:/bin, but Pi-hole lives in /usr/local/bin (and
# node may): without this line a Pi-hole on the host was "not found" every time
PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

CONFIG=${DNSBL_CONFIG:-/etc/default/dns-blocklist-builder}
# shellcheck source=/dev/null
[ -f "$CONFIG" ] && . "$CONFIG"
INSTALL_DIR=${INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
STATE_DIR=${STATE_DIR:-/var/lib/dns-blocklist}
DNS_TEST_SERVER=${DNS_TEST_SERVER:-127.0.0.1}
DNS_TEST_PROFILE=${DNS_TEST_PROFILE:-}
DNS_TEST_REFERENCE=${DNS_TEST_REFERENCE:-1.1.1.1}
METRICS_FILE=${METRICS_FILE:-}

profile=()
[ -z "$DNS_TEST_PROFILE" ] || profile=(--profile "$DNS_TEST_PROFILE")
node "$INSTALL_DIR/scripts/dns-functional-test.js" --server "$DNS_TEST_SERVER" \
  "${profile[@]}" --reference "$DNS_TEST_REFERENCE" \
  --lists "$INSTALL_DIR/lists" --out "$STATE_DIR/dns-test.json"
rc=$?
if [ -n "$METRICS_FILE" ]; then
  node "$INSTALL_DIR/scripts/metrics.js" --state "$STATE_DIR" --lists "$INSTALL_DIR/lists" --out "$METRICS_FILE"
fi
exit "$rc"
