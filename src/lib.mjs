import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const env = process.env;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const nowSec = () => Math.floor(Date.now() / 1000);

// "##RUYJGJ9Q", " ruyjgj9q " -> "#RUYJGJ9Q"  (CoC tags never contain the letter O: it is always a zero)
export const norm = t => '#' + String(t).trim().replace(/^#+/, '').toUpperCase().replace(/O/g, '0');
export const enc = t => encodeURIComponent(t);

// A ranked season id is the unix time (seconds) at which the ranked week started. Weeks run Monday 05:00 UTC -> Monday 05:00 UTC.
export const SEASON_SECONDS = 7 * 86400;
export const SEASON_ANCHOR = Number(env.SEASON_ANCHOR || Date.UTC(2026, 10, 30, 5, 0, 0) / 1000); // a known Monday 05:00 UTC; only a fallback, the game's own id wins
export const seasonAt = t => SEASON_ANCHOR + Math.floor((t - SEASON_ANCHOR) / SEASON_SECONDS) * SEASON_SECONDS;

// ---------- town halls ----------
export const TH_MIN = 1, TH_MAX = 30;
// TARGET_THS: 'ALL' | '7-18' | '9,10,12-14'  ->  Set of town hall levels that are crawled
export function parseThs(s) {
  const out = new Set();
  const spec = String(s ?? 'ALL').trim();
  if (!spec || /^all$/i.test(spec)) { for (let i = TH_MIN; i <= TH_MAX; i++) out.add(i); return out; }
  for (const part of spec.split(/[\s,;]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) continue;
    const a = +m[1], b = m[2] ? +m[2] : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
  }
  return out;
}

// ---------- league names ----------
// The API reports the ranked league as leagueTier (newer) and/or league (older field).
export const leagueOf = p => p?.leagueTier || p?.league || null;
// Tier code for ANY league: Legend I/II/III -> 'L1'|'L2'|'L3'; every other league -> its name as a slug without the word "league"
// ("Electro League 32" -> 'electro-32'); no league at all -> 'unranked'.
export function leagueCode(lg) {
  if (!lg) return 'unranked';
  const name = String(lg.name || '').trim().toLowerCase();
  const m = /^legend(?:\s+league)?\s*(iii|ii|i|3|2|1)$/.exec(name);
  if (m) return { i: 'L1', 1: 'L1', ii: 'L2', 2: 'L2', iii: 'L3', 3: 'L3' }[m[1]];
  const slug = name.replace(/\bleague\b/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'unranked';
}

// ---------- json / gz json ----------
export function readGz(file, fallback = null) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch { return fallback; }
}
export function writeGz(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(obj), { level: 6 }));
  fs.renameSync(tmp, file);
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, obj, pretty = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, pretty ? 2 : 0));
}

// ---------- sharded players state ----------
// The player map is split across PLAYER_SHARDS files by a stable hash of the tag so no file nears GitHub's 100 MB push limit.
export const PLAYER_SHARDS = Number(env.PLAYER_SHARDS || 64);
const shardOf = (tag, n) => { let h = 2166136261; for (let i = 0; i < tag.length; i++) { h ^= tag.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % n; };
export function readPlayers() {
  const out = {};
  if (fs.existsSync(paths.playersDir)) {
    for (const f of fs.readdirSync(paths.playersDir).filter(f => /^\d+\.json\.gz$/.test(f)).sort()) Object.assign(out, readGz(path.join(paths.playersDir, f), {}));
  }
  return out;
}
export function writePlayers(players) {
  const parts = Array.from({ length: PLAYER_SHARDS }, () => ({}));
  for (const tag in players) parts[shardOf(tag, PLAYER_SHARDS)][tag] = players[tag]; // for...in: Object.entries() builds millions of pairs at save time
  fs.mkdirSync(paths.playersDir, { recursive: true });
  const keep = new Set();
  parts.forEach((part, i) => { const name = String(i).padStart(2, '0') + '.json.gz'; keep.add(name); writeGz(path.join(paths.playersDir, name), part); });
  for (const f of fs.readdirSync(paths.playersDir)) if (!keep.has(f)) fs.rmSync(path.join(paths.playersDir, f), { force: true });
}

// ---------- tag files ----------
// One tag per line; anything after the first whitespace is a comment; lines starting with "# " are comments.
export function readTagFile(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^#\s/.test(line) || line === '#') continue;
    const tok = line.split(/\s+/)[0];
    if (/^#*[0-9A-Za-z]{4,}$/.test(tok)) out.push(norm(tok));
  }
  return out;
}
export const parseTags = s => String(s || '').split(/[\s,;]+/).filter(t => /^#*[0-9A-Za-z]{4,}$/.test(t)).map(norm);

// ---------- layout ----------
export const DATA_DIR = env.DATA_DIR || 'data';
export const paths = {
  playersDir: path.join(DATA_DIR, 'state', 'players'),
  clans: path.join(DATA_DIR, 'state', 'clans.json.gz'),
  groups: path.join(DATA_DIR, 'state', 'groups.json.gz'),
  meta: path.join(DATA_DIR, 'state', 'meta.json'),
  lastRun: path.join(DATA_DIR, 'state', 'last-run.json'),
  weeksDir: path.join(DATA_DIR, 'weeks'),
  weekDir: season => path.join(DATA_DIR, 'weeks', String(season)),
  groupFile: (season, group) => path.join(DATA_DIR, 'weeks', String(season), 'groups', group.replace('#', '') + '.json.gz'),
  exportDir: season => path.join(DATA_DIR, 'export', String(season)),
};

export const iso = s => (s ? new Date(s * 1000).toISOString().replace('.000Z', 'Z') : '');
