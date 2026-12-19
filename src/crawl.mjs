// Town-hall ranked crawler.
//
//   seeds (players, clans, optional per-country top clans)
//     -> /clans/<tag>/members                   EVERY member with town hall + ranked tier, 50 players per call: the source of town halls and of new players
//          -> /players/<tag>                    only for ranked members whose group for this week is not known yet: currentLeagueGroupTag / currentLeagueSeasonId
//               -> /leaguegroup/<group>/<season>?playerTag=<tag>   the group's members + THIS player's attack/defense log (read right away, same job)
//                    ├─ queue the other members of the same group (no profile needed: the group is already known)
//                    └─ note every member's clan -> clan scan (town halls of all its members in one call)
//
// A town hall is NEVER fetched with a per-player /players call while the player has a clan: the log is read at once, the town hall is filled in
// (and back-filled into the stored week) by the clan scan. Only clan-less players, or players the clan list does not contain, cost a profile call.
// Players whose tier in the clan list is 'Unranked' are not stored and never profiled (they cannot be in a ranked group).
//
// Work is split in two kinds that share the calls (FIND_SHARE, default 30 % of the picks go to the finding lanes so they are never starved):
//   finding: profile (group of a known player) -> clan scans of players with an unknown town hall -> country discovery -> clan sweep -> profile fallback
//   reading: final (re-read last week) -> logs; refresh (re-read this week) only when nothing else is left
// Within a lane every town hall level gets served evenly (the town hall with the fewest jobs served so far in this run goes next),
// so low town halls are not starved by the many high ones. Resumable: stop any time, state is saved on SIGINT/SIGTERM and every 2 minutes.
import fs from 'node:fs';
import v8 from 'node:v8';
import { env, sleep, nowSec, norm, enc, leagueOf, leagueCode, parseThs, parseTags, readTagFile, paths, writeJson, SEASON_SECONDS, seasonAt } from './lib.mjs';
import { api, apiStats } from './api.mjs';
import { Store } from './store.mjs';

const MAX_MINUTES = Number(env.MAX_MINUTES ?? 30);
const CONCURRENCY = Number(env.CONCURRENCY ?? 20);
const MAX_CALLS = Number(env.MAX_CALLS ?? 0);
const TARGET_THS = parseThs(env.TARGET_THS ?? 'ALL');
const REFRESH_HOURS = Number(env.REFRESH_HOURS ?? 24);
const CLAN_TTL_HOURS = Number(env.CLAN_TTL_HOURS ?? 168);
const NO_GROUP_AFTER_HOURS = Number(env.NO_GROUP_AFTER_HOURS ?? 6);
const CRAWL_PREVIOUS = (env.CRAWL_PREVIOUS ?? '0') === '1';
const FINALIZE = (env.FINALIZE ?? '1') !== '0';
const DISCOVER_LOCATIONS = (env.DISCOVER_LOCATIONS ?? '1') !== '0';
const FIND_SHARE = Math.min(0.9, Math.max(0, Number(env.FIND_SHARE ?? 0.3))); // share of the job picks reserved for the finding lanes (clan scans, profiles, discovery)
const KEEP_WEEKS = Number(env.KEEP_WEEKS ?? 0);
const SAVE_EVERY_MS = 120000;
// A 30 minute run makes ~40k calls, so it can never work through millions of queued jobs. Holding them all (plus the `queued` key set) is what ran the
// crawler out of heap once the state reached millions of players. Every lane keeps at most QUEUE_PER_TH jobs per town hall (QUEUE_CLANS for the clan lanes);
// whatever is not queued is found again by buildQueues() in a later run, because every job is derived from the saved state.
const QUEUE_PER_TH = Number(env.QUEUE_PER_TH ?? 4000);
const QUEUE_CLANS = Number(env.QUEUE_CLANS ?? 60000);
// Stop crawling and save when the heap is this full (share of V8's limit) instead of dying with 'JavaScript heap out of memory' and losing the run. 0 = off.
const MEM_STOP = Math.min(0.98, Math.max(0, Number(env.MEM_STOP ?? 0.9)));

const S = new Store();
const now = () => nowSec();
const thOk = th => !th || TARGET_THS.has(th);   // unknown town hall (0 / undefined) is always allowed: the profile call reveals it
const cur = () => S.meta.season;
const prev = () => cur() - SEASON_SECONDS;

const c = { profile: 0, clan: 0, log: 0, logRefresh: 0, logFinal: 0, fail: 0, gone: 0, skipped: 0, newPlayers: 0, newClans: 0, newGroups: 0,
  thFetched: 0, thFromClans: 0, newFromClans: 0, queueDropped: 0, unrankedSkipped: 0, clanMembers: 0, logMismatch: 0, noGroup: 0, locClans: 0, leagueNames: {} };
const thRun = {};                                  // town hall -> { profile, log } calls made in this run
const bump = (th, k) => { const o = (thRun[th || 0] ||= { profile: 0, log: 0 }); o[k]++; };
let stopping = false, memStop = false, finalQueued = 0, finalDone = 0;

// ---------- queues ----------
const queued = new Set();
const Q = { final: new Map(), log: new Map(), profile: new Map(), refresh: new Map(), thfix: new Map(), clanHi: [], clan: [], loc: [] }; // Map: town hall -> job[]
const scannedRun = new Set();                     // clans scanned successfully in this run
const thWait = new Map();                         // clan tag -> Set of players whose log was read but whose town hall is still unknown (waiting for that clan's scan)
const served = {};
// Adds a job to a per-town-hall lane unless the lane is full. `key` makes a job queue only once per run. Returns false when it was not added.
function offer(name, th, key, job) {
  if (queued.has(key)) return false;
  const m = Q[name], k = th || 0, arr = m.get(k) || m.set(k, []).get(k);
  if (arr.length >= QUEUE_PER_TH) { c.queueDropped++; return false; }
  queued.add(key); arr.push(job); return true;
}
function popFair(m) {
  let best = null;
  for (const [k, arr] of m) if (arr.length && (best === null || (served[k] || 0) < (served[best] || 0))) best = k;
  if (best === null) return null;
  served[best] = (served[best] || 0) + 1;
  return m.get(best).shift();
}
// Reading lanes (final, log) are never empty for long: every group read queues ~99 more logs. If they always went first, the finding lanes (clan scans,
// profiles, country discovery) would starve and the crawler would fall back to one /players call per new player. So FIND_SHARE of the picks, evenly
// spaced, try the finding lanes first; whichever kind has nothing to do hands its turn to the other.
const findNext = () => popFair(Q.profile) || Q.clanHi.shift() || Q.loc.shift() || Q.clan.shift() || popFair(Q.thfix) || null;
const readNext = () => popFair(Q.final) || popFair(Q.log) || null;
let picks = 0;
function next() {
  const k = ++picks, findTurn = FIND_SHARE > 0 && Math.floor(k * FIND_SHARE) !== Math.floor((k - 1) * FIND_SHARE);
  return (findTurn ? findNext() || readNext() : readNext() || findNext()) || popFair(Q.refresh) || null;
}

// ---------- state helpers ----------
function registerGroup(season, group, league) {
  const k = `${season}|${group}`;
  const g = (S.groups[k] ||= (c.newGroups++, { s: season, g: group, l: league ?? null, m: [], ts: 0 }));
  if (league && !g.l) g.l = league;
  return g;
}
function needsProfile(p) {
  if (!p || p.x || !thOk(p.th)) return false;
  if (p.cg && p.cg[1] === cur()) return false;      // this week's group is already known
  if (p.ng === cur()) return false;                 // checked: not in a ranked group this week
  if (!p.pt) return true;
  return p.pt < cur() + NO_GROUP_AFTER_HOURS * 3600; // profiled before groups had formed: ask again
}
// A clan whose scan keeps failing (5xx) is retried after 6 h, 12 h, 24 h ... up to a week, instead of sitting at the head of the queue every run.
const clanBackoffOk = cl => !cl.f || now() - (cl.fa || 0) > Math.min(6 * 2 ** (cl.f - 1), 168) * 3600;
const needsClan = cl => cl && !cl.gone && clanBackoffOk(cl) && (!cl.ts || now() - cl.ts > CLAN_TTL_HOURS * 3600);
const staleLog = (p, season) => { const t = p?.lt?.[season]; return !t || (season === cur() && now() - t > REFRESH_HOURS * 3600 && t < season + SEASON_SECONDS); };

function noteClan(tag, name, src) {
  if (!tag) return;
  tag = norm(tag);
  const cl = (S.clans[tag] ||= (c.newClans++, { n: name || null, src }));
  if (name && !cl.n) cl.n = name;
  if (needsClan(cl)) enqueueClan(tag);
}
function enqueueClan(tag) {
  const k = `clan|${tag}`; if (queued.has(k)) return;
  if (Q.clan.length >= QUEUE_CLANS) { c.queueDropped++; return; }
  queued.add(k); Q.clan.push({ t: 'clan', tag });
}
function enqueueClanHi(tag) { // true when the scan is queued (now or earlier), false when the lane is full
  const k = `clanhi|${tag}`; if (queued.has(k)) return true;
  if (Q.clanHi.length >= QUEUE_CLANS) { c.queueDropped++; return false; }
  queued.add(k); Q.clanHi.push({ t: 'clan', tag, hi: 1 }); return true;
}
function enqueueThFix(tag) { offer('thfix', 0, `thfix|${tag}`, { t: 'thfix', tag }); }

// Town hall of a player whose log was read without one: ask the player's clan (one call fills in the town hall of every member).
// Falls back to a /players call only for clan-less players, or when the clan list was read and did not contain the player.
function wantTh(tag) {
  const p = S.players[tag];
  if (!p || p.x || p.th) return;
  const cl = p.c && S.clans[p.c];
  if (cl && !cl.gone && clanBackoffOk(cl) && !scannedRun.has(p.c)) {
    if (enqueueClanHi(p.c)) (thWait.get(p.c) || thWait.set(p.c, new Set()).get(p.c)).add(tag); // lane full: asked again in the next run
  } else enqueueThFix(tag);
}
function releaseTh(clanTag) { // the clan scan is over (or failed): whoever is still without a town hall goes to the profile fallback
  const set = thWait.get(clanTag); thWait.delete(clanTag);
  if (set) for (const t of set) { const p = S.players[t]; if (p && !p.th && !p.x) enqueueThFix(t); }
}
// Set the town hall and back-fill it into the weeks that were stored while it was still unknown (player record + group file record).
function setTh(tag, th) {
  const p = S.players[tag];
  if (!p || !th) return;
  p.th = th;
  for (const [s, w] of Object.entries(p.w || {})) {
    if (w.th) continue;                                   // weeks keep the town hall they were played with
    w.th = th;
    const gf = S.groupFileIfExists(s, w.g), r = gf?.p?.[tag];
    if (r && !r.th) { r.th = th; S.dirty.add(`${s}|${w.g}`); }
  }
}
function enqueueProfile(tag) {
  const p = S.players[tag];
  if (!needsProfile(p)) return;
  offer('profile', p.th, `profile|${tag}`, { t: 'profile', tag });
}
function enqueueLog(kind, season, group, tag, league) { // kind: log | refresh | final
  const p = S.players[tag];
  if (!thOk(p?.th)) return;
  offer(kind, p?.th, `${kind}|${season}|${tag}`, { t: 'log', kind, season, group, tag, league });
}

// ---------- tasks ----------
async function doProfile(tag) {
  const p = S.players[tag]; c.profile++;
  const res = await api(`/players/${enc(tag)}`);
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { p.x = 1; c.gone++; return true; }
  p.pt = now(); p.n = res.name; setTh(tag, res.townHallLevel); bump(p.th, 'profile');
  const lg = leagueOf(res), tier = leagueCode(lg);
  p.l = tier; p.ln = lg?.name || null;
  c.leagueNames[lg?.name || 'none'] = (c.leagueNames[lg?.name || 'none'] || 0) + 1;
  if (res.clan?.tag) { p.c = norm(res.clan.tag); p.cn = res.clan.name; noteClan(p.c, p.cn, 'group'); }
  const cs = res.currentLeagueSeasonId, cgT = res.currentLeagueGroupTag;
  if (cs && (cs > cur() || S.meta.seasonSrc === 'guess')) { S.meta.season = cs; S.meta.seasonSrc = 'game'; console.log(`ranked season is ${cs}`); }
  if (!thOk(p.th)) return true;
  if (cs && cgT) {
    const g = norm(cgT); p.cg = [g, cs];
    registerGroup(cs, g, tier);
    // Read the group in the same job instead of queueing the log: the other 99 members then get their group at once and their own profile jobs are skipped,
    // no matter how long the log lane is. If the read fails, the log is queued for a retry.
    if (!p.lt?.[cs]) { const ok = await doLogs({ kind: 'log', season: cs, group: g, tag, league: tier }); if (!ok) enqueueLog('log', cs, g, tag, tier); }
  } else if (now() > cur() + NO_GROUP_AFTER_HOURS * 3600) { p.ng = cur(); c.noGroup++; }
  if (CRAWL_PREVIOUS && res.previousLeagueSeasonId && res.previousLeagueGroupTag) {
    const g = norm(res.previousLeagueGroupTag);
    registerGroup(res.previousLeagueSeasonId, g, null); enqueueLog('log', res.previousLeagueSeasonId, g, tag, null);
  }
  return true;
}

async function doClan(tag) {
  const cl = S.clans[tag]; c.clan++;
  const res = await api(`/clans/${enc(tag)}/members`);
  if (res === undefined) { cl.f = (cl.f || 0) + 1; cl.fa = now(); c.fail++; releaseTh(tag); return false; }
  cl.ts = now(); delete cl.f; delete cl.fa; scannedRun.add(tag);
  if (res === null) { cl.gone = 1; releaseTh(tag); return true; }
  const items = res.items || [];
  const settled = now() > cur() + NO_GROUP_AFTER_HOURS * 3600; // after the first hours of the week a tier of 'Unranked' really means: no ranked group
  let ranked = 0;
  for (const m of items) {
    if (!m.tag) continue;
    const t = norm(m.tag), th = m.townHallLevel;
    if (th && !thOk(th)) continue;               // town hall outside TARGET_THS: not stored at all
    c.clanMembers++;
    // leagueTier is the ranked tier. The legacy `league` field says 'Unranked' for most players and must not be used here.
    const tier = m.leagueTier, unranked = !!tier && leagueCode(tier) === 'unranked';
    let p = S.players[t];
    if (!p) {
      if (unranked) { c.unrankedSkipped++; continue; } // never ranked: nothing to crawl, and storing every clan member would blow up the state
      p = S.players[t] = {}; c.newPlayers++; c.newFromClans++;
    }
    p.n = m.name || p.n; p.c = tag; if (cl.n) p.cn = cl.n;
    if (th) { if (!p.th) c.thFromClans++; setTh(t, th); }
    if (unranked) { c.unrankedSkipped++; if (settled && !(p.cg && p.cg[1] === cur())) p.ng = cur(); continue; }
    ranked++;
    if (tier && !p.l) p.l = leagueCode(tier);
    enqueueProfile(t);                           // only costs a call when this week's group of the player is still unknown
  }
  cl.m = items.length; cl.r = ranked;
  releaseTh(tag);
  return true;
}

// Fallback only: a clan-less player (or one the clan list did not contain) - one profile call for the town hall.
async function doThFix(tag) { c.thFetched++; return doProfile(tag); }

async function doLocList() {
  const res = await api('/locations?limit=1000');
  if (res === undefined) { c.fail++; return false; }
  S.meta.locTodo = (res?.items || []).filter(x => x.isCountry).map(x => x.id);
  S.meta.locAt = now();
  for (const id of S.meta.locTodo) Q.loc.push({ t: 'locclans', id });
  console.log(`location discovery: ${S.meta.locTodo.length} countries`);
  return true;
}
async function doLocClans(id) {
  const res = await api(`/locations/${id}/rankings/clans?limit=200`);
  if (res === undefined) { c.fail++; return false; }
  for (const it of res?.items || []) if (it.tag) { c.locClans++; noteClan(it.tag, it.name, 'loc'); }
  S.meta.locTodo = (S.meta.locTodo || []).filter(x => x !== id);
  return true;
}

// One ranked-group read: the member list (100 players) plus this player's attack + defense log, reduced to counts.
function summarize(a, d) {
  const o = [(a || []).length, 0, 0, 0, 0, 0, 0], df = [(d || []).length, 0, 0, 0, 0, 0, 0]; // [n, 3*, 2*, 1*, 0*, sum destruction %, sum trophies]
  for (const x of a || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); o[4 - st]++; o[5] += x.destructionPercentage ?? 0; o[6] += x.trophies ?? 0; }
  for (const x of d || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); df[4 - st]++; df[5] += x.destructionPercentage ?? 0; df[6] += x.trophies ?? 0; }
  return { o, d: df };
}

async function doLogs(job) {
  const { kind, season, group, tag } = job;
  const res = await api(`/leaguegroup/${enc(group)}/${season}?playerTag=${enc(tag)}`);
  const p = (S.players[tag] ||= {});
  p.lt ||= {};
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { p.lt[season] = season + SEASON_SECONDS; c.gone++; return true; } // group gone: don't ask again
  const g = registerGroup(season, group, job.league);
  const members = (res.members || []).map(m => ({
    tag: norm(m.playerTag), name: m.playerName, clanTag: m.clanTag ? norm(m.clanTag) : null, clanName: m.clanName || null,
    trophies: m.leagueTrophies ?? 0, aw: m.attackWinCount || 0, al: m.attackLoseCount || 0, dw: m.defenseWinCount || 0, dl: m.defenseLoseCount || 0,
  }));
  const gf = S.groupFile(season, group, g.l);
  gf.fetched = now();
  members.forEach((m, i) => { // name/clan/trophies/totals are refreshed from every response; performance only for the player whose log came back
    const r = (gf.p[m.tag] ||= {});
    r.l = g.l; r.n = m.name; r.c = m.clanTag; r.cn = m.clanName; r.r = i + 1; r.tr = m.trophies; r.aw = m.aw; r.al = m.al; r.dw = m.dw; r.dl = m.dl;
    const known = S.players[m.tag]; if (known?.th && !r.th) r.th = known.th;
  });
  const me = (gf.p[tag] ||= {});
  Object.assign(me, summarize(res.attackLogs, res.defenseLogs));
  const own = members.find(m => m.tag === tag);
  me.ok = !!own && own.aw + own.al === me.o[0] && own.dw + own.dl === me.d[0] ? 1 : 0; // complete when it matches the game's own win/loss totals
  if (!me.ok) c.logMismatch++;
  me.ts = now();
  if (p.th) me.th = p.th;
  bump(p.th, 'log');
  p.lt[season] = now();
  for (const k of Object.keys(p.lt).sort().slice(0, -3)) delete p.lt[k]; // fetch times only for the latest 3 seasons
  // the player's own ranked-week history
  p.w ||= {};
  p.w[season] = { g: group, th: p.th || 0, r: own ? members.indexOf(own) + 1 : 0, tr: own?.trophies ?? 0, aw: own?.aw ?? 0, al: own?.al ?? 0, dw: own?.dw ?? 0, dl: own?.dl ?? 0,
    o: me.o, d: me.d, ok: me.ok, ts: me.ts, ...(kind === 'final' ? { fin: 1 } : p.w[season]?.fin ? { fin: 1 } : {}) };
  if (kind === 'final') me.fin = 1;

  // every member of the group: remember the group, queue their logs, note their clans
  g.m = members.map(m => m.tag); g.ts = now();
  for (const m of members) {
    const q = (S.players[m.tag] ||= (c.newPlayers++, {}));
    q.n = m.name || q.n;
    if (m.clanTag) { q.c = m.clanTag; q.cn = m.clanName; noteClan(m.clanTag, m.clanName, 'group'); }
    if (season === cur()) { q.cg = [group, season]; if (g.l) q.l = g.l; }
    if (staleLog(q, season) && !q.lt?.[season]) enqueueLog('log', season, group, m.tag, g.l);
  }
  if (!p.th) wantTh(tag); // after the loop: this is where the player's clan tag is stored
  if (kind === 'final') { c.logFinal++; finalDone++; } else if (kind === 'refresh') c.logRefresh++; else c.log++;
  return true;
}

// Validate at pop time: earlier results often made the job unnecessary (e.g. a profile whose group is now known).
async function run(job) {
  if (job.t === 'profile') { if (!needsProfile(S.players[job.tag])) { c.skipped++; return true; } return doProfile(job.tag); }
  if (job.t === 'clan') {
    const cl = S.clans[job.tag];
    // a plain sweep job needs a clan that is due; a town hall job (hi) re-reads the clan even when it was scanned within the TTL, but only once per run
    const due = job.hi ? cl && !cl.gone && clanBackoffOk(cl) : needsClan(cl);
    if (!due || scannedRun.has(job.tag)) { c.skipped++; releaseTh(job.tag); return true; }
    return doClan(job.tag);
  }
  if (job.t === 'thfix') { const p = S.players[job.tag]; if (!p || p.th || p.x) { c.skipped++; return true; } return doThFix(job.tag); }
  if (job.t === 'locclans') return doLocClans(job.id);
  if (job.t === 'loclist') return doLocList();
  if (job.t === 'log') {
    const p = S.players[job.tag];
    if (job.kind === 'log' && p?.lt?.[job.season]) { c.skipped++; return true; }
    if (job.kind === 'refresh' && !staleLog(p, job.season)) { c.skipped++; return true; }
    return doLogs(job);
  }
  return true;
}

// ---------- startup ----------
function seed() {
  const pl = [...parseTags(env.SEED_PLAYERS), ...readTagFile('seeds/players.txt')];
  for (const t of pl) { const p = (S.players[t] ||= (c.newPlayers++, {})); p.sd = 1; }
  const cl = [...parseTags(env.SEED_CLANS), ...readTagFile('seeds/clans.txt')];
  for (const t of cl) S.clans[t] ||= (c.newClans++, { n: null, src: 'seed' });
  console.log(`seeds: ${pl.length} players, ${cl.length} clans`);
}

async function probeSeason() { // one profile call tells us the game's own ranked season id
  const cand = Object.entries(S.players).find(([, p]) => p.sd && !p.x) || Object.entries(S.players).find(([, p]) => !p.x);
  if (!cand) return;
  const res = await api(`/players/${enc(cand[0])}`);
  const cs = res?.currentLeagueSeasonId;
  if (cs) { S.meta.season = cs; S.meta.seasonSrc = 'game'; }
}

function buildQueues() {
  const season = cur();
  for (const tag in S.players) {   // for...in: Object.entries() would build millions of [tag, player] pairs
    const p = S.players[tag];
    if (p.x) continue;
    if (!p.th && !needsProfile(p)) wantTh(tag);  // left over from an earlier run: the clan scan (or, without a clan, a profile) fills the town hall in; a profile job does it anyway
    if (!thOk(p.th)) continue;
    if (p.cg && p.cg[1] === season) {
      if (!p.lt?.[season]) enqueueLog('log', season, p.cg[0], tag, p.l);
      else if (staleLog(p, season)) enqueueLog('refresh', season, p.cg[0], tag, p.l);
    } else enqueueProfile(tag);
  }
  // Clan sweep, best clans first: the more of a clan's players are already known to be ranked, the more ranked members it probably still hides.
  const known = {};
  for (const t in S.players) { const p = S.players[t]; if (p.c && !p.x) known[p.c] = (known[p.c] || 0) + 1; }
  const due = [];
  for (const tag in S.clans) if (needsClan(S.clans[tag])) due.push(tag);
  due.sort((a, b) => (known[b] || 0) - (known[a] || 0) || (S.clans[a].ts || 0) - (S.clans[b].ts || 0));
  for (const tag of due) { if (Q.clan.length >= QUEUE_CLANS) break; enqueueClan(tag); }

  if (DISCOVER_LOCATIONS) {
    if (S.meta.locTodo?.length) for (const id of S.meta.locTodo) Q.loc.push({ t: 'locclans', id });
    else if (!S.meta.locAt || now() - S.meta.locAt > CLAN_TTL_HOURS * 3600) Q.loc.push({ t: 'loclist' });
  }

  if (FINALIZE && S.meta.finalSeason !== prev()) { // last week's groups get one more read now that the week is complete
    for (const g of Object.values(S.groups)) {
      if (g.s !== prev()) continue;
      for (const t of g.m || []) { const w = S.players[t]?.w?.[prev()]; if (w && !w.fin) { enqueueLog('final', prev(), g.g, t, g.l); finalQueued++; } }
    }
    if (!finalQueued) S.meta.finalSeason = prev();
  }
  const n = m => [...m.values()].reduce((a, b) => a + b.length, 0);
  console.log(`queued: final ${n(Q.final)}, logs ${n(Q.log)}, profiles ${n(Q.profile)}, clans for town halls ${Q.clanHi.length}, clan sweep ${Q.clan.length}, town hall profile fallback ${n(Q.thfix)}, locations ${Q.loc.length}, refresh ${n(Q.refresh)}; finding share ${FIND_SHARE}; not queued (lane full) ${c.queueDropped}`);
}

// ---------- live progress (read by the GitHub Pages dashboard, docs/index.html) ----------
// With PROGRESS_FILE set, a small JSON snapshot is rewritten every 30 s; the workflow publishes it to the `crawl-progress` branch every minute.
const PROGRESS_FILE = env.PROGRESS_FILE || '';
const started = Date.now();
const callSamples = [[started, 0]];
const qn = m => [...m.values()].reduce((a, b) => a + b.length, 0);
function writeProgress(state = 'crawling') {
  if (!PROGRESS_FILE) return;
  try {
    const now = Date.now();
    callSamples.push([now, apiStats.calls]);
    while (callSamples.length > 3 && now - callSamples[0][0] > 90_000) callSamples.shift();
    const [t0, k0] = callSamples[0];
    const season = cur(), byLeague = {}, byTh = {};
    let withLogs = 0;
    for (const p of Object.values(S.players)) {
      byLeague[p.l || 'unknown'] = (byLeague[p.l || 'unknown'] || 0) + 1;
      const logged = !!p.lt?.[season]; if (logged) withLogs++;
      if (p.th) { const o = (byTh[p.th] ||= { n: 0, g: 0, l: 0 }); o.n++; if (p.cg?.[1] === season) o.g++; if (logged) o.l++; }
    }
    const wk = Object.values(S.groups).filter(g => g.s === season);
    writeJson(PROGRESS_FILE, {
      schema: 1, state, runId: env.GITHUB_RUN_ID || null, trigger: env.GITHUB_EVENT_NAME || 'local',
      startedAt: new Date(started).toISOString(), updatedAt: new Date(now).toISOString(),
      budgetMin: MAX_MINUTES, elapsedSec: Math.round((now - started) / 1000), season,
      calls: apiStats.calls, callsPerSec: now > t0 ? +((apiStats.calls - k0) / ((now - t0) / 1000)).toFixed(1) : 0,
      errors: Object.values(apiStats.errors).reduce((n, x) => n + x, 0),
      counts: { logs: c.log + c.logFinal + c.logRefresh, profiles: c.profile, clans: c.clan, fail: c.fail, newPlayers: c.newPlayers, newGroups: c.newGroups, newClans: c.newClans,
                thFromClans: c.thFromClans, thFetched: c.thFetched, unrankedSkipped: c.unrankedSkipped },
      totals: { players: Object.keys(S.players).length, clans: Object.keys(S.clans).length, groups: Object.keys(S.groups).length,
                weekGroups: wk.length, weekPlayersInGroups: wk.reduce((n, g) => n + g.m.length, 0), playersWithLogsThisWeek: withLogs },
      playersByLeague: byLeague, byTh, byThRun: thRun,
      remaining: { newLogs: qn(Q.log), finalLogs: qn(Q.final), profiles: qn(Q.profile), clans: Q.clanHi.length + Q.clan.length + Q.loc.length },
    });
  } catch (e) { console.warn('progress file not written:', e.message); }
}

function thTable() {
  const t = {};
  for (const p of Object.values(S.players)) {
    if (!p.th) continue;
    const o = (t[p.th] ||= { players: 0, thisWeekGroup: 0, thisWeekLogged: 0, weeksLogged: 0 });
    o.players++;
    if (p.cg?.[1] === cur()) o.thisWeekGroup++;
    if (p.w?.[cur()]) o.thisWeekLogged++;
    o.weeksLogged += Object.keys(p.w || {}).length;
  }
  return t;
}

function save(reason = '') {
  S.save();
  console.log(`saved${reason ? ' (' + reason + ')' : ''}: ${Object.keys(S.players).length} players, ${Object.keys(S.clans).length} clans, ${Object.keys(S.groups).length} groups, ${apiStats.calls} calls`);
}

async function main() {
  if (!process.env.COC_API_KEY && !process.env.COC_API_KEY_RANKED) { console.error('Missing COC_API_KEY (or COC_API_KEY_RANKED).'); process.exit(2); }
  const t0 = Date.now(), deadline = t0 + MAX_MINUTES * 60000;
  seed();
  if (!S.meta.season) { S.meta.season = seasonAt(now()); S.meta.seasonSrc = 'guess'; }
  await probeSeason();
  console.log(`town halls ${[...TARGET_THS].length === 30 ? 'ALL' : [...TARGET_THS].join(',')}; ranked season ${cur()}`);
  buildQueues();

  const timer = setInterval(() => save('autosave'), SAVE_EVERY_MS);
  const heapLimit = v8.getHeapStatistics().heap_size_limit; let hot = 0;
  const memTimer = setInterval(() => { // two checks in a row over the line (10 s), so a burst of not-yet-collected garbage does not end the run
    if (!MEM_STOP || stopping) return;
    const used = v8.getHeapStatistics().used_heap_size;
    hot = used > heapLimit * MEM_STOP ? hot + 1 : 0;
    if (hot >= 2) { memStop = stopping = true; console.warn(`heap ${Math.round(used / 1048576)} of ${Math.round(heapLimit / 1048576)} MB: stopping now so the state is saved before the process runs out of memory`); }
  }, 5000);
  writeProgress('crawling');
  const ticker = setInterval(() => writeProgress('crawling'), 30_000);
  let fatal = null, inflight = 0;
  const onSig = sig => { console.log(`${sig}: saving`); stopping = true; };
  process.on('SIGINT', () => onSig('SIGINT')); process.on('SIGTERM', () => onSig('SIGTERM'));

  async function worker() {
    while (!stopping && !fatal) {
      if (Date.now() > deadline || (MAX_CALLS && apiStats.calls >= MAX_CALLS)) break;
      const job = next();
      if (!job) { if (inflight === 0) break; await sleep(100); continue; }
      inflight++;
      try { await run(job); } catch (e) { fatal = e; } finally { inflight--; }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  clearInterval(timer); clearInterval(ticker); clearInterval(memTimer);

  const finished = !stopping && !fatal && !next();
  if (FINALIZE && finalQueued && finalDone === finalQueued && c.fail === 0) { S.meta.finalSeason = prev(); console.log(`week ${prev()} finalized`); }
  S.meta.lastRun = now();
  if (KEEP_WEEKS) { const dropped = S.pruneWeeks(KEEP_WEEKS); if (dropped.length) console.log(`pruned weeks: ${dropped.join(', ')}`); }
  save('end');
  const summary = { at: new Date().toISOString(), minutes: +((Date.now() - t0) / 60000).toFixed(1), season: cur(), finished, memStop, calls: apiStats.calls, errors: apiStats.errors,
    counters: c, thisRunByTownHall: thRun, townHalls: thTable() };
  writeJson(paths.lastRun, summary, true);
  writeProgress(fatal ? 'failed' : 'analyzing');
  console.log(JSON.stringify({ ...summary, townHalls: undefined, thisRunByTownHall: undefined, errors: apiStats.errors }, null, 2));
  if (fatal) { console.error(fatal.message || fatal); process.exit(1); }
}
main().catch(e => { console.error(e); process.exit(1); });
