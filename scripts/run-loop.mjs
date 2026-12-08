// npm run loop : crawl for RUN_MINUTES, break for BREAK_MINUTES, forever (Ctrl-C saves and stops).
import { spawn } from 'node:child_process';
import { env, sleep } from '../src/lib.mjs';

const RUN = Number(env.RUN_MINUTES ?? 30), BREAK = Number(env.BREAK_MINUTES ?? 30);
let child = null, stop = false;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop = true; child?.kill(s); });
while (!stop) {
  console.log(`--- crawl ${new Date().toISOString()} (${RUN} min)`);
  await new Promise(res => { child = spawn(process.execPath, ['src/crawl.mjs'], { stdio: 'inherit', env: { ...env, MAX_MINUTES: String(RUN) } }); child.on('exit', res); });
  if (stop) break;
  console.log(`--- break ${BREAK} min`);
  for (let i = 0; i < BREAK * 60 && !stop; i++) await sleep(1000);
}
