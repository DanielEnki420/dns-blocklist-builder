# Rollback runbook

Most Pi-holes, including the maintainer's, subscribe to the lists **by URL**:

    https://raw.githubusercontent.com/DanielEnki420/dns-blocklist-builder/main/lists/blocklist-all.pihole.txt

For them the quality gate in the update workflow is the only protection, and a
rollback means changing `main`. A rollback on a local install
(`scripts/rollback.js`) changes nothing for a Pi-hole that subscribes by URL.

## When

- Domains that should not be blocked are blocked, and the fix is not a single
  entry in `allowlist.txt`. For one or a few false positives, use `allowlist.txt`
  instead: a push of that file is applied at once and is never held.
- A published update is wrong as a whole (a feed swapped its content, a bad
  source, a bug).

## Steps

1. Find the commits to take back. Every automatic update is one commit
   (`chore: auto-update blocklists [...]`):

   ```bash
   git log --oneline -- lists/ data/domains.json
   ```

2. Revert **whole commits**, newest first. Each one changes `lists/`,
   `data/domains.json` and `index.html` together. If you revert only `lists/`,
   the next run rebuilds the bad state from `data/domains.json`. If the damage
   spans several runs, revert all of them:

   ```bash
   git revert --no-commit <newest> <older> ...
   ```

3. Stop the scheduled updates in the same commit. Create `config/hold.json` with
   a reason and an end date at most 30 days ahead:

   ```json
   { "reason": "rollback of b62f711: phishing feed swapped its content", "until": "2026-12-10" }
   ```

   While the hold lasts, scheduled and manual runs fetch, build and push
   nothing. They stay green and show a warning. After `until` the run turns red,
   so a hold cannot outlive its reason. An `allowlist.txt` push still runs.

4. Check before pushing. The revert push itself does not pass through the
   update workflow:

   ```bash
   node --test tests/*.js
   node scripts/quality-gate.js          # the lists you are about to push
   node scripts/build-web.js --check     # index.html matches data/domains.json
   ```

   The Tests workflow runs the same gate on `main` after the push.

5. Commit and push:

   ```bash
   git commit -m "revert: <what and why>"
   git push
   ```

6. Pi-hole does not notice by itself. Gravity downloads the lists on its own
   schedule (Pi-hole v6: weekly by default). Refresh it now and check:

   ```bash
   docker exec pihole pihole -g             # or: pihole -g
   docker exec pihole pihole -q <domain>    # is it still listed?
   ```

## Ending the hold

Fix the cause first: remove the source, correct the data, or tighten the
policy. Then delete `config/hold.json` and push. The next scheduled run
compares its result with the lists that are live now. A large difference
(more new domains than `max_new_per_run`, more removed than
`max_removed_fraction_per_category`) fails the gate. In that case publish with
the workflow input `allow_delta` and a reason, which is recorded.

## Local install (setup-pi5.sh)

A Pi that runs `scripts/update-data.sh` keeps the last 10 lists that passed the
gate in `/var/lib/dns-blocklist/lkg`:

```bash
sudo node /opt/dns-blocklist-builder/scripts/rollback.js --lkg /var/lib/dns-blocklist/lkg \
     --lists /opt/dns-blocklist-builder/lists --no-db --list      # show the snapshots
sudo node /opt/dns-blocklist-builder/scripts/rollback.js --lkg /var/lib/dns-blocklist/lkg \
     --lists /opt/dns-blocklist-builder/lists --no-db [--to ID]  # roll back
```

Without `--to` it goes back to the version before the live one; run it again to go back one
more. The lists that were live are saved first (`state before the rollback saved as …`):
`--to` that ID undoes the rollback.

The gate on the Pi allows for missed updates: it counts the releases between the live and
the new lists and multiplies the limits for new and removed domains. The limits against a
collapse (less than 70 % of the domains, a category halved) stay the same however many
releases were missed.

Known limits of this path are listed in `docs/AUDIT-2026-12-02.md`:

- it does not take the update lock;
- the next six-hourly update installs the published lists again;
- a Pi-hole in Docker that subscribes by URL never sees the local lists.
