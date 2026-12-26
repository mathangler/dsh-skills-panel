/**
 * Client bundle tests.
 *
 * Loads `lib/client.js` the way the browser loader does and mounts it against a
 * stub Cordis context. React is stubbed, so the component tree is not rendered —
 * what is checked is the bundle contract, the wiring, and a set of literal
 * source guards for behaviour this harness cannot render.
 *
 * Those guards exist because two UI regressions once shipped with a green
 * suite: the check has to assert the exact thing that broke, not a proxy.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const { createHandlers } = await import(new URL('../lib/host-core.js', import.meta.url).href);

let passed = 0;
const failed = [];
const check = (label, cond, detail) => {
  if (cond) {
    passed += 1;
    console.log('ok   ' + label);
  } else {
    failed.push(label);
    console.log('FAIL ' + label + (detail === undefined ? '' : '  ' + detail));
  }
};

const styleTags = [];
const styleTag = { dataset: {}, textContent: '', remove() {} };

const React = {
  // Real enough to walk: the icon is asserted on its element tree, so the
  // factory has to keep the type, props and children it was handed.
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useContext: () => undefined,
  createContext: () => ({}),
};

let captured = null;
const win = { __ModuleLoader__: { load: (m) => { captured = m; } } };
// eslint-disable-next-line no-new-func
new Function('window', 'document', src)(win, {
  createElement: () => styleTag,
  head: { appendChild: (t) => styleTags.push(t) },
});

// ── bundle contract ─────────────────────────────────────────────────────────
console.log('--- bundle contract ---');
check('registers on __ModuleLoader__', captured !== null);
check('bundle id equals the package name', captured !== null && captured.id === pkg.name, captured && captured.id);

const registered = {};
const ctx = {
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  slots: {
    inject: (n, fn) => fn(),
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
check('exports apply', typeof mod.apply === 'function');
check('injects uiWorkspace', Array.isArray(mod.inject) && mod.inject.includes('uiWorkspace'));
check('does not inject connection', Array.isArray(mod.inject) && !mod.inject.includes('connection'));

mod.apply(ctx);
check('stylesheet injected', styleTags.length === 1, styleTags.length + ' tag(s)');
const sheet = String(styleTag.textContent);
check('stylesheet carries the panel rules', sheet.includes('.dshsk-wrap{'));
check('registers the skills section',
  registered['settings.section'] !== undefined && registered['settings.section'].reg.id === 'skills');
check('section label is a thunk',
  registered['settings.section'] !== undefined
    && typeof registered['settings.section'].reg.label === 'function');
// The settings shell sorts `settings.section` by priority, then order, then
// registration order. Remote connection is order 25 and archived sessions is
// order 40; 30 puts Skills after the former and before the latter without a
// tie, so the two sections never trade places with the registration order.
check('sits after remote connection (25) and before archived sessions (40)',
  registered['settings.section'] !== undefined
    && registered['settings.section'].reg.order === 30,
  registered['settings.section'] && String(registered['settings.section'].reg.order));

// ── the settings nav glyph ──────────────────────────────────────────────────
// Reported symptom: the settings sidebar showed the generic settings gear. The
// shell draws a section's glyph from `settings.section.icon`, matched by the
// section's own id, and falls back to the gear when nothing answers — so an
// unregistered third-party section can never draw its own.
console.log('\n--- the settings nav glyph ---');
const iconEntry = registered['settings.section.icon'];
check('registers a settings.section.icon', iconEntry !== undefined);
check('addressed by the section\'s own id',
  iconEntry !== undefined && iconEntry.reg.id === registered['settings.section'].reg.id,
  iconEntry === undefined ? 'not registered' : iconEntry.reg.id);

const iconEl = iconEntry === undefined ? null : iconEntry.comp({ size: 16, active: false });
check('the glyph is an svg', iconEl !== null && iconEl.type === 'svg', iconEl && iconEl.type);
check('it fills the requested box', iconEl !== null && iconEl.props.width === 16 && iconEl.props.height === 16);
check('drawn on the shipped 16-unit grid', iconEl !== null && iconEl.props.viewBox === '0 0 16 16');
check('it inherits the row colour', iconEl !== null && iconEl.props.stroke === 'currentColor');
check('outline style, matching the shipped glyphs',
  iconEl !== null && iconEl.props.fill === 'none'
    && iconEl.props.strokeLinecap === 'round' && iconEl.props.strokeLinejoin === 'round');
check('hidden from assistive tech, since the row owns the label',
  iconEl !== null && iconEl.props['aria-hidden'] === 'true');
check('it is a cap, not a placeholder', iconEl !== null && iconEl.children.length === 3,
  iconEl === null ? '' : String(iconEl.children.length));
check('every part is a path with geometry',
  iconEl !== null && iconEl.children.every((c) => c.type === 'path' && typeof c.props.d === 'string' && c.props.d !== ''));
const bigIcon = iconEntry === undefined ? null : iconEntry.comp({ size: 32, active: true });
check('it honours the size the row asks for', bigIcon !== null && bigIcon.props.width === 32);
check('a missing size still draws', iconEntry !== undefined && iconEntry.comp({}).props.width === 16);

// The DOM-recolouring approach this replaced must stay gone: it scanned the
// document on every mutation and could still paint the gear first.
check('no document-scanning glyph hack survives',
  !src.includes('MutationObserver') && !src.includes('data-dsh-skills-nav')
    && !sheet.includes('mask:url("data:image/svg+xml'));

// ── the left-sidebar entry and the full page it opens ──────────────────────
// 0.3 pairs a row in `sidebar.panellist` with a page in `main` by one id: the
// shell's row click selects that panel, and a row whose id has no page throws
// on click. Both must be registered with the section's own id, and the row's
// order puts it after the platform's own entries.
console.log('\n--- the sidebar entry ---');
const SECTION_ID = 'skills';
const mainEntry = registered['main'];
const rowEntry = registered['sidebar.panellist'];
check('a main-area page is registered', mainEntry !== undefined && typeof mainEntry.comp === 'function');
check('keyed by the same id as the settings section', mainEntry !== undefined && mainEntry.reg.key === SECTION_ID);
check('a sidebar row is registered', rowEntry !== undefined);
check('addressed by the same id, so the click finds the page',
  rowEntry !== undefined && rowEntry.reg.id === registered['settings.section'].reg.id,
  rowEntry && rowEntry.reg.id);
check('ordered at 30, after the platform rows', rowEntry !== undefined && rowEntry.reg.order === 30,
  rowEntry && String(rowEntry.reg.order));
check('the row label follows the locale', rowEntry !== undefined
  && typeof rowEntry.reg.label === 'function'
  && (rowEntry.reg.label() === '技能' || rowEntry.reg.label() === 'Skills'),
  rowEntry && String(rowEntry.reg.label && rowEntry.reg.label()));
const rowIcon = rowEntry === undefined ? null : rowEntry.comp({ size: 18, active: true });
check('the row draws the same cap as the settings nav',
  rowIcon !== null && rowIcon.type === 'svg'
    && rowIcon.props.width === 18 && rowIcon.props.height === 18
    && rowIcon.children.some((c) => c.type === 'path' && String(c.props.d).includes('M1.2 6.3')),
  rowIcon && rowIcon.type);
check('and that icon is the section icon component', rowEntry !== undefined
  && rowEntry.comp === registered['settings.section.icon'].comp);
// The page is a full-area frame around the very same panel component.
const pageEl = mainEntry === undefined ? null : mainEntry.comp({});
const pageKids = pageEl && Array.isArray(pageEl.children) ? pageEl.children : [];
const pageTitle = pageKids[0] && pageKids[0].children && pageKids[0].children[0];
const pageBody = pageKids[1];
check('the page has a title and the panel inside it',
  pageKids.length === 2 && pageTitle && pageTitle.children.length === 1
    && pageBody && pageBody.children && pageBody.children.length === 1
    && pageBody.children[0].type === registered['settings.section'].comp,
  pageKids.length + ' kids');
check('a title text is shown', pageTitle !== undefined
  && (String(pageTitle.children[0]) === '技能' || String(pageTitle.children[0]) === 'Skills'),
  pageTitle && String(pageTitle.children[0]));
check('the page frame has its own styles',
  sheet.includes('.dshsk-page{') && sheet.includes('.dshsk-pagehead{') && sheet.includes('.dshsk-pagetitle{'));
check('the page tells the panel not to repeat its title',
  pageBody && pageBody.children[0].props && pageBody.children[0].props.inPage === true
    && src.includes('inPage ? null : h(') && src.includes("h(Panel, { inPage: true })"));

// ── the panel and the host agree on the method set ──────────────────────────
console.log('\n--- client/host method agreement ---');
const hostKeys = Object.keys(createHandlers({ get: () => undefined, skills: { list: async () => [] } }, {})).sort();
const called = new Set();
for (const m of src.matchAll(/hostCall\('([^']+)'/g)) called.add(m[1]);
const calledSorted = [...called].sort();
check('every method the client calls exists on the host',
  calledSorted.every((k) => hostKeys.includes(k)),
  'client-only: ' + calledSorted.filter((k) => !hostKeys.includes(k)).join(', '));
check('adopt is wired from the client', called.has('adopt'));
// The rule established after the security review: nothing about a skill is
// fetched until the user asks for it by name.
check('no content fetch is wired into the search flow',
  !called.has('describe') && !called.has('preview'));

// ── search results ──────────────────────────────────────────────────────────
console.log('\n--- search results ---');
check('the search row renders no description', !src.includes('descText'));
check('view opens the skill page in a new tab',
  src.includes("window.open(url, '_blank', 'noopener,noreferrer')"));
check('a GitHub entry point is offered', src.includes("'https://github.com/' + r.source"));
check('the GitHub entry point is withheld for non-GitHub sources',
  src.includes('/^[^/.]+\\/[^/]+$/.test(String(source))'));

// ── adopting a source, and the update guard ─────────────────────────────────
console.log('\n--- adopt and update guard ---');
check('an untracked skill offers to be attached', src.includes('s.mode === undefined'));
// Exactly two calls: one that only reads the repository, one that commits.
// Anything else would mean the panel can attach without asking.
const adoptCalls = [...src.matchAll(/hostCall\('adopt',\s*\{([\s\S]{0,240}?)\}\)/g)].map((m) => m[1]);
check('attaching is two-phase from the client',
  adoptCalls.length === 2
    && adoptCalls.some((c) => !c.includes('confirm'))
    && adoptCalls.some((c) => c.includes('confirm: true')),
  adoptCalls.length + ' adopt call(s)');
check('the confirm step shows what was found', src.includes('prev.found.skillPath'));
check('a locally edited skill asks before being replaced', src.includes('r.locallyModified'));
check('the forced update passes force', src.includes('force: force === true'));
check('local edits are surfaced as a tag', src.includes("tt('localEdited')"));
check('the dead dictionary keys stay gone',
  !src.includes('descLoading') && !src.includes('viaNote') && !src.includes('skillDoc:'));
check('both languages carry the new keys',
  src.includes("track: 'Track source'") && src.includes("track: '关联来源'"));

// ── the switch is the shared DSH primitive ──────────────────────────────────
// A skills row's toggle sits beside toggles the plugin panel draws with
// `@deepseek-ai/dsh-client-ui-primitives`. This panel cannot import it — only
// React and the baseline seeds resolve — so the copy has to be checked instead.
console.log('\n--- the switch matches the shared primitive ---');
check('geometry matches Switch.module.css',
  sheet.includes('.dshsk-switch{box-sizing:border-box;position:relative;flex:0 0 auto;'
    + 'width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;'));
check('the unchecked track is the primitive colour',
  sheet.includes('background:var(--dsw-alias-border-l3);cursor:pointer}'));
check('the checked track is the brand colour',
  sheet.includes('.dshsk-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}'));
check('the thumb is the primitive thumb',
  sheet.includes('.dshsk-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;'));
check('the unchecked thumb uses the switch token', sheet.includes('--dsw-alias-switch-thumb'));
check('the checked thumb travels 16px', sheet.includes('transform:translateX(16px)') && sheet.includes('120ms ease'));
check('the focus ring is the global one',
  sheet.includes('outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color'));
check('a busy switch dims like the primitive',
  sheet.includes('.dshsk-switch:disabled{cursor:default;opacity:.5}'));
check('state rides on aria-checked, and no parallel class survived',
  sheet.includes('[aria-checked="true"]') && !sheet.includes('dshsk-switch-on') && !sheet.includes('dshsk-knob'));
check('a write in flight disables the control', src.includes('disabled: toggleBusy === s.name'));

// ── a removed skill leaves the list at once ─────────────────────────────────
// Reported symptom: after Remove the row stayed on screen, and a second Remove
// answered "Skill not found" — the host's refresh had raced the watcher, so the
// deleted skill was still in the catalog the reload returned. The success path
// now drops the row itself before asking again.
console.log('\n--- a removed row leaves the list at once ---');
check('the success path drops the row as well as reloading',
  /dropOne\(s\.name\);\s*load\(pp\);/.test(src));
check('the drop keeps every other skill',
  src.includes('return cur.filter(function (x) { return x.name !== name; });'));

// ── the check asks, it does not download ────────────────────────────────────
// Reported symptom: a check took four and a half minutes on a slow link because
// it downloaded every tracked repository to compare content.
console.log('\n--- the update check is cheap ---');
check('the background check reuses a recent answer',
  src.includes("check-updates', { projectPath: sc, reuse: true }"));
check('the button asks for a fresh answer',
  src.includes("check-updates', { projectPath: pp, force: true }"));
check('the panel says how old its answer is', src.includes("tt('lastCheck')") && src.includes('lastCheckText'));
check('and counts the age in minutes rather than staying silent',
  src.includes("tt('minutesAgo')") && src.includes('60000'));
check('both languages describe the cheap check',
  src.includes("autoHint: 'Checks compare commit ids, so nothing is downloaded.'")
    && src.includes('检查只比对提交编号'));

// ── the page fills its column, and the hint moved to the toolbar ───────────
// The footer hint sat under the list and stopped it short of the bottom with a
// wide blank area after it. The list now fills the column and the same two
// facts moved onto the check button and the quiet label beside it.
console.log('\n--- the full-page layout ---');
check('the footer hint is gone from the list body', !src.includes("key: 'auto'"));
check('the check button explains itself as a tooltip',
  src.includes("disabled: checking, title: tt('autoHint')"));
check('the last-check age is a quiet label in the toolbar beside it',
  src.includes("key: 'lc'") && src.includes("tt('lastCheck') + ' ' + lastCheckText()"));
check('the label carries both facts as its tooltip',
  src.includes("title: tt('autoHint') + '  \\u00b7  ' + tt('lastCheck') + ' ' + lastCheckText()"));
check('the page column is centred and capped like the other main pages',
  sheet.includes('max-width:calc(960px + 2 * clamp(24px, 4vw, 48px))')
    && sheet.includes('margin:0 auto')
    && sheet.includes('.dshsk-page{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;align-items:center}'));
check('the body stretches to the column bottom',
  sheet.includes('.dshsk-pagebody{flex:1;min-height:0;display:flex;flex-direction:column;')
    && sheet.includes('.dshsk-pagebody>.dshsk-wrap{flex:1;min-height:0;padding:0 0 12px}')
    && sheet.includes('.dshsk-pagebody .dshsk-body{flex:1;min-height:0}'));
check('and the list fills it rather than stopping at a max-height',
  sheet.includes('.dshsk-pagebody .dshsk-list{flex:1;min-height:0;max-height:none}')
    && sheet.includes('.dshsk-list{display:flex;flex-direction:column;max-height:max(220px, calc(100vh - 400px));overflow:auto;'));
check('the settings section keeps its own list height',
  !sheet.includes('.dshsk-list{display:flex;flex-direction:column;max-height:none'));
// The settings dialog gives the head band a painted background so it stays
// readable over the scrolling list; the main-area page draws the same band over
// the page's own (dark) surface, where that paint reads as a grey-white slab.
check('the page head band paints nothing over the page background',
  sheet.includes('.dshsk-pagebody .dshsk-head{flex:none;background:transparent}'));
check('the settings head band keeps its paint',
  sheet.includes('.dshsk-head{position:sticky;top:0;z-index:6;display:flex;flex-direction:column;gap:12px;padding:1px 0 8px;background:var(--dsw-alias-bg-layer-2)}'));

// ── the label for skills that ship inside a package ─────────────────────────
// The badge used to read "非 DSH 所有" / "not DSH-owned", which said the
// opposite of what it meant: these skills are usually DSH's own, shipped inside
// the package or an installed plugin. What is true is that there is no folder in
// a skills root to delete — so the panel can only read them.
console.log('\n--- the built-in label ---');
check('the badge says where it comes from', src.includes("shortNotOwned: 'built-in'") && src.includes("shortNotOwned: '内置'"));
check('the old contradictory wording is gone',
  !src.includes('not DSH-owned') && !src.includes('非 DSH 所有') && !src.includes('非自有'));
check('the tooltip explains why it cannot be removed',
  src.includes('no folder in a skills root to remove') && src.includes('技能目录里没有它的文件夹'));
check('the badge is driven by the host\'s ownerNote, not guessed from the name',
  src.includes('shortReason(s.ownerNote)') && src.includes("n2 === 'link'"));
// A link is elsewhere too, but the entry here is still ours to take away, so it
// keeps its own badge and its own delete hint.
check('a link keeps its own badge and delete hint',
  src.includes("shortLink: 'link'") && src.includes('delHintLink'));

// ── built-in skills get their own page ──────────────────────────────────────
// One list held two kinds of row: half of them had no switch, no remove and no
// update, with nothing on screen saying why. Sections in the same list still
// read as one list, so they are separate views now.
console.log('\n--- the built-in page ---');
check('both languages name the tab',
  src.includes("tabBuiltIn: 'Built in'") && src.includes("tabBuiltIn: '内置'"));
check('the tab is its own view', src.includes("setView('builtin')") && src.includes("view === 'builtin'"));
check('the split follows the host\'s ownerNote',
  src.includes("s.ownerNote === 'not-owned'") && src.includes("s.ownerNote === 'no-directory'"));
check('the installed tab lists only rows that can act',
  src.includes('all.length - builtInAll.length'));
check('the built-in tab carries its own count', src.includes("tt('tabBuiltIn') + ' (' + builtInAll.length + ')'"));
check('and explains why nothing can be done there',
  src.includes("builtInHint: 'These ship with DSH") && src.includes("builtInHint: '这些技能随 DSH"));
check('the two pages filter independently', src.includes('const [bFilter, setBFilter] = React.useState('));
check('the section heading style the earlier attempt needed is gone',
  !sheet.includes('.dshsk-grouphead{') && !src.includes('groupMine'));

// ── the remove button is only offered where removal can work ────────────────
// Offering it for a built-in skill taught the user that clicking it fails: the
// host refuses, correctly, and the panel only found out afterwards.
console.log('\n--- the remove button ---');
// `ownerNote` is `null` on an ordinary skill, not undefined: checking only for
// undefined hid the button on every row, which no test caught because no test
// rendered a row. Pin both spellings and the shape of the arming swap.
check('an ordinary skill is removable', src.includes("s.ownerNote === null || s.ownerNote === undefined"));
check('a link is removable too', src.includes("|| s.ownerNote === 'link'"));
check('the confirm replaces the remove button in place',
  (src.match(/key: 'del'/g) || []).length >= 2
    && src.includes("confirmDel === s.name") && src.includes("tt('confirmDel')"));
check('only the sentence leaves the action bar', src.includes("className: 'dshsk-hintrow'") && src.includes('deleteHint'));
// The cancel undoes the confirm, so it belongs beside it — and after it, since
// anything appended at the end of the bar moves nothing already there.
check('the cancel stays in the action bar, after the confirm',
  src.includes("key: 'cx'") && src.indexOf("key: 'cx'") > src.indexOf("key: 'del'"));
check('and the hint row is styled', sheet.includes('.dshsk-hintrow{'));

// ── the 0.3 catalog interfaces ──────────────────────────────────────────────
// `snapshot()` reports whether discovery finished, and `skills/change` reports
// that something moved. Before them the panel inferred both from the filesystem,
// which is why a refresh racing DSH's cache invalidation could hide a skill.
console.log('\n--- the 0.3 catalog interfaces ---');
{
  const host = readFileSync(join(pkgRoot, 'lib/host-core.js'), 'utf8');
  check('the catalog is read through snapshot when the host has it',
    host.includes("typeof svc.snapshot === 'function'") && host.includes('snap.complete !== false'));
  check('and falls back to list on an older host',
    host.includes('return { skills: await svc.list(opts), complete: true }'));
  check('an unfinished catalog does not prune rows',
    host.includes('if (probes[i].gone && catalog.complete) continue;'));
  check('the change event drives a revision and broadcasts it',
    host.includes("ctx.on('skills/change'") && host.includes('catalogRevision += 1')
      && host.includes("broadcast('catalog', { revision: catalogRevision })"));
  check('the revision is still readable over HTTP', host.includes("async 'catalog-revision'()"));
  check('a half answer is labelled rather than trusted',
    src.includes("tt('discovering')") && src.includes("discovering: 'DSH is still discovering skills"));
  // The panel no longer polls for the catalog, jobs, or a job's state.
  check('the panel stops polling for the catalog and for jobs',
    !src.includes("hostCall('catalog-revision'") && !src.includes("hostCall('job'")
      && !src.includes("hostCall('jobs'") && !src.includes('setTimeout(tick, 1200)')
      && !src.includes('catalogTimer = setTimeout(tick'));
  check('it opens one SSE stream while mounted',
    src.includes("new EventSource(CHANNEL + '/events')") && src.includes("addEventListener('catalog'")
      && src.includes("addEventListener('job'"));
  check('and closes it on unmount', src.includes('es.close()'));
  check('the stream carries the catalog and job frames',
    host.includes('function openEvents(req, res)')
      && host.includes("res.setHeader('content-type', 'text/event-stream; charset=utf-8')")
      && host.includes("Object.defineProperty(handlers, 'openEvents'")
      && host.includes("broadcast('job', snapshot(meta, view))"));
  const route = readFileSync(join(pkgRoot, 'lib/index.js'), 'utf8');
  check('the route hands GET events to the stream after the same fence',
    route.includes("if (endpoint === 'events')") && route.includes('handlers.openEvents(req, res)'));
  // Jobs go to the host's own ctx.jobs registry (0.4) when it is present, with
  // the old private table kept only as the fallback for older hosts.
  check('jobs start in ctx.jobs when the host has it',
    host.includes('function nativeJobRegistry()') && host.includes('nativeReg.start({')
      && host.includes("kind: nativeKind") && host.includes("const nativeKind = kind === 'update' ? 'skills-update' : 'skills-install'"));
  check('progress is the native progress line and an SSE frame',
    host.includes('handle.updateProgress(String(value))') && host.includes('notifyJob(meta)'));
  check('settlement is reported from the native lifecycle and prunes history',
    host.includes('pruneNativeJobs(nativeReg)') && host.includes('reg.remove(id)')
      && host.includes('meta.result = result;'));
  check('the native job is cancelled through the registry hook',
    host.includes('cancel(reason) {') && host.includes("cancelReason = reason || 'Cancelled'"));
  check('old hosts without ctx.jobs still use the private table',
    host.includes('const jobs = new Map()') && host.includes('jobSeq += 1'));
}

// ── installing straight from a GitHub repository ────────────────────────────
// The block lives on the existing Find & install tab, above the skills.sh
// search. Reading lists candidates; installing is a second call and a host job,
// and a locally edited reinstall asks for confirmation on its own candidate row.
console.log('\n--- GitHub repository install ---');
{
  const host = readFileSync(join(pkgRoot, 'lib/host-core.js'), 'utf8');
  check('the GitHub inspect and install endpoints exist on the host',
    host.includes("async 'github-inspect'(args)")
      && host.includes("async 'github-install'(args)"));
  check('the client calls both, and the method set still agrees with the host',
    called.has('github-inspect') && called.has('github-install')
      && ['github-inspect', 'github-install'].every((k) => hostKeys.includes(k)));
  check('GitHub install has its own tab, separate from skills.sh search',
    src.includes("tabGithub: 'GitHub install'") && src.includes("tabGithub: 'GitHub 安装'")
      && src.includes("setView('github')") && src.includes("tt('tabGithub')"));
  check('the GitHub block lives in that tab, not in the Find & install head',
    src.includes('const githubHead = [') && src.includes('githubBlock,')
      && src.indexOf('githubBlock,', src.indexOf('const githubHead = [')) > 0
      && !src.slice(src.indexOf('const findHead = ['), src.indexOf('const findBody = [')).includes('githubBlock'));
  check('view github selects the GitHub head and body',
    src.includes("(view === 'github' ? githubHead :") && src.includes("(view === 'github' ? githubBody :"));
  check('rate-limited GitHub entries fall back to the archive instead of unreachable',
    host.includes('if (isGithub(it.e)) {') && host.includes('viaArchive.push({ s: it.s, e: it.e, gh: true });')
      && host.includes('if (isGithub(e)) {') && host.includes('viaArchive.push({ s, e, gh: true });'));
  check('the URL input carries the requested placeholder in both languages',
    src.includes("ghUrl: 'owner/repo or GitHub link'") && src.includes("ghUrl: 'owner/repo 或 GitHub 链接'")
      && src.includes('placeholder: tt(\'ghUrl\')'));
  check('there is a read button with loading and error states',
    src.includes("ghRead: 'Read repository', ghReading: 'Reading repository...'")
      && src.includes("ghRead: '读取仓库', ghReading: '正在读取仓库…'")
      && src.includes("hostCall('github-inspect', { url: ghUrl })")
      && src.includes("setGhReading(true)") && src.includes("setGhErr(")
      && src.includes("tt('ghReading') : tt('ghRead')"));
  check('the read call is re-parseable and only sends the URL',
    /hostCall\('github-inspect', \{ url: ghUrl \}\)/.test(src));
  check('candidates show name, description and repository path',
    src.includes("h('span', { className: 'dshsk-name' }, c.name)")
      && src.includes("c.description ? h('div', { className: 'dshsk-desc' }, c.description) : null")
      && src.includes("c.rel === '' ? tt('ghRootPath') : c.rel"));
  check('multiple candidates are single-select radio buttons',
    src.includes("type: 'radio', className: 'dshsk-radio', name: 'dshsk-gh-choice'")
      && src.includes("setGhPick(list.length === 1 ? list[0].rel : null)")
      && src.includes("ghCandidates.length > 1 ? h('span', { key: 'h' }, tt('ghPickHint')) : null"));
  check('a single candidate is installable at once',
    src.includes('const single = ghCandidates.length === 1;')
      && src.includes('(single || picked) ?') && src.includes("tt('ghInstall')"));
  check('the install call sends exactly url, path, target, projectPath and force',
    /hostCall\('github-install', \{\s*url: ghUrl, path: c\.rel, target: target, projectPath: pp, force: force === true,\s*\}\)/.test(src));
  check('the install is followed as a job, with a row key computed from the answer',
    src.includes('ghJobs[String(job.id)] = { key: key, rel: c.rel, gen: ghGenNow };')
      && src.includes('followInstall(Object.assign({}, job, { key: job.key || key }), job.key || key)')
      && src.includes('const busy = ghBusy[key] === true;'));
  check('SSE settlement clears the row by job id',
    src.includes('const gh = ghJobs[String(job.id)];')
      && src.includes('if (gh.gen === ghGenNow) setGhConfirm(gh.rel);')
      && src.includes('if (r.locallyModified && gh) {'));
  check('a locally edited same-source reinstall asks for confirmation in the row',
    src.includes('onGithubInstall(c, true)') && src.includes("tt('ghOverwrite')")
      && src.includes("tt('ghLocal')") && src.includes('setGhConfirm(null)'));
  check('both languages carry the overwrite and follow/pinned wording',
    src.includes("ghOverwrite: 'Overwrite anyway'") && src.includes("ghOverwrite: '确认覆盖'")
      && src.includes("ghFollow: 'follows the branch', ghFixed: 'fixed version, not checked for updates'")
      && src.includes("ghFollow: '跟随该分支', ghFixed: '固定版本，不检查更新'")
      && src.includes("pinnedVersion: 'pinned version'") && src.includes("pinnedVersion: '固定版本'"));
  check('an installed row shows the upstream source, and the path when nested',
    src.includes('if (s.github) {') && src.includes("s.github.path ? ' / ' + s.github.path : ''")
      && src.includes('tt(\'ghUpstream\') + \' \' + upstream'));
  check('a pinned row shows its pinned marker and offers no Update button',
    src.includes("tags.push(h('span', { className: 'dshsk-tag dshsk-warn', key: 'pin' }, tt('pinnedVersion')))")
      && src.includes('if (s.mode === \'install\' && !(s.github && s.github.pinned)) {'));
  check('the check summary does not count fixed entries as checked',
    src.includes('if (x.mode === \'install\' && !(x.github && x.github.pinned)) total += 1;'));
  check('the host exposes github metadata only for GitHub records',
    host.includes("if (e.origin === 'github') {") && host.includes('pinned: e.follow === false')
      && host.includes('follow: e.follow !== false'));
  check('the host refuses fixed versions in update, and skips them in the check',
    host.includes('This skill is pinned to a fixed') && host.includes('if (isGithub(e) && e.follow === false) continue;'));
  check('the host reads GitHub updates at the recorded path and branch, freshly',
    host.includes('fetchGithubDoc(String(e.source), ref, rel, { fresh: true })')
      && host.includes('githubInstallCore(String(e.source), rel, root,'));
  check('the host job re-resolves the ref from the parsed URL before installing',
    host.includes('jobRef = await resolveGithubRef(parsed);')
      && host.includes('{ refSpec: jobRef, job: j }'));
}

// An install's completion is reported from the long-lived SSE listener, which
// closes over helpers created on the first render. The note must be stamped
// with the tab that is current *now*, or a GitHub/skills.sh install started
// under 搜索安装 says nothing there and only appears under 已安装.
console.log('\n--- install result shows in the tab where it was started ---');
check('the success/failure note follows the latest tab, not the first render',
  src.includes("let viewNow = 'installed';")
    && src.includes('viewNow = view;')
    && src.includes('const say = (text) => setNote({ v: viewNow, text: String(text) });'));
check('the note is still shown only for its own tab', src.includes("const noteForView = (note !== null && note.v === view) ? note.text : '';"));
check('the SSE job path reports settlement through say', src.includes("say('OK ' + r.name + ' -> ' + r.dir")
  && src.includes("say('FAILED: ' + d2)"));

// The GitHub tab is a tab like the others: plain bars and the shared list/row/
// tag vocabulary, not a separate card with its own list styling.
console.log('\n--- the GitHub tab uses the shared tab styling ---');
check('no separate card around the GitHub form', sheet.includes('.dshsk-gh{display:flex;flex-direction:column;gap:10px}')
  && !sheet.includes('.dshsk-gh{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:'));
check('candidates are shared rows inside the shared list', src.includes("className: 'dshsk-row',")
  && src.includes("h('div', { className: 'dshsk-list', key: 'list' }, ghRows)")
  && !src.includes('dshsk-ghitem') && !src.includes('dshsk-ghlist'));
check('candidate name, path and meta use the shared name/tag styles', src.includes("h('span', { className: 'dshsk-tag' }, c.rel === '' ? tt('ghRootPath') : c.rel)")
  && src.includes("h('span', { className: 'dshsk-tag', key: 's' }, String(ghInfo.source))")
  && sheet.includes('.dshsk-tag{border:.5px solid var(--dsw-alias-border-l3)'));

console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — bundle contract, method agreement, UI guards, settings nav glyph.');
