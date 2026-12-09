// Publishes the crawler's live progress snapshot (PROGRESS_FILE, default progress.json) to the single-file orphan branch `crawl-progress`,
// where the GitHub Pages dashboard (docs/index.html) reads it. Force-pushed every time, so the branch never grows.
//
//   node scripts/publish-progress.mjs [state]      state = crawling | analyzing | idle | failed  (overrides the file's state)
//
// Needs GITHUB_REPOSITORY + GITHUB_TOKEN (set by Actions). PROGRESS_REMOTE overrides the push URL (used for local tests).
// Never fails the workflow: errors are logged and swallowed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const file = process.env.PROGRESS_FILE || 'progress.json';
const state = process.argv[2] || process.env.STATE || '';
const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
const remote = process.env.PROGRESS_REMOTE || (repo && token ? `https://x-access-token:${token}@github.com/${repo}.git` : '');
if (!remote) { console.log('publish-progress: GITHUB_REPOSITORY / GITHUB_TOKEN missing, nothing published'); process.exit(0); }

let p = {};
try { p = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first publish of a run that has no snapshot yet */ }
const now = new Date().toISOString();
if (state) p.state = state;
if (!p.state) p.state = 'crawling';
p.publishedAt = now;
if (p.state === 'idle') p.finishedAt = now;
if (p.state !== 'crawling') fs.writeFileSync(file, JSON.stringify(p)); // keep the local copy in step so later publishes agree

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-'));
try {
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify(p));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'crawl-progress');
  git('config', 'user.name', 'crawler'); git('config', 'user.email', 'crawler@users.noreply.github.com');
  git('add', 'progress.json');
  git('commit', '-q', '-m', `progress ${p.state} ${now}`);
  git('push', '-q', '--force', remote, 'crawl-progress');
  console.log(`publish-progress: ${p.state} (${p.counts?.logs ?? 0} logs, ${p.totals?.players ?? 0} players)`);
} catch (e) {
  console.warn('publish-progress failed:', String(e.message || e).split(token || '\u0000').join('***').split('\n')[0]);
}
process.exit(0);
