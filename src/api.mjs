import { env, sleep } from './lib.mjs';

export const API_BASE = (env.COC_API_BASE || 'https://cocproxy.royaleapi.dev/v1').replace(/\/$/, '');
export const API_KEY = env.COC_API_KEY_RANKED || env.COC_API_KEY;
const MAX_RPS = Number(env.MAX_RPS ?? 20);

export const apiStats = { calls: 0, errors: {}, samples: {} };
let forbidden = 0, slot = 0;

async function throttle() { // spread requests evenly: at most MAX_RPS per second
  if (!MAX_RPS) return;
  const now = Date.now(); slot = Math.max(slot, now);
  const wait = slot - now; slot += 1000 / MAX_RPS;
  if (wait > 0) await sleep(wait);
}

// Hard time limit for a whole request (connect + headers + body): the abort timer is held on to, and the race returns even if the abort never reaches a stuck stream.
function timed(ms, fn) {
  const ctl = new AbortController(); let timer;
  const stop = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(new Error(`timed out after ${ms} ms`)); }, ms); });
  return Promise.race([fn(ctl.signal), stop]).finally(() => clearTimeout(timer));
}
async function noteErr(kind, res) {
  const k = `${kind}:${res.status}`;
  apiStats.errors[k] = (apiStats.errors[k] || 0) + 1;
  if (!apiStats.samples[k]) {
    let t = ''; try { t = (await timed(10000, () => res.text())).slice(0, 300); } catch {}
    apiStats.samples[k] = t; console.warn(`API ${k}: ${t}`);
  }
}

// Returns parsed JSON, null for 404 (gone), or undefined when it failed and should be retried in a later run.
export async function api(pathname) {
  const kind = pathname.split('/')[1].split('?')[0];
  for (let attempt = 0; attempt < 4; attempt++) {
    let res, body;
    await throttle();
    apiStats.calls++;
    try {
      ({ res, body } = await timed(30000, async signal => {
        const r = await fetch(API_BASE + pathname, { headers: { Authorization: `Bearer ${API_KEY}`, Accept: 'application/json' }, signal });
        return { res: r, body: r.status === 200 ? await r.json() : undefined };
      }));
    } catch {
      apiStats.errors[kind + ':network'] = (apiStats.errors[kind + ':network'] || 0) + 1;
      await sleep(Math.min(1000 * 2 ** attempt, 8000)); continue;
    }
    if (res.status === 200) return body;
    if (res.status === 404) return null;
    await noteErr(kind, res);
    if (res.status === 403) { // bad key / IP not whitelisted
      if (++forbidden > 20) throw new Error(`Too many 403s: check COC_API_KEY and that it allows the proxy IP 45.79.218.79. First message: ${apiStats.samples[kind + ':403'] || ''}`);
      await sleep(1000); continue;
    }
    if (res.status === 429 || res.status === 408 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Math.min(ra ? ra * 1000 : 1500 * 2 ** attempt, 15000)); continue;
    }
    return undefined; // other 4xx: retrying will not help
  }
  return undefined;
}
