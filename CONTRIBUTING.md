# Contributing to DNS Blocklist Builder

Thank you for helping improve this project! There are several ways to contribute.

## Suggesting a Domain

1. Open an issue with the [domain template](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=domain_suggestion.md)
2. Use the title: `[suggestion] example.com`
3. Include:
   - The domain(s) to add
   - Which category it belongs to
   - A brief reason / source (news article, fact-check, etc.)

**Please do not suggest domains without a verifiable reason.**

## Suggesting a New Category

Open an issue with the [category template](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=category_suggestion.md), title `[category] Category Name`, and describe:
- What kind of sites the category covers
- At least 10 example domains with sources

## Reporting an Incorrect Domain

If a domain was added by mistake (e.g. legitimate site), open an issue with the [false positive template](https://github.com/DanielEnki420/dns-blocklist-builder/issues/new?template=false_positive.md):
- Title: `[remove] example.com`
- Why it should be removed, and what breaks while it is blocked

Domains in tracking, malware and phishing come from public lists several times a
day, so deleting them in `data/domains.json` does not last. They go into `allowlist.txt` instead
(one exact domain per line, with the reason and the issue); a push of that file
rebuilds the lists. A pull request that adds such a line is welcome.

Do not edit the records with `"origin": "auto"` by hand: the update keeps their
sources and counters, which decide when they expire. Domains added by hand
(`"origin": "hand"`) never expire.

## Pull Requests

Pull requests for domain additions are welcome. The domains live in
`data/domains.json` (one record per line); `index.html` and `lists/` are generated from
it. Please:
- Add one record per domain to a hand-curated category, with a `reason` and at least
  one source you checked yourself, for example
  `{"domain":"example.com","category":"conspiracy","origin":"hand","reason":"…","sources":[{"name":"Fact check by …","url":"https://…","seen":"2026-12-01"}],"first_seen":"2026-12-01","last_seen":"2026-12-01","last_reviewed":"2026-12-01","confidence":"medium"}`
- Keep one category per PR if possible
- Then run `node scripts/publish.js` (builds the lists and `index.html` and runs the
  quality gate; it refuses invalid names, duplicates, public suffixes, hosting
  platforms and protected hosts) and `node --test tests/*.js`, and commit the result

## Code Contributions

For UI/code changes (run `node --test tests/*.js` and `bash tests/test-setup-pi5.sh`;
they change nothing outside a temporary directory):
- Open an issue first to discuss the change
- Keep the tool dependency-free and offline-capable
- Do not add external scripts, fonts, or trackers

## Code of Conduct

Be respectful. Domain inclusion decisions are based on documented evidence of disinformation, propaganda, or harmful content — not political opinion.
