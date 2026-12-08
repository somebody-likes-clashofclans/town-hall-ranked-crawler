// npm run seed -- #TAG #TAG2          add player seeds
// npm run seed -- --clan #CLAN #CLAN2   add clan seeds
// Seeds are written to seeds/players.txt / seeds/clans.txt (committed), and are also remembered in the saved state once crawled.
import fs from 'node:fs';
import { norm, readTagFile, parseTags } from './lib.mjs';

const args = process.argv.slice(2);
const clan = args.includes('--clan');
const tags = parseTags(args.filter(a => a !== '--clan').join(' '));
if (!tags.length) { console.log('usage: npm run seed -- [--clan] #TAG [#TAG ...]'); process.exit(1); }
const file = clan ? 'seeds/clans.txt' : 'seeds/players.txt';
const have = new Set(readTagFile(file));
const add = tags.map(norm).filter(t => !have.has(t));
fs.mkdirSync('seeds', { recursive: true });
if (add.length) fs.appendFileSync(file, add.join('\n') + '\n');
console.log(`${file}: +${add.length} (${tags.length - add.length} already there)`);
