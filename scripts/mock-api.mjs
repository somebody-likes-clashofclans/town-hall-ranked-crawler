// Tiny fake Clash of Clans API for offline tests: 400 players over 40 clans, town halls 5-17, ranked groups of 10 (mixed clans).
import http from 'node:http';
import { seasonAt, nowSec } from '../src/lib.mjs';

const PORT = Number(process.env.MOCK_PORT || 8787);
const SEASON = seasonAt(nowSec()) + Number(process.env.MOCK_SHIFT_WEEKS || 0) * 7 * 86400;
const N = 400;
const pad = (n, w) => String(n).padStart(w, '0');
const ptag = i => '#8' + pad(i, 4), ctag = j => '#9' + pad(j, 3), gtag = g => '#GR' + pad(g, 3);
const th = i => 5 + (i % 13);
const clanOf = i => Math.floor(i / 10), groupOf = i => i % 40;
const idx = t => Number(String(t).replace(/^#8/, ''));
const league = i => ({ name: th(i) >= 13 ? 'Electro League 32' : 'Gold League 14' });

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const p = decodeURIComponent(u.pathname).replace(/^\/v1/, '');
  const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  let m;
  if (p === '/locations') return send(200, { items: [{ id: 32000007, isCountry: true }, { id: 32000008, isCountry: false }] });
  if ((m = /^\/locations\/(\d+)\/rankings\/clans$/.exec(p))) return send(200, { items: Array.from({ length: 5 }, (_, j) => ({ tag: ctag(j), name: 'Clan ' + j })) });
  if ((m = /^\/clans\/(.+)\/members$/.exec(p))) {
    const j = Number(m[1].replace(/^#9/, '')); if (!(j >= 0 && j < 40)) return send(404, { reason: 'notFound' });
    return send(200, { items: Array.from({ length: 10 }, (_, k) => { const i = j * 10 + k; return { tag: ptag(i), name: 'P' + i, townHallLevel: th(i), leagueTier: league(i) }; }) });
  }
  if ((m = /^\/players\/(.+)$/.exec(p))) {
    const i = idx(m[1]); if (!(i >= 0 && i < N)) return send(404, { reason: 'notFound' });
    return send(200, { tag: ptag(i), name: 'P' + i, townHallLevel: th(i), leagueTier: league(i), clan: { tag: ctag(clanOf(i)), name: 'Clan ' + clanOf(i) },
      currentLeagueSeasonId: SEASON, currentLeagueGroupTag: gtag(groupOf(i)) });
  }
  if ((m = /^\/leaguegroup\/(.+?)\/(\d+)$/.exec(p))) {
    const g = Number(m[1].replace(/^#GR/, '')); const me = idx(u.searchParams.get('playerTag') || '');
    const members = []; for (let i = g; i < N; i += 40) members.push(i);
    const att = n => Array.from({ length: 6 }, (_, k) => ({ opponentPlayerTag: ptag((n + k + 1) % N), stars: (n + k) % 4, destructionPercentage: 40 + ((n * 7 + k * 13) % 60), trophies: 10 + k, creationTime: new Date().toISOString() }));
    const def = n => Array.from({ length: 4 }, (_, k) => ({ opponentPlayerTag: ptag((n + k + 2) % N), stars: (n + k + 1) % 4, destructionPercentage: 30 + ((n * 5 + k * 11) % 70), trophies: 8 + k, creationTime: new Date().toISOString() }));
    return send(200, {
      members: members.map(i => ({ playerTag: ptag(i), playerName: 'P' + i, clanTag: ctag(clanOf(i)), clanName: 'Clan ' + clanOf(i), leagueTrophies: 500 + i, attackWinCount: 6, attackLoseCount: 0, defenseWinCount: 1, defenseLoseCount: 3 })),
      attackLogs: members.includes(me) ? att(me) : [], defenseLogs: members.includes(me) ? def(me) : [],
    });
  }
  send(404, { reason: 'notFound' });
});
srv.listen(PORT, () => console.log(`mock CoC API on :${PORT}`));
