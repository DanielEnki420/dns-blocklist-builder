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

## Reviewing the editorial categories

Every domain of the eight hand-curated categories carries a `reason` and `sources`. They
were recorded in a review on 23 December 2026, done by an AI assistant; domains for which it
found no evidence were archived. How the review went is in
[docs/REVIEW-2026-12-23.md](docs/REVIEW-2026-12-23.md). A domain that is added without
evidence is `"confidence": "unreviewed"`; the evidence is not filled in from memory. A domain leaves `unreviewed` only
when it has been checked, and the record then says what was checked:

- `reason`: one sentence on what the site does, in neutral words.
- `sources`: at least one source you opened yourself, with `name`, `url` and the date
  `seen`. Prefer fact-checkers that sign the IFCN code, press councils and regulators,
  court rulings, official sanctions lists (for state media), and research institutes.
  The site's own about page counts for ownership, not for disinformation.
- `last_reviewed`: the date of the check.
- `confidence`: `high` when two independent sources document the point, `medium` with
  one, `low` when the evidence is thin; a domain at `low` is a candidate for removal.

Keep apart what the category claims:

- **Political orientation is not a reason.** Partisan, conservative or left-wing media
  are not listed for their stance.
- **State control** (rt, chinese_state): documented ownership or editorial control by a
  state, for example in a sanctions decision or a regulator's ruling.
- **Extremism** (compact, farright_intl): a classification by an authority (for example
  a domestic intelligence report) or a court, not a label from opponents.
- **Proven disinformation** (conspiracy, antivax, climate_denial, epoch): repeated
  false claims documented by fact-checks, not a single error. The category `conspiracy`
  is shown as "Repeated False Claims": a listing there does not say that a site spreads
  conspiracy theories. The id is kept because list URLs depend on it.

A domain whose evidence does not hold is removed by a pull request that says why; its
record moves to [docs/removed-domains.json](docs/removed-domains.json), so that it can be brought back.
Do not skip the archive: devices installed with `setup-pi5.sh` take a large undocumented
loss for a broken release and refuse the update.
Review one category per pull request; `node --test tests/*.js` checks that a reviewed
record has `last_reviewed` and that every source has a name and a date.

## Code Contributions

For UI/code changes (run `node --test tests/*.js` and `bash tests/test-setup-pi5.sh`;
they change nothing outside a temporary directory):
- Open an issue first to discuss the change
- Keep the tool dependency-free and offline-capable
- Do not add external scripts, fonts, or trackers

## Code of Conduct

Be respectful. Domain inclusion decisions are based on documented evidence of disinformation, propaganda, or harmful content — not political opinion.
