/**
 * The 0.4 seam: background jobs live in the host's ctx.jobs registry, and the
 * panel's SSE stream replays current state and pushes progress and settlement.
 * Runs the real handlers against a fake native registry and a fake response.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandlers } from '../lib/host-core.js';

let passed = 0;
const failed = [];
const check = (name, ok, detail) => {
  if (ok) { passed += 1; console.log('ok   ' + name); }
  else { failed.push(name); console.error('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail)); }
};

const cacheRoot = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-jobs-'));
const emitted = [];
const registry = {
  jobs: new Map(),
  seq: 0,
  start(spec) {
    const id = spec.kind + '-t' + (++this.seq);
    const rec = { id, kind: spec.kind, status: 'running', progress: undefined, startedAt: Date.now(), finishedAt: undefined };
    this.jobs.set(id, rec);
    emitted.push({ type: 'started', spec });
    const handle = {
      id,
      updateProgress(line) { rec.progress = line; emitted.push({ type: 'progress', id, line }); },
      append() {},
    };
    const hooks = spec.run(handle);
    Promise.resolve(hooks.done).then((outcome) => {
      rec.status = outcome.status;
      rec.finishedAt = Date.now();
      rec.progress = undefined;
      rec.detail = outcome.detail;
      emitted.push({ type: 'settled', id, outcome });
    });
    return id;
  },
  get(id) {
    const rec = this.jobs.get(id);
    if (!rec) throw new Error('no such job: ' + id);
    return { id: rec.id, kind: rec.kind, status: rec.status, progress: rec.progress, startedAt: rec.startedAt, finishedAt: rec.finishedAt };
  },
  list() { return [...this.jobs.values()].map((r) => this.get(r.id)); },
  remove(id) { if (!this.jobs.delete(id)) throw new Error('no such job'); },
  kill() { return 'requested'; },
};

const changeListeners = [];
const ctx = {
  get(name) {
    if (name === 'jobs') return registry;
    if (name === 'skills') return { list: async () => [], snapshot: async () => ({ skills: [], complete: true }) };
    if (name === 'agents') return { list: () => [] };
    return undefined;
  },
  on(event, fn) { if (event === 'skills/change') changeListeners.push(fn); return () => {}; },
  effect(fn) { fn(); },
};
const handlers = createHandlers(ctx, {
  cacheRoot,
  fetch: async () => { throw new Error('offline in test'); },
  run: async () => ({ code: 1, out: '', err: 'offline' }),
});
// ── an install job lands in the native registry ─────────────────────────────
const started = await handlers.install({ source: 'acme/demo', skillId: 'demo-skill', projectPath: '' });
check('install returns a running job snapshot', started.ok === true && started.job.state === 'running', JSON.stringify(started).slice(0, 160));
check('its id comes from the native registry', started.job && started.job.id === 'skills-install-t1', started.job && started.job.id);
check('the registry was asked to start skills-install', emitted.some((e) => e.type === 'started' && e.spec.kind === 'skills-install' && e.spec.label === 'demo-skill'));
check('the wire key is source/skillId for the panel row', started.job && started.job.key === 'acme/demo/demo-skill', started.job && started.job.key);
const scoped = await handlers.install({ source: 'acme/demo', skillId: 'scoped-skill', projectPath: 'C:\\demo-project' });
check('a job snapshot carries the project scope it was started for',
  scoped.ok === true && scoped.job.projectPath === 'C:\\demo-project', JSON.stringify(scoped).slice(0, 180));

// Let the async task finish and the native done promise settle.
const settle = async (id) => {
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 20));
    if (registry.get(id).status !== 'running') return;
  }
};
await settle('skills-install-t1');
await settle(scoped.job.id);
const nativeRec = registry.get('skills-install-t1');
const after = await handlers.job({ id: 'skills-install-t1' });
check('the native record settled', nativeRec.status === 'completed' || nativeRec.status === 'failed', nativeRec ? nativeRec.status : 'none');
check('the panel snapshot reports done with the structured result', after.ok && after.job.state === 'done' && after.job.result && after.job.result.ok === false,
  JSON.stringify(after && after.job && { state: after.job.state, result: after.job.result }));
check('the list endpoint reads the native jobs', (await handlers.jobs()).jobs.some((j) => j.id === 'skills-install-t1'));

// ── SSE: openEvents replays state, then broadcasts changes ─────────────────
function fakeStream() {
  const chunks = [];
  const handlersOn = {};
  return {
    res: {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      flushHeaders() {},
      write(chunk) { chunks.push(String(chunk)); return true; },
      on(ev, fn) { (handlersOn['res:' + ev] = handlersOn['res:' + ev] || []).push(fn); },
      end() {},
    },
    req: { on(ev, fn) { (handlersOn['req:' + ev] = handlersOn['req:' + ev] || []).push(fn); } },
    chunks,
    close() { (handlersOn['res:close'] || []).forEach((fn) => fn()); },
  };
}
const stream = fakeStream();
handlers.openEvents(stream.req, stream.res);
const initial = stream.chunks.join('');
check('openEvents sets the event-stream content type', stream.res.headers['content-type'] === 'text/event-stream; charset=utf-8');
check('the stream replays the catalog revision', initial.includes('event: catalog') && initial.includes('"revision"'));
check('the stream replays the job snapshots', initial.includes('event: job') && initial.includes('skills-install-t1'));

changeListeners.forEach((fn) => fn());
check('a skills/change broadcasts a catalog frame with the new revision',
  stream.chunks.join('').includes('event: catalog\ndata: {"revision":1}'), stream.chunks.join('').slice(-200));

const second = await handlers.install({ source: 'acme/demo', skillId: 'second-skill', projectPath: '' });
await settle(second.job.id);
// The registry's terminal state flips in its own `.then`; the plugin announces
// the settlement one macrotask later (`notifyJobSoon`), so let that timer fire
// before reading the stream — otherwise this check races the broadcast.
await new Promise((r) => setTimeout(r, 30));
const frames = stream.chunks.join('');
check('a running job pushes job frames', frames.includes(second.job.id) && frames.includes('event: job'));
check('and its settlement reaches the stream', frames.includes('"state":"done"') || frames.includes('"state":"failed"'), frames.slice(-300));
stream.close();

console.log('\nOK: ' + passed + ' checks — native ctx.jobs and the SSE stream.');
rmSync(cacheRoot, { recursive: true, force: true });
if (failed.length) { console.error('FAILED: ' + failed.length + ': ' + failed.join('; ')); process.exit(1); }
