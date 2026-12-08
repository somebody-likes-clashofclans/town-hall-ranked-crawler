// npm run export -- [--season <id|latest|all>] [--th 12] [--ndjson]
// players.csv : one row per player-week (every ranked week we logged), data/export/<season|all>/
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.mjs';
import { paths, iso } from './lib.mjs';

const argv = process.argv.slice(2);
const arg = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
const S = new Store();
const season = arg('season') || 'all';
const thFilter = arg('th') ? Number(arg('th')) : null;
const want = season === 'latest' ? String(S.meta.season) : season;
const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

const head = ['season', 'week_start', 'tag', 'name', 'th', 'league', 'clan_tag', 'clan', 'group', 'rank', 'trophies', 'att_wins', 'att_losses', 'def_wins', 'def_losses',
  'attacks', 'a3', 'a2', 'a1', 'a0', 'att_destr_sum', 'att_trophies', 'defenses', 'd3', 'd2', 'd1', 'd0', 'def_destr_sum', 'def_trophies', 'log_complete', 'final'];
const rows = [], nd = [];
for (const [tag, p] of Object.entries(S.players)) {
  if (thFilter && p.th !== thFilter) continue;
  for (const [s, w] of Object.entries(p.w || {})) {
    if (want !== 'all' && s !== want) continue;
    const o = w.o || [], d = w.d || [];
    rows.push([s, iso(+s), tag, p.n, w.th || p.th, p.l, p.c, p.cn, w.g, w.r, w.tr, w.aw, w.al, w.dw, w.dl, ...[0, 1, 2, 3, 4, 5, 6].map(i => o[i] ?? ''), ...[0, 1, 2, 3, 4, 5, 6].map(i => d[i] ?? ''), w.ok ?? '', w.fin ?? 0].map(q).join(','));
    if (argv.includes('--ndjson')) nd.push(JSON.stringify({ season: +s, tag, name: p.n, th: w.th || p.th, league: p.l, clan: p.c, ...w }));
  }
}
const dir = paths.exportDir(want);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'players.csv'), [head.join(','), ...rows].join('\n') + '\n');
if (nd.length) fs.writeFileSync(path.join(dir, 'players.ndjson'), nd.join('\n') + '\n');
console.log(`${rows.length} player-weeks -> ${dir}/players.csv${nd.length ? ' (+ players.ndjson)' : ''}`);
