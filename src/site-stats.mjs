// npm run site-stats : the numbers behind docs/index.html (the GitHub Pages dashboard)
//   data/stats/current.json                    { season, generatedAt }   pointer to the newest analyzed week
//   data/stats/<season>/summary.json           { generatedAt, scopes: { all, th18, th17, ... } }   totals, rates and star split per scope
//   data/stats/<season>/meta.json              { season, generatedAt, groups, players, final, minAtt, minDef }
//   data/stats/<season>/scopes/<scope>.json    { lgMix: [...], tops: { attack, most3, stars, defense, zero, offtr, deftr, trophies } }
// Scopes: `all` plus one per town hall. Reads weeks/<season>/groups/*.json.gz; this week and last week are analyzed.
// MIN_ATT / MIN_DEF (default 5) = minimum attacks / defenses to appear in the rate based lists, TOP_N (default 15) = rows per list.
import fs from 'node:fs';
import path from 'node:path';
import { env, readGz, readJson, writeJson, paths, DATA_DIR, SEASON_SECONDS } from './lib.mjs';

const MIN_ATT = Number(env.MIN_ATT ?? 5), MIN_DEF = Number(env.MIN_DEF ?? 5), TOP = Number(env.TOP_N ?? 15);
const STATS = path.join(DATA_DIR, 'stats');
const meta0 = readJson(paths.meta, {});
const cur = meta0.season;
if (!cur) { console.log('site-stats: no ranked season in the state yet, nothing to do'); process.exit(0); }

const wilson = (k, n) => { if (!n) return 0; const z = 1.96, p = k / n; return (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n); };
const sum = (a, f) => { let s = 0; for (const x of a) s += f(x); return s; };
const pct = (a, b) => (b ? (100 * a) / b : 0);

function load(season) {
  const dir = path.join(paths.weekDir(season), 'groups');
  if (!fs.existsSync(dir)) return null;
  const rows = []; let groups = 0;
  for (const f of fs.readdirSync(dir)) {
    const g = readGz(path.join(dir, f)); if (!g) continue;
    groups++;
    for (const [tag, r] of Object.entries(g.p || {})) {
      if (!r.o) continue;                                   // member of the group whose own log was never read
      const o = r.o, d = r.d || [0, 0, 0, 0, 0, 0, 0];      // [n, 3*, 2*, 1*, 0*, sum destruction %, sum trophies]
      rows.push({ tag, name: r.n || '', clan: r.cn || '', th: r.th || 0, lg: r.l || null,
        la: o[0], s3: o[1], s2: o[2], s1: o[3], s0: o[4], ds: o[5], ot: o[6],
        dn: d[0], d3: d[1], d2: d[2], d1: d[3], d0: d[4], dds: d[5], dt: d[6], tr: r.tr || 0 });
    }
  }
  return { rows, groups };
}

const pick = r => ({ tag: r.tag, name: r.name, clan: r.clan, th: r.th, lg: r.lg, la: r.la, s3: r.s3, dz: r.d0, ot: r.ot, dt: r.dt, tr: r.tr });
const top = (rs, keep, cmp) => rs.filter(keep).sort(cmp).slice(0, TOP).map(pick);
function tops(rs) {
  const A = r => r.la >= MIN_ATT, D = r => r.dn >= MIN_DEF;
  const atkStars = r => (3 * r.s3 + 2 * r.s2 + r.s1) / r.la, defStars = r => (3 * r.d3 + 2 * r.d2 + r.d1) / r.dn;
  return {
    attack: top(rs, A, (a, b) => wilson(b.s3, b.la) - wilson(a.s3, a.la) || b.la - a.la),   // Wilson lower bound: small samples do not win
    most3: top(rs, r => r.s3 > 0, (a, b) => b.s3 - a.s3 || a.la - b.la),
    stars: top(rs, A, (a, b) => atkStars(b) - atkStars(a) || b.la - a.la),
    defense: top(rs, D, (a, b) => defStars(a) - defStars(b) || b.dn - a.dn),
    zero: top(rs, r => r.d0 > 0, (a, b) => b.d0 - a.d0 || a.dn - b.dn),
    offtr: top(rs, r => r.ot > 0, (a, b) => b.ot - a.ot),
    deftr: top(rs, r => r.dt > 0, (a, b) => b.dt - a.dt),
    trophies: top(rs, r => r.tr > 0, (a, b) => b.tr - a.tr),
  };
}
function totals(rs) {
  const att = sum(rs, r => r.la), def = sum(rs, r => r.dn);
  const s = [sum(rs, r => r.s0), sum(rs, r => r.s1), sum(rs, r => r.s2), sum(rs, r => r.s3)]; // indexed by stars
  return { tracked: rs.length, active: rs.filter(r => r.la > 0).length, att, def, astars: s,
    rates: { avg3: pct(s[3], att), avgStars: att ? (s[1] + 2 * s[2] + 3 * s[3]) / att : 0, avgDestruction: att ? sum(rs, r => r.ds) / att : 0,
      def3: pct(sum(rs, r => r.d3), def), def0: pct(sum(rs, r => r.d0), def) } };
}
function lgMix(rs) {
  const m = {};
  for (const r of rs) { const o = (m[r.lg || 'unranked'] ||= { lg: r.lg || 'unranked', n: 0, la: 0, s3: 0, st: 0 }); o.n++; o.la += r.la; o.s3 += r.s3; o.st += 3 * r.s3 + 2 * r.s2 + r.s1; }
  return Object.values(m).sort((a, b) => b.n - a.n).map(o => ({ ...o, share: pct(o.n, rs.length) }));
}

function analyze(season) {
  const d = load(season);
  if (!d || !d.groups) return null;
  const byTh = {};
  for (const r of d.rows) (byTh[r.th] ||= []).push(r);
  const scopes = { all: d.rows };
  for (const th of Object.keys(byTh).map(Number).filter(Boolean)) scopes['th' + th] = byTh[th];
  const dir = path.join(STATS, String(season)), now = new Date().toISOString();
  fs.rmSync(path.join(dir, 'scopes'), { recursive: true, force: true });
  const summary = { generatedAt: now, scopes: {} };
  for (const [k, rs] of Object.entries(scopes)) {
    summary.scopes[k] = totals(rs);
    writeJson(path.join(dir, 'scopes', k + '.json'), { lgMix: lgMix(rs), tops: tops(rs) });
  }
  writeJson(path.join(dir, 'summary.json'), summary);
  writeJson(path.join(dir, 'meta.json'), { season, generatedAt: now, groups: d.groups, players: d.rows.length, final: meta0.finalSeason === season, minAtt: MIN_ATT, minDef: MIN_DEF });
  console.log(`site-stats ${season}: ${d.groups} groups, ${d.rows.length} players with a log, ${Object.keys(scopes).length} scopes`);
  return now;
}

let pointer = null;
for (const season of [cur, cur - SEASON_SECONDS]) {
  const at = analyze(season);
  if (at && !pointer) pointer = { season, generatedAt: at };
}
if (pointer) writeJson(path.join(STATS, 'current.json'), pointer);
else console.log('site-stats: no group files yet');
