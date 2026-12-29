/**
 * Regression: updating several skills in one panel session.
 *
 * The panel's SSE listener is created on the first render and its callbacks
 * close over that render. The old per-row state merge copied that first
 * render's `updates` map, so every later completion replaced the map and
 * revived the earlier rows' Update buttons. This mounts the real component
 * with a small hook runtime and drives two settled update frames through the
 * live EventSource listener.
 */
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

let passed = 0;
const failed = [];
const check = (label, ok, detail) => {
  if (ok) {
    passed += 1;
    console.log('ok   ' + label);
  } else {
    failed.push(label);
    console.error('FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
  }
};

// A tiny hooks runtime: enough for Panel's own state and effects. Child
// components stay as element values, so only Panel's hooks are ever executed.
const frame = { hooks: [], effects: [], index: 0, pending: [] };
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.length === 1 ? children[0] : children,
  }),
  useState: (initial) => {
    const i = frame.index++;
    if (!(i in frame.hooks)) frame.hooks[i] = typeof initial === 'function' ? initial() : initial;
    return [frame.hooks[i], (next) => {
      frame.hooks[i] = typeof next === 'function' ? next(frame.hooks[i]) : next;
    }];
  },
  useEffect: (fn, deps) => {
    const i = frame.index++;
    const slot = frame.effects[i] || (frame.effects[i] = { deps: undefined, ran: false, cleanup: null });
    if (!slot.ran || deps === undefined || !sameDeps(slot.deps, deps)) {
      frame.pending.push({ slot, fn, deps });
      slot.ran = true;
      slot.deps = deps;
    }
  },
  useContext: () => undefined,
  createContext: () => ({}),
};

const styleTag = { dataset: {}, textContent: '', remove() {} };
let captured = null;
const win = { __ModuleLoader__: { load: (m) => { captured = m; } } };
// eslint-disable-next-line no-new-func
new Function('window', 'document', src)(win, {
  createElement: () => styleTag,
  head: { appendChild() {} },
});

const registered = {};
const ctx = {
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  slots: {
    inject: (name, fn) => fn(),
    register: (reg, comp) => { registered[reg.name] = { reg, comp }; return () => {}; },
  },
  locale: {
    getSnapshot: () => ({ active: 'zh', locales: [{ id: 'en' }, { id: 'zh' }] }),
    register: () => () => {},
    bind: () => null,
    subscribe: () => () => {},
  },
  uiWorkspace: { pickDirectory: () => Promise.resolve(null) },
};
const mod = captured.factory((s) => {
  if (s === 'react') return React;
  throw new Error('non-baseline specifier required: ' + s);
});
mod.apply(ctx);
const Panel = registered['settings.section'].comp;

// ── fake host, event stream and timers ──────────────────────────────────────
const reply = (value) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ ok: true, value }),
});
const calls = [];
globalThis.fetch = async (url, opts) => {
  const method = String(url).split('/').pop();
  calls.push({ method, body: opts && opts.body ? JSON.parse(opts.body) : null });
  if (method === 'bootstrap') return reply({ projects: [], globalRoot: '/tmp/skills' });
  if (method === 'list') {
    return reply({
      skills: [
        { name: 'alpha', description: 'A', mode: 'install', togglable: true, modelInvocable: true, userInvocable: true, dir: '/tmp/skills/alpha', ownerNote: null },
        { name: 'beta', description: 'B', mode: 'install', togglable: true, modelInvocable: true, userInvocable: true, dir: '/tmp/skills/beta', ownerNote: null },
      ],
      installed: {}, complete: true, revision: 1,
    });
  }
  return reply({});
};
let source = null;
class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    source = this;
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  emit(type, data) {
    for (const fn of this.listeners[type] || []) fn({ type, data: JSON.stringify(data) });
  }
  close() { this.closed = true; }
}
globalThis.EventSource = FakeEventSource;
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
globalThis.setTimeout = () => 0;
globalThis.setInterval = () => 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function render() {
  frame.index = 0;
  frame.pending = [];
  const tree = Panel({});
  for (const item of frame.pending) {
    if (typeof item.slot.cleanup === 'function') {
      try { item.slot.cleanup(); } catch (e) { /* test cleanup */ }
    }
    const cleanup = item.fn();
    item.slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
  }
  return tree;
}

render();
await tick();
await tick();
check('the panel opened its event stream', source !== null && source.url.includes('/skills-panel/events'));
check('the panel asked the host for its catalog', calls.some((c) => c.method === 'list'));

const settledUpdate = (id, name, projectPath) => ({
  id, kind: 'update', name, projectPath, state: 'done',
  result: { ok: true, upToDate: false, name, written: ['x'], failed: [], via: 'tar' },
});

source.emit('job', settledUpdate('skills-update-1', 'alpha', ''));
render();
const afterFirst = frame.hooks[5][''] || {};
check('the first settled update marks its skill current',
  afterFirst.alpha && afterFirst.alpha.status === 'current', JSON.stringify(afterFirst));

source.emit('job', settledUpdate('skills-update-2', 'beta', ''));
render();
const afterSecond = frame.hooks[5][''] || {};
check('the second settled update keeps the first skill current too',
  afterSecond.alpha && afterSecond.alpha.status === 'current'
    && afterSecond.beta && afterSecond.beta.status === 'current',
  JSON.stringify(afterSecond));

source.emit('job', settledUpdate('skills-update-3', 'beta', '/tmp/project'));
render();
const projectMap = frame.hooks[5]['/tmp/project'] || {};
check('a project-scoped settlement updates that project scope only',
  projectMap.beta && projectMap.beta.status === 'current'
    && frame.hooks[5][''].alpha.status === 'current'
    && frame.hooks[5][''].beta.status === 'current',
  JSON.stringify(frame.hooks[5]));

source.emit('job', {
  id: 'skills-install-1', kind: 'install', name: 'alpha',
  key: 'acme/demo/alpha', projectPath: '', state: 'done',
  result: { ok: true, name: 'alpha', dir: '/tmp/skills/alpha', written: ['x'], failed: [], via: 'tar' },
});
render();
const afterInstall = frame.hooks[5][''] || {};
check('a settled install clears only its own update entry',
  afterInstall.alpha === undefined
    && afterInstall.beta && afterInstall.beta.status === 'current',
  JSON.stringify(afterInstall));

globalThis.setTimeout = realSetTimeout;
globalThis.setInterval = realSetInterval;
delete globalThis.fetch;
delete globalThis.EventSource;

console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — consecutive updates keep their own state.');
