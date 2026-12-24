# 🛡️ DNS Blocklist Builder

> DNS blocklists against state propaganda, extremist sites and sites that repeatedly spread false claims,
> and against trackers, scams and malware. Subscribe to a ready-made list or pick your categories in the web tool.
> No tracking by default (anonymous usage stats only if you switch them on).
> No dependencies. Works offline.

**Live:** https://danielenki420.github.io/dns-blocklist-builder/

---

## Quick start

**Pi-hole:** add this URL as a list and update gravity (details and smaller lists: [Pi-hole](#pi-hole)).
```
https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/lists/blocklist-all.pihole.txt
```
**Other systems:** [AdGuard Home](#adguard-home), [dnsmasq / OpenWrt](#xiaomi--openwrt-dnsmasq),
[BIND](#bind-9-rpz), [hosts file](#etchosts-any-system), or the
[web tool](https://danielenki420.github.io/dns-blocklist-builder/) to put your own list together.

## Features

- **About 2,500 domains in 11 categories** – eight curated by hand (Russian propaganda, Epoch Times/Falun Gong, Far-right DACH, Far-right International, Repeated false claims, Anti-vax, Chinese state media, Climate change denial) and three filled from public lists (Ad tracking & data brokers, Investment fraud & crypto scams, Malware & adware)
- **A reason and a source for every hand-picked domain** – open to read in [`data/domains.json`](data/domains.json), see [Evidence](#evidence-for-the-hand-curated-domains)
- **6 formats** – dnsmasq, hosts file, Pi-hole, AdGuard Home, Unbound, RPZ Zone
- **6 languages** – DE, EN, IT, ES, FR, PT
- **4 profiles** – Security Core, Privacy & Security, Editorial Filter, Complete Protection (ready-made files in [`lists/profiles/`](lists/profiles/))
- **Automatic updates** – phishing scheduled every 6 hours, malware daily, tracking weekly; every release passes a quality gate first
- **Zero dependencies** – pure HTML/CSS/JS, works offline
- **Open Source** – MIT License, contributions welcome

## Usage

### Option A: Use online
Go to https://danielenki420.github.io/dns-blocklist-builder/

### Option B: Download and run locally
```bash
git clone https://github.com/DanielEnki420/dns-blocklist-builder
# Open index.html in your browser – no server needed
```

## Raspberry Pi 5 Quickstart

One command installs everything: clones the repo, checks the published lists, configures Pi-hole, and sets up automatic updates every 6 hours.

```bash
curl -fsSL https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/setup-pi5.sh | sudo bash
```

**What it does:**
1. Installs git, flock and Node.js 24 LTS if needed (an installed Node.js 22 or newer is kept)
2. Clones the repo to `/opt/dns-blocklist-builder`
3. Checks the lists with the quality gate and keeps them as the first rollback snapshot
4. Adds the blocklist to Pi-hole and updates gravity: Pi-hole installed on the host gets the
   local file, Pi-hole in a Docker container (named `pihole`, see `PIHOLE_CONTAINER`) gets the
   published list by URL
5. Installs cron jobs (`/etc/cron.d/dns-blocklist-builder`): data update every 6 hours,
   a weekly check for new software (reports only), an hourly DNS functional test
6. With Telegram set up: a message when the lists change or an update fails, and a bot
   (`dns-blocklist-bot`) that runs as its own unprivileged user

**Data and software are updated separately.** The data update (`update-pi5.sh` →
[`scripts/update-data.sh`](scripts/update-data.sh)) takes only the published `lists/`
from GitHub, never new code; it runs under a lock (`flock`), checks the lists with the
quality gate, keeps the previous ones if the check fails, and saves the last 10 good
versions in `/var/lib/dns-blocklist/lkg`. New code runs as root, so it is never pulled
in automatically: the weekly check only tells you, and you apply it yourself:
```bash
sudo /opt/dns-blocklist-builder/scripts/update-software.sh --apply
```
If that ends without a word (installs from before 23 December 2026 with more than ten
commits waiting), run it again: it stopped before it changed anything.
Back to the version before the live one (run it again to go back one more; `--list` shows
the snapshots, `--to ID` picks one):
```bash
sudo node /opt/dns-blocklist-builder/scripts/rollback.js --lkg /var/lib/dns-blocklist/lkg --lists /opt/dns-blocklist-builder/lists --no-db
```
Pi-hole in Docker subscribes to the list on GitHub by URL; for it, the quality gate in
the GitHub workflow is the protection, and a rollback on the Pi does not change what
gravity downloads. A rollback of the published lists is a revert on `main` plus a
`config/hold.json` that stops the scheduled updates until the cause is fixed: see
[docs/ROLLBACK.md](docs/ROLLBACK.md).

**Prerequisites:** Raspberry Pi OS (or any Debian/Ubuntu system), Pi-hole already installed
(on the host or in Docker).

**Options** (set as env vars before piping to bash):

| Variable | Default | Description |
|---|---|---|
| `INSTALL_DIR` | `/opt/dns-blocklist-builder` | Where to clone the repo |
| `CRON_SCHEDULE` | `20 */6 * * *` | Cron schedule for the data update |
| `SOFTWARE_CHECK` | `0 4 * * 1` | Cron schedule for the software check (reports only) |
| `STATE_DIR` | `/var/lib/dns-blocklist` | State, quality gate report, rollback snapshots |
| `METRICS_FILE` | _(unset)_ | Prometheus textfile for node_exporter, e.g. `/var/lib/node_exporter/textfile/dns_blocklist.prom` |
| `DNS_TEST_SERVER` | `127.0.0.1` | Resolver the hourly DNS functional test asks |
| `DNS_TEST_PROFILE` | _(unset)_ | Profile your Pi-hole subscribes to (e.g. `security-core`); the DNS test then samples that profile. Set it in `/etc/default/dns-blocklist-builder` |
| `DNS_TEST_REFERENCE` | `1.1.1.1` | Resolver that proves a sample still exists before it counts as blocked (`none` turns the check off). Set it in `/etc/default/dns-blocklist-builder` |
| `SKIP_PIHOLE` | `0` | Set to `1` to skip Pi-hole integration |
| `SKIP_CRON` | `0` | Set to `1` to skip cron job installation |
| `PIHOLE_CONTAINER` | `pihole` | Name of your Pi-hole Docker container |
| `TELEGRAM_BOT_TOKEN` | _(unset)_ | Telegram bot token for update notifications |
| `TELEGRAM_CHAT_ID` | _(unset)_ | Telegram chat/user ID |

When an update changes the lists you get a Telegram message like:
```
🛡 Blocklist updated
➕ 100 domains added, ➖ 25 removed
📊 Total: 2565 domains
📅 2026-12-24 06:08 UTC
✅ Pi-hole gravity refreshed
```

If an update fails, the message says `🔴 Blocklist update failed`, with the exit code and
the line; if the quality gate refuses the new lists, `🔴 Blocklist update rejected`. In
both cases the previous lists stay active.

The Telegram bot answers `/status`, `/stats`, `/update` and `/help`. It runs as the user
`dnsbl-bot` without any privileges: `/update` only drops a request file, and a systemd
path unit starts the update service (see [`ops/systemd/`](ops/systemd/)). An update you
asked for this way always ends with a message, also when nothing changed.

Run the setup again at any time: it keeps your settings from
`/etc/default/dns-blocklist-builder`. A variable you pass wins, an empty one
(`METRICS_FILE=`) switches the setting off.

**Monitoring:** with `METRICS_FILE` set, every update and DNS test writes Prometheus
metrics ([`scripts/metrics.js`](scripts/metrics.js)). A Perses dashboard and alert rules
are in [`ops/perses/`](ops/perses/) and [`ops/prometheus/`](ops/prometheus/). The DNS
functional test ([`scripts/dns-functional-test.js`](scripts/dns-functional-test.js)) asks
the resolver for A and AAAA: listed domains must be blocked, controls and protected hosts
(GitHub, Debian mirrors, public resolvers) must resolve. A sample counts only if a
reference resolver still resolves it, so a domain that has disappeared is skipped instead
of passing as "blocked". With a profile, only hand-curated domains and automatic ones
older than 14 days are sampled (gravity may lag a week behind). Besides failures and
stale data, the alert rules fire when the metrics are missing altogether and when the
published lists are older than 3 days although the local update succeeds; CI checks them
with `promtool` and lints the dashboard with `percli`.

Example — with Telegram notifications:
```bash
curl -fsSL .../setup-pi5.sh | sudo TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_CHAT_ID=456789 bash
```

Update manually at any time:
```bash
sudo /opt/dns-blocklist-builder/update-pi5.sh
```

---

## Install on your router

### Xiaomi / OpenWrt (dnsmasq)
```bash
# Copy the downloaded file to your router (use your router's address)
scp blocklist_*.conf root@ROUTER_IP:/etc/dnsmasq.d/
# Restart dnsmasq
ssh root@ROUTER_IP "/etc/init.d/dnsmasq restart"
```
The file has two lines per domain, `address=/…/0.0.0.0` for IPv4 and `address=/…/::` for
IPv6. An older file has only the first one: dnsmasq then passes IPv6 queries on, and the
site stays reachable over IPv6. Download a new file.

### Pi-hole
Add this URL as an adlist (Pi-hole 6: Lists; Pi-hole 5: Group Management → Adlists),
then update gravity. It always
serves the latest list that passed the quality gate:
```
https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/lists/blocklist-all.pihole.txt
```
Every line has the form `||domain^`, which blocks the domain and all its subdomains. This
needs Pi-hole FTL 5.22 or newer; with an older version use `lists/blocklist-all.hosts.txt`.
Until 23 December 2026 the file had plain names. Pi-hole takes those literally, so `rt.com`
was blocked but `www.rt.com` was not. If you subscribe already, updating gravity is enough.

If a subdomain is blocked that you need, allow exactly that name in Pi-hole (Domains →
Allow); the rest stays blocked.

Only some categories? Use a profile from [`lists/profiles/`](lists/profiles/) or the files
in [`lists/by-category/`](lists/by-category/), or pick them in the tool and download the result.

| Profile | Categories | File (Pi-hole format) |
|---|---|---|
| Security Core | malware, phishing | `lists/profiles/security-core.pihole.txt` |
| Privacy & Security | malware, phishing, tracking | `lists/profiles/privacy-security.pihole.txt` |
| Editorial Filter | the eight hand-curated categories | `lists/profiles/editorial.pihole.txt` |
| Complete Protection | all 11 | `lists/profiles/complete.pihole.txt` (same domains as `blocklist-all`) |

Every profile exists in all six formats.

**Already using Hagezi or StevenBlack?** Then the automatic categories add little. On a Pi-hole
with StevenBlack, Hagezi Pro and Hagezi TIF Medium, on 24 December 2026 those lists already
had all 650 tracking domains, 718 of 786 malware domains and 569 of 904 phishing domains, but
none of the 225 editorial ones. The Editorial Filter is enough there; duplicates do no harm in
Pi-hole, they only add nothing.

### AdGuard Home
Go to Filters → DNS blocklists → Add blocklist → Add a custom list, with this URL:
```
https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/lists/blocklist-all.adguard.txt
```

### BIND 9 (RPZ)
Save [`lists/blocklist-all.rpz.txt`](lists/blocklist-all.rpz.txt) as
`/etc/bind/blocklist-all.rpz.txt` and add this to `named.conf` (if you already have an
`options` block, put the `response-policy` line into it), then run `rndc reload`:
```
options {
    response-policy { zone "rpz.blocklist"; };
};
zone "rpz.blocklist" {
    type primary;
    file "/etc/bind/blocklist-all.rpz.txt";
    allow-query { none; };
};
```
Every listed domain and its subdomains then answer NXDOMAIN. Until 19 November 2026
the RPZ files had no SOA record and absolute names, so BIND could not use them.

### /etc/hosts (any system)
```bash
# Append to your hosts file ("sudo cat … >> /etc/hosts" fails: the redirect runs without sudo)
cat blocklist_*.txt | sudo tee -a /etc/hosts >/dev/null
```
A hosts file has no wildcards: it blocks exactly the listed names, not their subdomains
(`rt.com`, but not `www.rt.com`). All other formats block both.

## Categories

Counts as of 24 December 2026; the automatic categories change daily. The
current number is in the header of every file in `lists/` (`# Domains: …`) and in
[`lists/manifest.json`](lists/manifest.json).

| Category | Domains | Description |
|----------|---------|-------------|
| 🇷🇺 Russian Propaganda | 77 | RT and Sputnik with their mirror addresses, TASS, Channel One, NTV, Izvestia, SouthFront |
| 📰 Epoch Times / Falun Gong | 8 | NTD, Epoch Times, The BL, Vision Times |
| 🇩🇪 Far-right DACH | 11 | Compact, PI-News, AUF1, Heimatkurier |
| 🌍 Far-right International | 4 | Daily Stormer, Stormfront, National Vanguard |
| 🌀 Repeated False Claims | 66 | sites with several claims that fact-checkers rated as false or misleading, and conspiracy sites: InfoWars, Breitbart, NaturalNews, Rense |
| 💉 Anti-Vax / Medical Disinfo | 16 | Mercola, CHD, NVIC, UK Column |
| 🇨🇳 Chinese State Media | 25 | CGTN, Xinhua, China Daily, Global Times |
| 🌡️ Climate Change Denial | 18 | EIKE, CFACT, Heartland, Watts Up |
| 📡 Ad Tracking & Data Brokers | 650 | ads and trackers from yoyo.org that Hagezi Multi Light (or Disconnect) also lists; weekly, up to 100 new per run |
| 🎣 Investment Fraud & Crypto Scam | 904 | from Phishing Army; every 6 hours, up to 25 new per run (see the limits below) |
| 🦠 Malware & Adware Distributors | 786 | URLhaus hosts that are online (via malware-filter), confirmed by Hagezi's threat feeds; daily, up to 100 new per run |

The eight editorial categories are curated by hand. The last three are filled
automatically: a domain must appear in at least two sources of its category before
it is added (where the category has two or more). For tracking the second source is
a filter more than an independent check: Hagezi uses yoyo.org as one of its inputs
and keeps only popular, well-checked domains. A domain the update added expires when
its sources have stopped confirming it, both for a number of runs and for a number of
days (phishing 8 runs and 7 days, malware 5 runs and 30 days, tracking 4 runs and 28
days, see [`config/policy.json`](config/policy.json)); a run in which one of the
category's sources failed does not count. Domains added by hand never expire. The daily
malware run also checks whether automatic domains still exist: only a domain that two
public resolvers (1.1.1.1, 8.8.8.8) answered with NXDOMAIN on three runs at least 12
hours apart is dropped; a timeout or SERVFAIL never counts. If more than a set share of a
category is due at once (phishing 50 %, malware 25 %, tracking 5 %), nothing is dropped and
the run reports it. New domains are looked up the same way before they are added. A name
that does not exist is not taken from the sources again for 14 days. A source that
suddenly delivers less than half of its usual number is refused until it has done so for
three runs and 48 hours.

**What the automatic categories do not do.** The phishing category takes at most 25
new domains per run out of a source with well over 100,000 entries, chosen by a fixed
hash (spread evenly, not by age or risk). GitHub runs the scheduled update when it has
capacity, in December 2026 about three times a day, so it adds up to about 75 domains a
day. It is a
sample, not phishing protection; for that, subscribe to a dedicated feed (for example
HaGeZi's Threat Intelligence Feeds) next to these lists. The category name describes
the intent ("investment fraud & crypto scam"); the source is a general phishing list.

### Evidence for the hand-curated domains

Each of the 225 domains in the eight hand-curated categories has a one-sentence reason, at
least one source and a confidence level in [`data/domains.json`](data/domains.json):

| Confidence | Domains | Meaning |
|---|---|---|
| `high` | 107 | two independent sources |
| `medium` | 110 | one solid source |
| `low` | 8 | thin evidence, kept on purpose and marked as such |

What counts as evidence depends on the category: state ownership or editorial control for the
Russian and Chinese outlets, a classification by an authority or a court for the far-right
ones, repeated false claims found by fact-checkers for the others.

- **Who checked:** an AI assistant, at the maintainer's request, in December 2026. It is not an
  expert review. The log is in [docs/REVIEW-2026-12-23.md](docs/REVIEW-2026-12-23.md).
- **What was taken out:** domains without enough evidence are archived with the reason in
  [`docs/removed-domains.json`](docs/removed-domains.json).
- **What is missing:** the lists are not complete. RT and Sputnik in particular change their
  addresses often, so a new one can be reachable until it is added.

### Where the data lives and how a release is checked

Every domain is a record in [`data/domains.json`](data/domains.json): category, whether
it was added by hand or by the update, its sources (name, URL, when seen), reason,
first and last seen, last reviewed, and confidence. A test refuses a domain added by hand
that has no source. `index.html` gets its data from this file
([`scripts/build-web.js`](scripts/build-web.js)).

[`scripts/publish.js`](scripts/publish.js) builds all files and runs the quality gate
([`lib/gate.js`](lib/gate.js)) before anything is published. It reads every file back
and checks: the sha256 sums in [`lists/manifest.json`](lists/manifest.json); the syntax
of each format; no domain twice; the same domains in all six combined formats, in every
category and every profile; valid names only; no public suffix
([Public Suffix List](data/public_suffix_list.dat)), whole hosting platform (github.io,
blogspot.com, …) or protected host ([`config/protected-platforms.json`](config/protected-platforms.json));
the RPZ zone loads in BIND; and the change against the previous release: the size (at
least 70 %, at most +50 %) and the domains themselves, per category: at most
`max_new_per_run` new and at most half removed
(`gate.max_removed_fraction_per_category`, a category may set its own
`max_removed_fraction`). A feed that swaps its content while keeping its size is caught
this way. A larger change made on purpose needs `--allow-delta` with a reason. A device
installed with `setup-pi5.sh` applies the same limits to everything that changed since its
last update. It does not count hand-curated domains that are documented in
[`docs/removed-domains.json`](docs/removed-domains.json) or that moved to another
hand-curated category. The automatic categories and the total keep their limits. The
result, with the added and removed domains per category, is in
[`lists/quality-report.json`](lists/quality-report.json). A refused release is not
published and the workflow turns red.

If a source fails or suddenly delivers almost nothing, the update still
builds the lists from the others, and the run is marked as failed so it gets fixed.
Until 19 November 2026 this went unnoticed: the Hagezi tracking list had moved
(August 2026), URLhaus ended its free host file (October 2026) and the Disconnect
malware list had shrunk to a single test domain, so tracking and malware got almost
no new domains.

## Suggest a domain or category

Found a missing domain? → [Open a GitHub Issue](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=domain_suggestion.md)

Want a new category? → [Open a GitHub Issue](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=category_suggestion.md)

A legitimate site is blocked? → [Open a GitHub Issue](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=false_positive.md)
titled `[remove] example.com` and say what breaks. In the automatic categories
(tracking, malware, phishing) the domain goes into [`allowlist.txt`](allowlist.txt):
the lists are rebuilt within minutes, and the public sources cannot bring it back.
Domains in the hand-curated categories are removed by hand.

Something does not work? → [Open a GitHub Issue](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=bug_report.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: domains are added in
`data/domains.json` (not in `index.html`), then

```bash
node scripts/publish.js     # builds lists/ and index.html, runs the quality gate
node --test tests/*.js      # all tests
bash tests/test-setup-pi5.sh
```

## Note on editorial choices

The hand-curated categories are an editorial choice, and you decide whether to use them: each
one can be left out, and Security Core and Privacy & Security contain none of them. A
political opinion is no reason for an entry, whether conservative, left-wing or alternative.
What counts is the evidence described [above](#evidence-for-the-hand-curated-domains), which
shows what a site published or who controls it, not what its authors intended.

If you disagree with an entry, please open an issue and say why.

## License

The code, the web tool and the eight hand-curated categories: MIT ©
[Daniel Enki](https://github.com/DanielEnki420).

The MIT license does not cover the three automatic categories (tracking, malware,
phishing). They are selected from the public lists below: a domain is included only
if it is in the first source and, for tracking and malware, also in a second source
that serves only as a filter. Single domain names are facts, but the source lists
may be protected as collections. If you redistribute these categories (the files in
`lists/`, the automatic categories in `index.html` or in `data/domains.json`), check
the terms below. None
of these maintainers endorse this project. Every file in `lists/` says in its header
which license applies to it.

| Source | Category | Terms |
|--------|----------|-------|
| [Peter Lowe's Ad & Tracking List](https://pgl.yoyo.org/adservers/) | tracking | no formal license; the site says "Feel free to combine this list with yours or lists from other sites" and to put the result on the web |
| [Disconnect.me Tracking](https://disconnect.me/) | tracking (filter only) | GPL-3.0, stated in the list |
| [Hagezi Multi Light](https://github.com/hagezi/dns-blocklists) | tracking (filter only) | [GPL-3.0](https://github.com/hagezi/dns-blocklists/blob/main/LICENSE) |
| [malware-filter (URLhaus)](https://gitlab.com/malware-filter/urlhaus-filter) | malware | [CC0 and MIT](https://gitlab.com/malware-filter/urlhaus-filter#license); the [URLhaus](https://urlhaus.abuse.ch/) data is CC0 |
| [Hagezi Threat Intelligence Feeds (mini)](https://github.com/hagezi/dns-blocklists) | malware (filter only) | [GPL-3.0](https://github.com/hagezi/dns-blocklists/blob/main/LICENSE) |
| [Phishing Army Blocklist](https://phishing.army/) | phishing | no extra restrictions of its own; the terms of its [upstream sources](https://phishing.army/sources/) (PhishTank, OpenPhish, CERT.PL and others) apply, see [usage and licensing](https://phishing.army/license/) |

Checked on 19 November 2026. Terms can change; the linked pages are what counts.
Thanks to everyone who maintains these lists: without them there would be no
automatic categories.
