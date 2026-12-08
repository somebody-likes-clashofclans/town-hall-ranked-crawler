// npm run stats : progress per town hall, from the saved state
import { Store } from './store.mjs';
import { readJson, paths, iso } from './lib.mjs';

const S = new Store();
const cur = S.meta.season;
const rows = {};
for (const p of Object.values(S.players)) {
  const k = p.th || 0;
  const r = (rows[k] ||= { players: 0, group: 0, logged: 0, weeks: 0, gone: 0 });
  r.players++; if (p.x) r.gone++;
  if (p.cg?.[1] === cur) r.group++;
  if (p.w?.[cur]) r.logged++;
  r.weeks += Object.keys(p.w || {}).length;
}
console.log(`ranked season ${cur} (${iso(cur)})   finalized: ${S.meta.finalSeason ? iso(S.meta.finalSeason) : '-'}`);
console.log(`players ${Object.keys(S.players).length}, clans ${Object.keys(S.clans).length}, groups ${Object.keys(S.groups).length}`);
console.log('TH   players  in-group  logged-this-week  player-weeks  gone');
for (const th of Object.keys(rows).map(Number).sort((a, b) => a - b)) {
  const r = rows[th];
  console.log(`${(th ? 'TH' + th : 'TH?').padEnd(4)} ${String(r.players).padStart(7)} ${String(r.group).padStart(9)} ${String(r.logged).padStart(17)} ${String(r.weeks).padStart(13)} ${String(r.gone).padStart(5)}`);
}
const last = readJson(paths.lastRun);
if (last) console.log(`last run ${last.at}: ${last.minutes} min, ${last.calls} calls, finished=${last.finished}`);
