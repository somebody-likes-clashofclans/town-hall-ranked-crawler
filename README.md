# town-hall-ranked-crawler

Crawls Clash of Clans **ranked league groups for every town hall level** and stores, for every player it finds, their town hall and a **log of each ranked week** (rank in group, league trophies, attack/defense wins and losses, and star / destruction totals for offense and defense).

Same idea and architecture as [legend-ranked-crawler](https://github.com/somebody-likes-clashofclans/legend-ranked-crawler), but instead of being aimed at Legend League II/III it covers **every town hall** (TH1-TH30 are accepted; whatever exists in the game gets picked up) and keeps a **per-player history of ranked weeks**.

## How it finds players

```
seeds (players, clans) + top clans of every country (DISCOVER_LOCATIONS)
  └─ /clans/<tag>/members                         every member, with town hall level
       └─ /players/<tag>                          league + currentLeagueGroupTag / currentLeagueSeasonId
            └─ /leaguegroup/<group>/<season>?playerTag=<tag>   the group's members + THIS player's attack/defense log
                 ├─ repeat for the other members of the same group (group already known, no profile call)
                 └─ each member's clan ─ /clans/<tag>/members ─ new players ─ their groups ─ ...
```

- `leaguegroup` only returns the attack/defense log of the player in `?playerTag=`, so each player costs one call; the member list comes back every time and is stored once per group.
- A profile call is only spent on a player whose group for this week is **not already known**, so profile calls ≈ number of groups, not number of players.
- **Every town hall gets served evenly.** The scheduler always takes the next job from the town hall that has had the fewest jobs in this run, so the huge high-TH population can't starve the low town halls. Use `TARGET_THS` to limit the crawl (`7-18`, `12,13,14`, ...).
- Job priority: finalize last week → new logs → profiles → clan scans → location discovery → refresh of this week's logs.
- Individual battles are **not** stored: the log is reduced to star counts and sums (`o` / `d`, see below).

## Seeding

| What | Where |
| --- | --- |
| Player seeds (start with `#RUYJGJ9Q` L2, `#GG2RQ9UPY` L3, same as the legend crawler) | `seeds/players.txt`, `npm run seed -- #TAG #TAG2`, the `extra_seeds` workflow input, or `SEED_PLAYERS="#A #B"` |
| Clan seeds | `seeds/clans.txt`, `npm run seed -- --clan #CLAN`, the `extra_clans` input, or `SEED_CLANS` |
| Country top clans | automatic (`DISCOVER_LOCATIONS=1`, re-run every `CLAN_TTL_HOURS`). Works with no seeds at all |

Seeds are remembered in the saved state. Extra `#` characters are ignored and the letter O is read as 0.

## Running

```
export COC_API_KEY=...        # key whitelisted for the proxy IP 45.79.218.79 (RoyaleAPI proxy)
npm run crawl                 # one 30-minute crawl (MAX_MINUTES); resumable, Ctrl-C saves
npm run loop                  # forever: crawl 30 min, break 30 min (RUN_MINUTES / BREAK_MINUTES)
npm run stats                 # progress per town hall
npm run export -- --season latest   # data/export/<season>/players.csv, one row per player-week (--season all, --th 12, --ndjson)
npm test                      # whole pipeline against a mock API, no key needed
```

### GitHub Actions

Add the repository secret **`COC_API_KEY`** (Settings > Secrets and variables > Actions; `COC_API_KEY_RANKED` is used first if set) and run **crawl-ranked-townhalls**. The Discord bot starts it (`workflow_dispatch`, about every 45 minutes, 30 minute budget); the hourly cron is only a fallback for when the bot is offline, and a guard job skips a scheduled run while the bot started a run in the last 2.5 hours or one is still going. State and data live on the orphan branch `crawl-data` (one commit, force-pushed, so history never grows). Optional repo variables: `TARGET_THS`, `MAX_RPS`, `KEEP_WEEKS`, `COC_API_BASE`.

## Data layout (`data/`)

```
state/players/NN.json.gz, clans.json.gz, groups.json.gz, meta.json, last-run.json   crawl frontier + the last run's summary (incl. a per-town-hall table)
weeks/<seasonId>/groups/<groupTag>.json.gz                                           one compact record per player of that group
export/<season|all>/players.csv                                                      flat table, one row per player-week
```

A season id is the unix time at which the ranked week started (weeks run Monday 05:00 UTC to Monday 05:00 UTC).

Per player (`state/players`, `p["#TAG"]`):

```
n name, c clanTag, cn clanName, th town hall, l league code, ln league name, cg [group, season] this week's group
w  { <seasonId>: ranked-week record }   <- the ranked-week log, one entry per week crawled
```

Ranked-week record (`w[season]`, and the same fields per player in the group files):

```
g group, th town hall that week, r rank in group, tr league trophies,
aw al dw dl   attack wins/losses, defense wins/losses (the game's exact totals),
o  [attacks, 3-star, 2-star, 1-star, 0-star, sum destruction %, sum trophies won attacking]
d  [defenses, 3-star conceded, 2-star, 1-star, 0-star (held), sum destruction % conceded, sum trophies won defending]
ok 1 when the log's attack/defense counts equal the game's totals, ts when read, fin 1 once the finished week was re-read
```

League codes: `L1`/`L2`/`L3` for Legend I/II/III, otherwise the league name as a slug (`electro-32`, `dragon-29`, ...), `unranked` for none.

## Things to know

- **Town hall** is free when a clan scan saw the player; otherwise one `/players/<tag>` call, once per player.
- **Finalizing:** when the season id advances, last week's logs are re-read once (`FINALIZE=1`) so the stored week is complete; those records get `fin: 1`. History of earlier weeks is kept forever (`KEEP_WEEKS` > 0 deletes older `weeks/` folders; the per-player `w` history stays).
- `CRAWL_PREVIOUS=1` also reads each profiled player's previous-week group, which backfills one extra week at roughly double the calls.
- The current season id is read from the game; "anchor + n x 7 days" (`SEASON_ANCHOR`) is only a fallback.
- A player is only stored when their town hall is in `TARGET_THS` (or still unknown).

## Settings (environment variables)

| Variable | Default | |
| --- | --- | --- |
| `COC_API_KEY` (or `COC_API_KEY_RANKED`) | required | |
| `COC_API_BASE` | `https://cocproxy.royaleapi.dev/v1` | |
| `TARGET_THS` | `ALL` | `ALL`, `7-18`, `12,13,14` |
| `MAX_RPS` / `CONCURRENCY` | 20 / 20 | request rate / parallel workers (`MAX_RPS=0` = unthrottled) |
| `MAX_MINUTES` | 30 | time budget of one run |
| `RUN_MINUTES` / `BREAK_MINUTES` | 30 / 30 | used by `npm run loop` |
| `DISCOVER_LOCATIONS` | 1 | seed clans from every country's top clans |
| `REFRESH_HOURS` | 24 | re-read this week's logs when older (lowest priority) |
| `CLAN_TTL_HOURS` | 168 | re-scan clans / re-run location discovery after this long |
| `NO_GROUP_AFTER_HOURS` | 6 | wait this long into a week before deciding a player has no ranked group |
| `CRAWL_PREVIOUS` | 0 | also crawl previous-week groups |
| `FINALIZE` | 1 | final re-read of last week after rollover |
| `KEEP_WEEKS` | 0 (all) | delete older `weeks/` folders |
| `MAX_CALLS` | 0 | stop after N calls (test runs) |
| `PLAYER_SHARDS` | 64 | number of player state files |
| `QUEUE_PER_TH` / `QUEUE_CLANS` | 4000 / 60000 | most jobs kept queued per town hall and lane / per clan lane (a run only makes ~40k calls; the rest is re-queued from the state in the next run) |
| `MEM_STOP` | 0.9 | stop crawling and save when the heap is this full (share of the Node heap limit; `0` = off) |
| `DATA_DIR` | `data` | |

## Live dashboard (GitHub Pages)

`docs/index.html` is a static page (Settings > Pages > Deploy from branch `main`, folder `/docs`) that reads everything straight from this repo:

* **live status**: `crawl.mjs` writes `progress.json` every 30 s (`PROGRESS_FILE`) and `scripts/publish-progress.mjs` force-pushes it to the single-file branch `crawl-progress` every minute while a crawl runs (and once more as `analyzing` / `idle`);
* **published stats**: `src/site-stats.mjs` (`npm run site-stats`) turns `weeks/<season>/groups` into `stats/` on `crawl-data` (summary, per-town-hall scopes with top lists, league mix) after every crawl. `MIN_ATT` / `MIN_DEF` (default 5) and `TOP_N` (default 15) tune the lists.
