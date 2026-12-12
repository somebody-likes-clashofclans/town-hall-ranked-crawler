import fs from 'node:fs';
import { paths, readGz, writeGz, readJson, writeJson, readPlayers, writePlayers } from './lib.mjs';

// Everything the crawler remembers between runs.
//
//  state/players/NN.json.gz  tag -> { n name, c clanTag, cn clanName, th town hall, l league code, ln league name,
//                                     cg [groupTag, season] this week's ranked group, pt profile fetched (unix s),
//                                     lt { season: unix s of last log fetch }, x 1 = player gone, sd 1 = seed,
//                                     w { season: weekly ranked record }  <- the player's ranked-week history (see README) }
//  state/clans.json.gz       tag -> { n, ts last scanned, m members, src 'seed' | 'loc' | 'group' }
//  state/groups.json.gz      "season|groupTag" -> { s season, g groupTag, l league code, m [member tags], ts }
//  state/meta.json           { season: current ranked season id, ... }
//  weeks/<season>/groups/<groupTag>.json.gz   one compact record per player in that ranked group (about 100 per file)
export class Store {
  constructor() {
    this.players = readPlayers();
    this.clans = readGz(paths.clans, {});
    this.groups = readGz(paths.groups, {});
    this.meta = readJson(paths.meta, {});
    this.groupFiles = new Map();
    this.dirty = new Set();
  }

  groupFile(season, group, league) {
    const key = `${season}|${group}`;
    let f = this.groupFiles.get(key);
    if (!f) {
      f = readGz(paths.groupFile(season, group), null) || { v: 1, season, group, league: league ?? null, fetched: 0, p: {} };
      this.groupFiles.set(key, f);
    }
    if (league && !f.league) f.league = league;
    this.dirty.add(key);
    return f;
  }

  // The group file when it already exists (in memory or on disk); never creates one. Used to back-fill a town hall that was learned later.
  groupFileIfExists(season, group) {
    const key = `${season}|${group}`;
    let f = this.groupFiles.get(key);
    if (!f) {
      f = readGz(paths.groupFile(season, group), null);
      if (!f) return null;
      this.groupFiles.set(key, f);
    }
    return f;
  }

  save() {
    writePlayers(this.players);
    writeGz(paths.clans, this.clans);
    writeGz(paths.groups, this.groups);
    writeJson(paths.meta, this.meta, true);
    for (const key of this.dirty) {
      const f = this.groupFiles.get(key);
      if (f) writeGz(paths.groupFile(f.season, f.group), f);
    }
    this.dirty.clear();
    if (this.groupFiles.size > 400) this.groupFiles.clear(); // bound memory on long runs; re-read from disk when needed
  }

  pruneWeeks(keep) {
    if (!keep || !fs.existsSync(paths.weeksDir)) return [];
    const weeks = fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).sort();
    const drop = weeks.slice(0, Math.max(0, weeks.length - keep));
    for (const w of drop) fs.rmSync(`${paths.weeksDir}/${w}`, { recursive: true, force: true });
    return drop;
  }
}
