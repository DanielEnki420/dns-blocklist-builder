#!/usr/bin/env bash
# scripts/dns-test.sh - hourly (cron, setup-pi5.sh): the DNS functional test
# against the local resolver, then the Prometheus textfile.
# Settings from /etc/default/dns-blocklist-builder: DNS_TEST_SERVER (default
# 127.0.0.1), STATE_DIR, METRICS_FILE (empty: no metrics).
set -uo pipefail
CONFIG=${DNSBL_CONFIG:-/etc/default/dns-blocklist-builder}
# shellcheck source=/dev/null
[ -f "$CONFIG" ] && . "$CONFIG"
INSTALL_DIR=${INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
STATE_DIR=${STATE_DIR:-/var/lib/dns-blocklist}
DNS_TEST_SERVER=${DNS_TEST_SERVER:-127.0.0.1}
METRICS_FILE=${METRICS_FILE:-}

node "$INSTALL_DIR/scripts/dns-functional-test.js" --server "$DNS_TEST_SERVER" \
  --lists "$INSTALL_DIR/lists" --out "$STATE_DIR/dns-test.json"
rc=$?
if [ -n "$METRICS_FILE" ]; then
  node "$INSTALL_DIR/scripts/metrics.js" --state "$STATE_DIR" --lists "$INSTALL_DIR/lists" --out "$METRICS_FILE"
fi
exit "$rc"
