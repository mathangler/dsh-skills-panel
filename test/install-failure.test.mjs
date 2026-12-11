/**
 * dsh-skills-panel — what a failed archive download says, and what runs together.
 *
 * Two reports from real use:
 *
 *   1. `FAILED: codeload returned HTTP 404 for ref master` while installing a
 *      repository that was perfectly readable — `HEAD` answered 200 on the same
 *      machine. The message was the LAST attempt's, overwriting a network failure
 *      from the refs tried before it, and it named a branch the plugin never
 *      relies on. Three different problems were being reported as one.
 *   2. Installs ran one at a time: a single flag in the panel and a single queue
 *      in the host meant a second skill waited for the first download to finish.
 *
 * `node test/install-failure.test.mjs` exits non-zero on any failed verdict.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandlers } from '../lib/host-core.js';

let passed = 0;
const failed = [];
const check = (label, cond, detail) => {
  if (cond) { passed += 1; console.log('ok   ' + label); }
  else { failed.push(label); console.log('FAIL ' + label + (detail === undefined ? '' : '  ' + detail)); }
};

const cacheRoot = await mkdtemp(join(tmpdir(), 'dshsk-inst-'));

/** A ctx with a live agent, so install is not refused for the wrong reason. */
function makeCtx() {
  const agent = { id: 'agent', session: { header: { cwd: process.cwd() } } };
  return {
    get: (n) => (n === 'agents' ? { get: () => agent, list: () => [agent] } : undefined),
    skills: { list: async () => [], get: async () => undefined },
  };
}

/** A fetch stub: per-URL behaviour, and a record of what overlapped. */
function makeFetch(behave) {
  const live = { now: 0, peak: 0 };
  return {
    live,
    fetch: async (url) => {
      live.now += 1;
      live.peak = Math.max(live.peak, live.now);
      try {
        return await behave(String(url));
      } finally {
        live.now -= 1;
      }
    },
  };
}

const notFound = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) });

const settle = async (h, job) => {
  let cur = job;
  for (let i = 0; i < 600 && cur.state === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    cur = (await h.job({ id: cur.id })).job;
  }
  return cur;
};

// ── the message ─────────────────────────────────────────────────────────────
console.log('--- a repository GitHub does not have ---');
{
  const f = makeFetch(notFound);
  const h = createHandlers(makeCtx(), { cacheRoot, fetch: f.fetch, run: async () => ({ code: 0, out: '', err: '' }) });
  const started = await h.install({ source: 'nobody/nothing-here', skillId: 'x', target: 'global' });
  check('install is a job', started.ok === true && typeof started.job === 'object', JSON.stringify(started));
  const job = await settle(h, started.job);
  const err = String((job.result && job.result.error) || job.error || '');
  check('it says the repository is missing, not a branch', /no archive for nobody\/nothing-here/.test(err), err);
  check('and it does not name a branch', !/ref (master|main|HEAD)/.test(err), err);
}

console.log('\n--- the network drops out ---');
{
  let calls = 0;
  const f = makeFetch(async () => {
    calls += 1;
    if (calls <= 2) throw new Error('connection reset');
    return notFound();
  });
  const h = createHandlers(makeCtx(), { cacheRoot, fetch: f.fetch, run: async () => ({ code: 0, out: '', err: '' }) });
  const job = await settle(h, (await h.install({ source: 'acme/flaky', skillId: 'x', target: 'global' })).job);
  const err = String((job.result && job.result.error) || job.error || '');
  // This is the reported bug: a 404 seen later must not hide the network fault.
  check('a network failure is reported as the network', /This is the network/.test(err), err);
  check('and the 404 that followed does not replace it', !/^GitHub has no archive/.test(err), err);
  check('a transient failure is retried before being believed', calls >= 3, String(calls));
}

console.log('\n--- several installs at once ---');
{
  // Every archive fetch takes a moment, so overlap is measurable.
  const f = makeFetch(async (url) => {
    await new Promise((r) => setTimeout(r, 60));
    return notFound();
  });
  const h = createHandlers(makeCtx(), { cacheRoot, fetch: f.fetch, run: async () => ({ code: 0, out: '', err: '' }) });
  const a = await h.install({ source: 'acme/one-repo', skillId: 'a', target: 'global' });
  const b = await h.install({ source: 'acme/two-repo', skillId: 'b', target: 'global' });
  check('both are jobs, answered before either finishes',
    a.ok === true && b.ok === true && a.job.id !== b.job.id);
  const runningAtStart = (await h.jobs({})).jobs.filter((j) => j.state === 'running').length;
  check('two installs of different repositories run together', runningAtStart === 2, String(runningAtStart));
  await settle(h, a.job);
  await settle(h, b.job);
  check('different repositories overlap', f.live.peak >= 2, 'peak ' + f.live.peak);

  const f2 = makeFetch(async () => {
    await new Promise((r) => setTimeout(r, 60));
    return notFound();
  });
  const h2 = createHandlers(makeCtx(), { cacheRoot, fetch: f2.fetch, run: async () => ({ code: 0, out: '', err: '' }) });
  const c = await h2.install({ source: 'acme/same-repo', skillId: 'c', target: 'global' });
  const d = await h2.install({ source: 'acme/same-repo', skillId: 'd', target: 'global' });
  await settle(h2, c.job);
  await settle(h2, d.job);
  check('the same repository takes turns rather than racing', f2.live.peak === 1, 'peak ' + f2.live.peak);
}

console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — failures are attributed, and installs of different repositories overlap.');
