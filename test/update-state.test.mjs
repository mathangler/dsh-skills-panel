/**
 * Panel session regressions: consecutive updates, tabs and scope memory.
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
const focusCalls = [];
let captured = null;
const win = { __ModuleLoader__: { load: (m) => { captured = m; } } };
// eslint-disable-next-line no-new-func
new Function('window', 'document', src)(win, {
  createElement: () => styleTag,
  head: { appendChild() {} },
  getElementById: (id) => ({ focus: () => { focusCalls.push(String(id)); } }),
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
  if (method === 'bootstrap') {
    return reply({ projects: [{ id: 'p1', title: 'Proj', path: '/tmp/project' }], globalRoot: '/tmp/skills' });
  }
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

function resetFrame() {
  frame.hooks = [];
  frame.effects = [];
  frame.index = 0;
  frame.pending = [];
}

function findNode(node, test) {
  if (node === null || node === undefined || typeof node === 'boolean') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, test);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object') return undefined;
  if (test(node)) return node;
  return findNode(node.children, test);
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return node.children === undefined ? '' : textOf(node.children);
  return '';
}

const branch = (tree, suffix) => findNode(tree, (n) => n.props !== undefined
  && n.type === 'button' && n.props.role === 'tab' && String(n.props.id || '').endsWith(suffix));
const dropdown = (tree) => findNode(tree, (n) => n.props !== undefined
  && Array.isArray(n.props.options) && n.props.options.some((o) => o.value === '/tmp/project'));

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

// ── tabs: one tab stop, arrow keys, and a panel that names its active tab ──
let tree = render();
const tablist = findNode(tree, (n) => n.props !== undefined && n.type === 'div' && n.props.role === 'tablist');
const installedTab = branch(tree, '-tab-installed');
const builtinTab = branch(tree, '-tab-builtin');
const panel = findNode(tree, (n) => n.props !== undefined && n.props.role === 'tabpanel');
check('the tabs form a tablist with a roving tab stop and one controlled panel',
  tablist !== undefined && installedTab !== undefined && builtinTab !== undefined && panel !== undefined
    && installedTab.props['aria-selected'] === 'true' && installedTab.props.tabIndex === 0
    && builtinTab.props.tabIndex === -1
    && installedTab.props['aria-controls'] === panel.props.id
    && panel.props['aria-labelledby'] === installedTab.props.id,
  JSON.stringify({ panel: panel && panel.props, installed: installedTab && installedTab.props }));

focusCalls.length = 0;
installedTab.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
tree = render();
const findTab = branch(tree, '-tab-find');
const installedAfter = branch(tree, '-tab-installed');
check('ArrowRight activates the next tab and moves focus to it',
  frame.hooks[1] === 'find' && findTab !== undefined
    && findTab.props['aria-selected'] === 'true' && findTab.props.tabIndex === 0
    && installedAfter !== undefined && installedAfter.props.tabIndex === -1
    && focusCalls.some((id) => id.endsWith('-tab-find')),
  JSON.stringify({ view: frame.hooks[1], focusCalls }));
findTab.props.onKeyDown({ key: 'End', preventDefault() {} });
tree = render();
check('End jumps to the last tab', frame.hooks[1] === 'builtin');
const builtinNow = branch(tree, '-tab-builtin');
builtinNow.props.onKeyDown({ key: 'Home', preventDefault() {} });
tree = render();
check('Home returns to the first tab', frame.hooks[1] === 'installed');

// ── the status line belongs to the panel, not to the tab that raised it ────
const findBtn = branch(tree, '-tab-find');
findBtn.props.onClick();
tree = render();
frame.hooks[15] = { v: 'installed', text: 'OK demo' };
tree = render();
const status = findNode(tree, (n) => n.props !== undefined && n.type === 'div'
  && String(n.props.className || '').includes('dshsk-status'));
check('a status raised on one tab is still shown after switching tabs',
  frame.hooks[1] === 'find' && status !== undefined && textOf(status.children) === 'OK demo',
  JSON.stringify({ view: frame.hooks[1], status: status && textOf(status.children) }));
frame.hooks[15] = null;
tree = render();

// ── leaving and reopening the panel keeps the tab and the scope ────────────
resetFrame();
tree = render();
check('reopening the panel starts on the tab last chosen', frame.hooks[1] === 'find',
  String(frame.hooks[1]));
await tick();
await tick();
tree = render();
// The picker lives on the installed tab; the user can reach it from there.
branch(tree, '-tab-installed').props.onClick();
tree = render();
const scopePicker = dropdown(tree);
check('the scope picker lists the workspace directory', scopePicker !== undefined,
  JSON.stringify(scopePicker && scopePicker.props.options));
scopePicker.props.onChange('/tmp/project');
tree = render();
check('choosing a project updates the scope', frame.hooks[2] === '/tmp/project', String(frame.hooks[2]));

resetFrame();
tree = render();
await tick();
await tick();
const scopedList = calls.filter((c) => c.method === 'list').slice(-1)[0];
check('reopening restores the scope and asks the host about that project',
  frame.hooks[2] === '/tmp/project'
    && scopedList !== undefined && scopedList.body.projectPath === '/tmp/project',
  JSON.stringify({ scope: frame.hooks[2], lastList: scopedList }));

const scopeAgain = dropdown(render());
scopeAgain.props.onChange('/tmp/gone');
tree = render();
resetFrame();
tree = render();
await tick();
await tick();
const afterStale = calls.filter((c) => c.method === 'list').slice(-1)[0];
check('a remembered scope the registry no longer lists falls back to global',
  frame.hooks[2] === '' && afterStale !== undefined && afterStale.body.projectPath === '',
  JSON.stringify({ scope: frame.hooks[2], lastList: afterStale }));

globalThis.setTimeout = realSetTimeout;
globalThis.setInterval = realSetInterval;
delete globalThis.fetch;
delete globalThis.EventSource;

console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — panel session state: updates, tabs, scope and status.');
