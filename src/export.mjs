// npm run export -- [--season <id|latest|all>] [--th 12] [--ndjson]
// One row per player-week (every ranked week we logged), written to data/export/<season|all>/ as ONE FILE PER TOWN HALL:
//   players-th19.csv            (players-th0.csv = town hall still unknown)
//   players-th19-p1.csv, -p2.csv ...   when a town hall grows past EXPORT_PART_MB (default 40) it is split into parts, each with its own header line
//   index.json                  { season, rows, files: [{ file, th, part, rows, bytes }] }  <- read this, the file names change when a town hall gets split
// Why: GitHub refuses any file over 100 MB, and a single players.csv for every town hall passed that (101 MB at 725k players), which made the
// publish step fail and threw the whole crawl away. Every file written here stays far below the limit, however many players there are.
// The target folder is emptied first, so a players.csv left over from the old layout is never published again.
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.mjs';
import { env, paths, iso } from './lib.mjs';

const argv = process.argv.slice(2);
const arg = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
const S = new Store();
const season = arg('season') || 'all';
const thFilter = arg('th') ? Number(arg('th')) : null;
const want = season === 'latest' ? String(S.meta.season) : season;
const PART_BYTES = Math.max(1024, Number(env.EXPORT_PART_MB ?? 40) * 1024 * 1024);
const q = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

const head = ['season', 'week_start', 'tag', 'name', 'th', 'league', 'clan_tag', 'clan', 'group', 'rank', 'trophies', 'att_wins', 'att_losses', 'def_wins', 'def_losses',
  'attacks', 'a3', 'a2', 'a1', 'a0', 'att_destr_sum', 'att_trophies', 'defenses', 'd3', 'd2', 'd1', 'd0', 'def_destr_sum', 'def_trophies', 'log_complete', 'final'];
const byTh = new Map(), ndByTh = new Map();   // town hall -> lines
const add = (m, th, line) => { let a = m.get(th); if (!a) m.set(th, a = []); a.push(line); };
let total = 0;
for (const [tag, p] of Object.entries(S.players)) {
  if (thFilter && p.th !== thFilter) continue;
  for (const [s, w] of Object.entries(p.w || {})) {
    if (want !== 'all' && s !== want) continue;
    const o = w.o || [], d = w.d || [], th = w.th || p.th || 0;
    add(byTh, th, [s, iso(+s), tag, p.n, th || '', p.l, p.c, p.cn, w.g, w.r, w.tr, w.aw, w.al, w.dw, w.dl, ...[0, 1, 2, 3, 4, 5, 6].map(i => o[i] ?? ''), ...[0, 1, 2, 3, 4, 5, 6].map(i => d[i] ?? ''), w.ok ?? '', w.fin ?? 0].map(q).join(','));
    if (argv.includes('--ndjson')) add(ndByTh, th, JSON.stringify({ season: +s, tag, name: p.n, th, league: p.l, clan: p.c, ...w }));
    total++;
  }
}

const dir = paths.exportDir(want);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

// Writes the lines of one town hall as one file, or as several parts of at most PART_BYTES each.
function writeSharded(base, ext, header, lines) {
  const parts = []; let cur = [], bytes = 0;
  const headBytes = header ? Buffer.byteLength(header) + 1 : 0;
  const flush = () => { if (cur.length) { parts.push({ lines: cur, bytes }); cur = []; bytes = 0; } };
  for (const line of lines) {
    const n = Buffer.byteLength(line) + 1;
    if (cur.length && headBytes + bytes + n > PART_BYTES) flush();
    if (!cur.length) bytes = 0;
    cur.push(line); bytes += n;
  }
  flush();
  return parts.map((part, i) => {
    const file = parts.length === 1 ? `${base}${ext}` : `${base}-p${i + 1}${ext}`;
    fs.writeFileSync(path.join(dir, file), (header ? header + '\n' : '') + part.lines.join('\n') + '\n');
    return { file, part: i + 1, rows: part.lines.length, bytes: headBytes + part.bytes };
  });
}

const files = [];
for (const th of [...byTh.keys()].sort((a, b) => a - b)) {
  for (const f of writeSharded(`players-th${th}`, '.csv', head.join(','), byTh.get(th))) files.push({ th, ...f });
}
for (const th of [...ndByTh.keys()].sort((a, b) => a - b)) writeSharded(`players-th${th}`, '.ndjson', '', ndByTh.get(th));
fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ season: want, generatedAt: new Date().toISOString(), columns: head, rows: total, files }, null, 1));
const big = Math.max(0, ...files.map(f => f.bytes));
console.log(`${total} player-weeks -> ${dir}/players-th*.csv (${files.length} file${files.length === 1 ? '' : 's'}, largest ${(big / 1048576).toFixed(1)} MB, index.json)`);
