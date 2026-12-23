#!/usr/bin/env node
'use strict';
// scripts/metrics.js - Prometheus textfile for node_exporter's textfile collector.
//
//   node scripts/metrics.js [--lists lists] [--state /var/lib/dns-blocklist] --out FILE.prom
//
// Reads only files: lists/manifest.json, $STATE/state.json (update-data.sh),
// $STATE/lkg (snapshots), $STATE/last-gate.json (quality gate of the last update),
// $STATE/dns-test.json (scripts/dns-functional-test.js). A missing file means
// missing metrics, never an error. The file is replaced in one rename, so the
// collector never reads half of it.
// Dashboard: ops/perses/dns-blocklist-dashboard.json; alerts: ops/prometheus/.

const fs = require('fs');
const path = require('path');

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const esc = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const RESULTS = ['ok', 'error', 'rejected', 'schema'];

function render({ listsDir, stateDir }) {
  const out = [];
  const metric = (name, help, type, rows) => {
    if (!rows.length) return;
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, v] of rows) {
      const l = Object.entries(labels).map(([k, x]) => `${k}="${esc(x)}"`).join(',');
      out.push(`${name}${l ? `{${l}}` : ''} ${Number(v)}`);
    }
  };
  const m = readJson(path.join(listsDir, 'manifest.json'));
  if (m) {
    metric('dnsbl_domains', 'Domains in the combined lists', 'gauge', [[{}, m.domains]]);
    metric('dnsbl_category_domains', 'Domains per category', 'gauge', Object.entries(m.categories).map(([c, n]) => [{ category: c }, n]));
    metric('dnsbl_profile_domains', 'Domains per profile', 'gauge', Object.entries(m.profiles || {}).map(([p, x]) => [{ profile: p }, x.domains]));
    metric('dnsbl_lists_generated_timestamp_seconds', 'Date the live lists were generated', 'gauge', [[{}, Date.parse(m.generated) / 1000]]);
  }
  const s = stateDir && readJson(path.join(stateDir, 'state.json'));
  if (s) {
    metric('dnsbl_update_last_run_timestamp_seconds', 'Last data update run', 'gauge', [[{}, s.last_run]]);
    metric('dnsbl_update_last_success_timestamp_seconds', 'Last successful data update', 'gauge', [[{}, s.last_success]]);
    metric('dnsbl_update_duration_seconds', 'Duration of the last data update', 'gauge', [[{}, s.duration_s]]);
    metric('dnsbl_update_result', 'Result of the last data update (1 = this result)', 'gauge', RESULTS.map(r => [{ result: r }, s.result === r ? 1 : 0]));
  }
  if (stateDir) {
    const lkg = path.join(stateDir, 'lkg');
    const snaps = fs.existsSync(lkg) ? fs.readdirSync(lkg).filter(d => !d.endsWith('.tmp') && fs.statSync(path.join(lkg, d)).isDirectory()) : null;
    if (snaps) metric('dnsbl_lkg_snapshots', 'Last-known-good snapshots kept', 'gauge', [[{}, snaps.length]]);
    const g = readJson(path.join(stateDir, 'last-gate.json'));
    if (g) {
      metric('dnsbl_gate_pass', 'Quality gate of the last update passed (1) or not (0)', 'gauge', [[{}, g.status === 'pass' ? 1 : 0]]);
      metric('dnsbl_gate_check_ok', 'Quality gate checks of the last update (1 ok, 0 failed; skipped checks left out)', 'gauge',
        (g.checks || []).filter(c => c.status !== 'skip').map(c => [{ check: c.id }, c.status === 'fail' ? 0 : 1]));
    }
    const d = readJson(path.join(stateDir, 'dns-test.json'));
    if (d) {
      metric('dnsbl_dns_test_pass', 'DNS functional test passed (1) or not (0)', 'gauge', [[{}, d.status === 'pass' ? 1 : 0]]);
      metric('dnsbl_dns_test_timestamp_seconds', 'Last DNS functional test', 'gauge', [[{}, Date.parse(d.checked_at) / 1000]]);
      const agg = {};
      for (const c of d.checks) { const k = `${c.expect}|${c.type}`; agg[k] = agg[k] || { expect: c.expect, type: c.type, ok: 0, fail: 0 }; agg[k][c.ok ? 'ok' : 'fail']++; }
      metric('dnsbl_dns_test_checks', 'DNS functional test checks by expectation, record type and outcome', 'gauge',
        Object.values(agg).flatMap(a => [[{ expect: a.expect, type: a.type, outcome: 'ok' }, a.ok], [{ expect: a.expect, type: a.type, outcome: 'fail' }, a.fail]]));
    }
  }
  return out.join('\n') + '\n';
}

function main(argv = process.argv.slice(2)) {
  const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const outFile = arg('--out');
  const text = render({ listsDir: path.resolve(arg('--lists', path.join(__dirname, '..', 'lists'))), stateDir: arg('--state') && path.resolve(arg('--state')) });
  if (!outFile) { process.stdout.write(text); return 0; }
  const tmp = `${outFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, outFile);
  return 0;
}

module.exports = { render, main };
if (require.main === module) process.exit(main());
