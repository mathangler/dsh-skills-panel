/**
 * dsh-skills-panel — runtime artifacts are not local edits, and updates keep them.
 *
 * A skill may generate its own state while it runs: `.state.json` anywhere in
 * its folder, or `recipes/*.json` under the skill root. Three such files made
 * three correctly installed skills report "locally modified", which blocked
 * updates behind a force confirmation — and applying an update replaced the
 * whole folder, deleting the state the skill had saved.
 *
 * The checks below cover:
 *   1. adding, changing, removing or nesting runtime artifacts never counts as
 *      a local edit, while real content edits still do;
 *   2. new records keep both a whole-folder and a runtime-free local baseline,
 *      and old records (without the new field) stay compatible;
 *   3. upstream still compares the whole published folder — a runtime-named
 *      file that upstream really ships is still noticed when it changes;
 *   4. GitHub updates, GitHub same-source reinstall/force reinstall, and
 *      skills.sh-style install/update paths all carry runtime files across the
 *      replacement while discarding real local edits.
 *
 * Same fixtures as the other host tests: a synthetic harness home, a mocked
 * codeload serving real tarballs, and the real `tar`.
 *
 * `node test/runtime-artifacts.test.mjs` exits non-zero on any failed check.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createHandlers } from '../lib/host-core.js';

const exec = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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

/** --------------------------------------------------------------- fixtures */

const root = await mkdtemp(join(tmpdir(), 'dsh-skills-panel-runtime-'));
const envHome = join(root, 'env-home');
const globalRoot = join(envHome, 'skills');
const projectRepo = join(root, 'repo');
const projectSub = join(projectRepo, 'packages', 'app');
const cacheRoot = join(root, 'cache');
await mkdir(globalRoot, { recursive: true });
await mkdir(projectSub, { recursive: true });
await mkdir(join(projectRepo, '.git'), { recursive: true });
await mkdir(cacheRoot, { recursive: true });
process.env.DSH_HOME = envHome;

async function put(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
}

const skillMd = (name, description, body) =>
  '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body + '\n';

/** The current archive of each slug, keyed only by slug so every ref shares it. */
const archives = new Map();

/** Replace a repository's whole tree and repack it as a real tarball. */
async function define(slug, files) {
  const tree = join(root, 'upstream', slug.replace('/', '_'));
  await rm(tree, { recursive: true, force: true });
  await put(tree, files);
  const tgz = join(root, 'tgz', slug.replace('/', '_') + '.tgz');
  await mkdir(dirname(tgz), { recursive: true });
  await exec('tar', ['-czf', tgz, '-C', tree, '.']);
  archives.set(slug, await readFile(tgz));
  // `ensureTree` honours a TTL; expire every extracted tree so the next read
  // sees the repository as it is now.
  const old = new Date(Date.now() - 60 * 60 * 1000);
  for (const entry of await readdir(cacheRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const meta = join(cacheRoot, entry.name, 'meta.json');
    if (existsSync(meta)) await utimes(meta, old, old);
  }
}

/** ------------------------------------------------------------- mock DSH */

const parse = (text) => {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const m = block === null ? null : /^name:[ \t]*(.+)$/m.exec(block[1]);
  return { name: m === null ? '' : m[1].trim() };
};

async function catalogue(dir, source) {
  const out = [];
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let text;
    try { text = await readFile(join(dir, entry.name, 'SKILL.md'), 'utf8'); } catch { continue; }
    out.push({
      name: entry.name,
      description: '',
      whenToUse: undefined,
      invocation: { modelInvocable: true, userInvocable: true },
      source,
      provider: 'filesystem',
      path: join(dir, entry.name, 'SKILL.md'),
      resourceBase: { kind: 'directory', path: join(dir, entry.name) },
      _declared: parse(text).name,
    });
  }
  return out;
}

function findProjectRoot(cwd) {
  const start = resolve(cwd);
  let current = start;
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = join(current, '..');
    if (resolve(parent) === resolve(current)) return start;
    current = parent;
  }
}

const agent = { id: 'agent-1', session: { header: { cwd: projectSub } } };

const ctx = {
  get(name) {
    if (name === 'agents') return { get: () => agent, list: () => [agent] };
    if (name === 'workspaceRegistry') return { list: () => [] };
    if (name === 'subprocess') {
      return {
        resolveExecutable: async () => 'tar',
        spawn: ({ argv, cwd }) => {
          const child = execFile(argv[0], argv.slice(1), { cwd, maxBuffer: 1 << 20 }, () => {});
          let out = '';
          child.stdout.on('data', (d) => { out += d; });
          const collected = { stdout: { text: '' }, stderr: { text: '' } };
          const done = new Promise((settle) => child.on('close', (code) => {
            collected.stdout.text = out;
            settle({ exitCode: code, signal: null });
          }));
          return { collected, done, terminate() { child.kill(); } };
        },
      };
    }
    return undefined;
  },
  skills: {
    async list(options = {}) {
      const out = await catalogue(globalRoot, 'user-dsh');
      if (options.cwd) {
        out.push(...(await catalogue(join(findProjectRoot(options.cwd), '.dsh', 'skills'), 'project-dsh')));
      }
      return out;
    },
    async get(name, options = {}) {
      return (await this.list(options)).find((s) => s.name === name);
    },
  },
};

/** api.github.com is unreachable here: the archive path answers every question. */
const fakeFetch = async (url) => {
  const u = String(url);
  const miss = { ok: false, status: 404, headers: { get: () => null } };
  if (u.startsWith('https://api.github.com/')) return miss;
  const m = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\//.exec(u);
  if (m === null) return miss;
  const buf = archives.get(m[1]);
  if (buf === undefined) return miss;
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
};

const handlers = () => createHandlers(ctx, { cacheRoot, fetch: fakeFetch });

const manifest = async () =>
  JSON.parse(await readFile(join(globalRoot, '.skills-panel.json'), 'utf8'));
const writeManifest = async (data) =>
  writeFile(join(globalRoot, '.skills-panel.json'), JSON.stringify(data, null, 2), 'utf8');
const exists = (rel) => existsSync(join(globalRoot, ...rel.split('/')));
const read = (rel) => readFile(join(globalRoot, ...rel.split('/')), 'utf8');
const readMaybe = async (rel) => {
  try { return await read(rel); } catch { return null; }
};

const settle = async (h, started) => {
  if (!started || !started.ok) return started;
  let job = started.job;
  for (let i = 0; i < 2400 && job.state === 'running'; i += 1) {
    await sleep(10);
    const poll = await h.job({ id: job.id });
    if (poll.ok) job = poll.job;
  }
  if (job.state !== 'done') return { ok: false, error: job.error || 'the job never settled' };
  return job.result;
};
const runInstall = (h, args) => h.install(args).then((started) => settle(h, started));
const ghInstall = (h, args) => h['github-install'](args).then((started) => settle(h, started));
const upd = (h, args) => h.update(args).then((started) => settle(h, started));
const checkUpdates = (h) => h['check-updates']({});

/** ---------------------------------------------------------------- checks */

console.log('== a fresh install records a runtime-free local baseline');
const GH = 'acme/gh-runtime';
const GH_DESC = 'A GitHub skill that writes runtime state.';
const GH_SKILL_V1 = skillMd('gh-runtime', GH_DESC, 'GitHub v1 body.');
const GH_STATE_V1 = '{"version":1,"selection":["auto-review"]}\n';
const GH_RECIPE_V1 = '{"recipe":"0.4.0-rc.1"}\n';
await define(GH, {
  'skills/gh-runtime/SKILL.md': GH_SKILL_V1,
  'skills/gh-runtime/scripts/run.mjs': 'export const v = 1;\n',
  'skills/gh-runtime/scripts/old.mjs': 'export const old = 1;\n',
  'skills/gh-runtime/docs/note.md': 'A normal file.\n',
});
let h = handlers();
let r = await ghInstall(h, { url: GH, path: 'gh-runtime', target: 'global' });
check('the GitHub skill installs', r.ok === true, r.error);
let rec = (await manifest()).skills['gh-runtime'];
check('the record carries both a whole-folder and a runtime-free local baseline',
  typeof rec.hash === 'string' && rec.hash !== ''
    && typeof rec.hashNoRuntime === 'string' && rec.hashNoRuntime !== ''
    && rec.hashVersion === 3, JSON.stringify(rec));

console.log('\n== generated runtime files are not local edits');
await put(join(globalRoot, 'gh-runtime'), {
  '.state.json': GH_STATE_V1,
  'nested/deep/.state.json': '{"nested":true}\n',
  'recipes/0.4.0-rc.1.json': GH_RECIPE_V1,
  'recipes/sub/generated.json': '{"generated":true}\n',
});
h = handlers();
let up = await checkUpdates(h);
let v = up.updates['gh-runtime'];
check('a new .state.json at the root is not a local edit',
  v !== undefined && v.locallyModified === false, JSON.stringify(v));
check('a nested .state.json is not a local edit either', v.locallyModified === false, JSON.stringify(v));
check('a generated recipes/*.json is not a local edit', v.locallyModified === false, JSON.stringify(v));
check('a generated recipe in a recipes subdirectory is not a local edit',
  v.locallyModified === false, JSON.stringify(v));
check('and the skill is still current upstream', v.status === 'current', JSON.stringify(v));
check('nothing was rebased for those files', v.rebased !== true, JSON.stringify(v));

const GH_STATE_V2 = '{"version":2,"selection":[]}\n';
await writeFile(join(globalRoot, 'gh-runtime', '.state.json'), GH_STATE_V2, 'utf8');
await rm(join(globalRoot, 'gh-runtime', 'nested', 'deep', '.state.json'));
await put(join(globalRoot, 'gh-runtime'), { 'recipes/new-local.json': '{"local":true}\n' });
up = await checkUpdates(h);
v = up.updates['gh-runtime'];
check('changing, deleting and adding runtime files is still not a local edit',
  v !== undefined && v.locallyModified === false, JSON.stringify(v));

const idle = await upd(h, { name: 'gh-runtime' });
check('with upstream unmoved an update is a plain no-op',
  idle.ok === true && idle.upToDate === true, JSON.stringify(idle));
check('and it leaves the runtime state alone',
  (await read('gh-runtime/.state.json')) === GH_STATE_V2
    && (await readMaybe('gh-runtime/recipes/0.4.0-rc.1.json')) === GH_RECIPE_V1);

console.log('\n== real content edits are still local edits');
const editChecks = [];
const setFile = async (rel, content) => {
  await mkdir(dirname(join(globalRoot, ...rel.split('/'))), { recursive: true });
  await writeFile(join(globalRoot, ...rel.split('/')), content, 'utf8');
};
const edited = async () => (await checkUpdates(h)).updates['gh-runtime'].locallyModified === true;

await setFile('gh-runtime/scripts/run.mjs', 'export const v = 999; // mine\n');
editChecks.push(['editing an ordinary file is detected', await edited()]);
await setFile('gh-runtime/scripts/run.mjs', 'export const v = 1;\n');
editChecks.push(['restoring it clears the flag', (await edited()) === false]);

await setFile('gh-runtime/scripts/extra.mjs', 'export const extra = 1;\n');
editChecks.push(['adding an ordinary file is detected', await edited()]);
await rm(join(globalRoot, 'gh-runtime', 'scripts', 'extra.mjs'));
editChecks.push(['deleting that ordinary file clears the flag', (await edited()) === false]);

await rm(join(globalRoot, 'gh-runtime', 'docs', 'note.md'));
editChecks.push(['deleting an ordinary file is detected', await edited()]);
await setFile('gh-runtime/docs/note.md', 'A normal file.\n');
editChecks.push(['restoring the deleted file clears the flag', (await edited()) === false]);

await setFile('gh-runtime/SKILL.md', skillMd('gh-runtime', GH_DESC, 'GitHub v1 body, edited by hand.'));
editChecks.push(['editing the SKILL.md body is detected', await edited()]);
await setFile('gh-runtime/SKILL.md', GH_SKILL_V1);
editChecks.push(['restoring the body clears the flag', (await edited()) === false]);

await setFile('gh-runtime/SKILL.md', skillMd('gh-runtime', 'Another description.', 'GitHub v1 body.'));
editChecks.push(['editing another frontmatter field is detected', await edited()]);
await setFile('gh-runtime/SKILL.md', GH_SKILL_V1);
editChecks.push(['restoring the frontmatter clears the flag', (await edited()) === false]);

await setFile('gh-runtime/recipes/README.md', 'Not a generated recipe.\n');
editChecks.push(['adding a non-JSON file under recipes/ is detected', await edited()]);
await rm(join(globalRoot, 'gh-runtime', 'recipes', 'README.md'));
editChecks.push(['removing that file clears the flag', (await edited()) === false]);

for (const [label, ok] of editChecks) check(label, ok === true, String(ok));

console.log('\n== a GitHub update replaces content and carries runtime state across');
const GH_V2 = {
  'skills/gh-runtime/SKILL.md': skillMd('gh-runtime', GH_DESC, 'GitHub v2 body.'),
  'skills/gh-runtime/scripts/run.mjs': 'export const v = 2;\n',
  'skills/gh-runtime/scripts/new.mjs': 'export const n = 2;\n',
  'skills/gh-runtime/.state.json': '{"version":99,"selection":["upstream"]}\n',
  'skills/gh-runtime/recipes/0.4.0-rc.1.json': '{"recipe":"upstream"}\n',
  'skills/gh-runtime/recipes/upstream-only.json': '{"recipe":"new-upstream"}\n',
};
await define(GH, GH_V2);
await setFile('gh-runtime/scripts/run.mjs', '// my local edit\n');
h = handlers();
up = await checkUpdates(h);
v = up.updates['gh-runtime'];
check('the upstream release is reported', v !== undefined && v.status === 'update', JSON.stringify(v));
check('alongside the real local edit', v.locallyModified === true, JSON.stringify(v));

const refused = await upd(h, { name: 'gh-runtime' });
check('an update over the real edit still asks before replacing',
  refused.ok === false && refused.locallyModified === true, JSON.stringify(refused));
check('the local edit is still on disk',
  (await read('gh-runtime/scripts/run.mjs')).includes('my local edit'));

const forced = await upd(h, { name: 'gh-runtime', force: true });
check('a confirmed update applies the release',
  forced.ok === true && forced.upToDate === false && forced.replacedLocalChanges === true,
  JSON.stringify(forced));
check('the new SKILL.md and script arrived',
  (await read('gh-runtime/SKILL.md')).includes('GitHub v2 body.')
    && (await read('gh-runtime/scripts/run.mjs')).includes('v = 2')
    && exists('gh-runtime/scripts/new.mjs'));
check('the local edit and the removed upstream file are gone',
  !(await read('gh-runtime/scripts/run.mjs')).includes('my local edit')
    && !exists('gh-runtime/scripts/old.mjs'));
check('the local .state.json survived with its own contents',
  (await readMaybe('gh-runtime/.state.json')) === GH_STATE_V2,
  await readMaybe('gh-runtime/.state.json'));
check('the local generated recipe kept priority over upstream\'s copy',
  (await readMaybe('gh-runtime/recipes/0.4.0-rc.1.json')) === GH_RECIPE_V1,
  await readMaybe('gh-runtime/recipes/0.4.0-rc.1.json'));
check('a local generated recipe upstream does not ship also survived',
  (await readMaybe('gh-runtime/recipes/sub/generated.json')) === '{"generated":true}\n');
check('a local runtime file added after the install survived',
  (await readMaybe('gh-runtime/recipes/new-local.json')) === '{"local":true}\n');
check('a runtime-named file the new upstream ships was installed',
  (await readMaybe('gh-runtime/recipes/upstream-only.json')) === '{"recipe":"new-upstream"}\n');
check('the runtime files that were deleted before the update stay deleted',
  !exists('gh-runtime/nested/deep/.state.json'));

up = await checkUpdates(h);
v = up.updates['gh-runtime'];
check('after the update the skill is current and not locally edited',
  v !== undefined && v.status === 'current' && v.locallyModified === false, JSON.stringify(v));

console.log('\n== a same-source GitHub reinstall also keeps runtime files');
await setFile('gh-runtime/.state.json', '{"version":3,"selection":["kept"]}\n');
let again = await ghInstall(h, { url: GH, path: 'gh-runtime', target: 'global' });
check('a reinstall with only runtime changes needs no force', again.ok === true, again.error);
check('and keeps the changed runtime state',
  (await read('gh-runtime/.state.json')) === '{"version":3,"selection":["kept"]}\n');

await setFile('gh-runtime/scripts/run.mjs', '// another local edit\n');
again = await ghInstall(h, { url: GH, path: 'gh-runtime', target: 'global' });
check('a reinstall over a real edit still asks before replacing',
  again.ok === false && again.locallyModified === true, JSON.stringify(again));
check('and nothing was replaced yet',
  (await read('gh-runtime/scripts/run.mjs')).includes('another local edit'));

again = await ghInstall(h, { url: GH, path: 'gh-runtime', target: 'global', force: true });
check('the forced reinstall succeeds', again.ok === true, again.error);
check('the edit is replaced but the runtime state is kept',
  (await read('gh-runtime/scripts/run.mjs')).includes('v = 2')
    && !(await read('gh-runtime/scripts/run.mjs')).includes('another local edit')
    && (await read('gh-runtime/.state.json')) === '{"version":3,"selection":["kept"]}\n'
    && (await readMaybe('gh-runtime/recipes/upstream-only.json')) === '{"recipe":"new-upstream"}\n');

console.log('\n== the skills.sh-style install and update paths carry runtime state too');
const SH = 'acme/sh-runtime';
const SH_DESC = 'A skills.sh-style skill that writes runtime state.';
await define(SH, {
  'skills/sh-runtime/SKILL.md': skillMd('sh-runtime', SH_DESC, 'Skills.sh v1 body.'),
  'skills/sh-runtime/scripts/run.mjs': 'export const v = 1;\n',
  'skills/sh-runtime/scripts/old.mjs': 'export const old = 1;\n',
});
r = await runInstall(h, { source: SH, skillId: 'sh-runtime', target: 'global' });
check('the skills.sh-style install succeeds', r.ok === true, r.error);
await put(join(globalRoot, 'sh-runtime'), {
  '.state.json': '{"selection":["x"]}\n',
  'recipes/0.4.0-rc.1.json': '{"r":1}\n',
});
await setFile('sh-runtime/scripts/run.mjs', '// skills.sh local edit\n');

await define(SH, {
  'skills/sh-runtime/SKILL.md': skillMd('sh-runtime', SH_DESC, 'Skills.sh v2 body.'),
  'skills/sh-runtime/scripts/run.mjs': 'export const v = 2;\n',
  'skills/sh-runtime/scripts/new.mjs': 'export const n = 2;\n',
  'skills/sh-runtime/.state.json': '{"selection":["upstream"]}\n',
});
h = handlers();
up = await checkUpdates(h);
v = up.updates['sh-runtime'];
check('the skills.sh release and the real edit are both reported',
  v !== undefined && v.status === 'update' && v.locallyModified === true, JSON.stringify(v));
const refusedSh = await upd(h, { name: 'sh-runtime' });
check('the skills.sh update over a real edit is refused',
  refusedSh.ok === false && refusedSh.locallyModified === true, JSON.stringify(refusedSh));
const forcedSh = await upd(h, { name: 'sh-runtime', force: true });
check('the confirmed skills.sh update applies',
  forcedSh.ok === true && forcedSh.upToDate === false && forcedSh.replacedLocalChanges === true,
  JSON.stringify(forcedSh));
check('the new content arrived and the old local edit is gone',
  (await read('sh-runtime/SKILL.md')).includes('Skills.sh v2 body.')
    && (await read('sh-runtime/scripts/run.mjs')).includes('v = 2')
    && !(await read('sh-runtime/scripts/run.mjs')).includes('skills.sh local edit')
    && exists('sh-runtime/scripts/new.mjs')
    && !exists('sh-runtime/scripts/old.mjs'));
check('the skills.sh runtime state survived and kept its contents',
  (await readMaybe('sh-runtime/.state.json')) === '{"selection":["x"]}\n'
    && (await readMaybe('sh-runtime/recipes/0.4.0-rc.1.json')) === '{"r":1}\n');
up = await checkUpdates(h);
check('afterwards the skills.sh skill is current and not locally edited',
  up.updates['sh-runtime'].status === 'current'
    && up.updates['sh-runtime'].locallyModified === false,
  JSON.stringify(up.updates['sh-runtime']));

await setFile('sh-runtime/.state.json', '{"selection":["y"]}\n');
await define(SH, {
  'skills/sh-runtime/SKILL.md': skillMd('sh-runtime', SH_DESC, 'Skills.sh v3 body.'),
  'skills/sh-runtime/scripts/run.mjs': 'export const v = 3;\n',
  'skills/sh-runtime/scripts/new.mjs': 'export const n = 3;\n',
});
up = await checkUpdates(h);
v = up.updates['sh-runtime'];
check('an upstream move with only runtime changes locally is not a local edit',
  v !== undefined && v.status === 'update' && v.locallyModified === false, JSON.stringify(v));
const appliedSh = await upd(h, { name: 'sh-runtime' });
check('so the skills.sh update applies without a force confirmation',
  appliedSh.ok === true && appliedSh.upToDate === false, JSON.stringify(appliedSh));
check('v3 content arrived and the runtime state is still there',
  (await read('sh-runtime/scripts/run.mjs')).includes('v = 3')
    && (await read('sh-runtime/.state.json')) === '{"selection":["y"]}\n');

await setFile('sh-runtime/.state.json', '{"selection":["z"]}\n');
r = await runInstall(h, { source: SH, skillId: 'sh-runtime', target: 'global' });
check('a same-source skills.sh reinstall keeps runtime state', r.ok === true, r.error);
check('and the kept state is the latest one',
  (await read('sh-runtime/.state.json')) === '{"selection":["z"]}\n'
    && (await read('sh-runtime/scripts/run.mjs')).includes('v = 3'));

console.log('\n== upstream content still covers runtime-named files');
const UR = 'acme/upstream-runtime';
const UR_SKILL = skillMd('ur', 'Upstream ships runtime-named files.', 'UR body.');
await define(UR, {
  'skills/ur/SKILL.md': UR_SKILL,
  'skills/ur/recipes/up-1.json': '{"v":1}\n',
  'skills/ur/.state.json': '{"v":1}\n',
});
r = await runInstall(h, { source: UR, skillId: 'ur', target: 'global' });
check('a skill whose upstream ships runtime-named files installs', r.ok === true, r.error);
h = handlers();
up = await checkUpdates(h);
v = up.updates.ur;
check('the shipped runtime-named files are part of the current baseline',
  v !== undefined && v.status === 'current' && v.locallyModified === false, JSON.stringify(v));

await define(UR, {
  'skills/ur/SKILL.md': UR_SKILL,
  'skills/ur/recipes/up-1.json': '{"v":2}\n',
  'skills/ur/.state.json': '{"v":2}\n',
});
up = await checkUpdates(h);
v = up.updates.ur;
check('an upstream change to a runtime-named file is still an update',
  v !== undefined && v.status === 'update', JSON.stringify(v));
check('and is not a local edit', v !== undefined && v.locallyModified === false, JSON.stringify(v));

await setFile('ur/.state.json', '{"v":"changed by the skill"}\n');
up = await checkUpdates(h);
v = up.updates.ur;
check('a shipped runtime-named file rewritten by the skill is not a local edit',
  v !== undefined && v.locallyModified === false, JSON.stringify(v));

console.log('\n== records from older builds stay compatible');
// The common old shape: `hash` was taken before any runtime files existed. The
// new field is absent, so the runtime-free local digest must still match `hash`.
const OLD = 'acme/legacy';
await define(OLD, {
  'skills/legacy/SKILL.md': skillMd('legacy', 'An older record.', 'Legacy body.'),
  'skills/legacy/scripts/a.mjs': 'export const a = 1;\n',
});
r = await runInstall(h, { source: OLD, skillId: 'legacy', target: 'global' });
check('the older-shape skill installs', r.ok === true, r.error);
let mf = await manifest();
delete mf.skills.legacy.hashNoRuntime;
await writeManifest(mf);
await put(join(globalRoot, 'legacy'), {
  '.state.json': '{"legacy":true}\n',
  'recipes/0.4.0-rc.1.json': '{"legacy":true}\n',
});
h = handlers();
up = await checkUpdates(h);
v = up.updates.legacy;
check('an old record without the runtime-free field ignores generated runtime files',
  v !== undefined && v.locallyModified === false && v.status === 'current', JSON.stringify(v));
await setFile('legacy/scripts/a.mjs', 'export const a = 2; // real edit\n');
up = await checkUpdates(h);
check('and still flags a real edit on that old record',
  up.updates.legacy !== undefined && up.updates.legacy.locallyModified === true,
  JSON.stringify(up.updates.legacy));

// The other old shape: `hash` was taken while upstream itself shipped a
// runtime-named file. With that file untouched, the full local digest still
// matches the old baseline, so it is not misread as an edit either.
const OLD_RT = 'acme/legacy-runtime';
await define(OLD_RT, {
  'skills/legacy-rt/SKILL.md': skillMd('legacy-rt', 'An older record with a shipped runtime file.', 'Legacy RT body.'),
  'skills/legacy-rt/recipes/up-1.json': '{"v":1}\n',
});
r = await runInstall(h, { source: OLD_RT, skillId: 'legacy-rt', target: 'global' });
check('the second older-shape skill installs', r.ok === true, r.error);
mf = await manifest();
delete mf.skills['legacy-rt'].hashNoRuntime;
await writeManifest(mf);
h = handlers();
up = await checkUpdates(h);
v = up.updates['legacy-rt'];
check('an old baseline that included an upstream runtime file is not a false edit',
  v !== undefined && v.locallyModified === false && v.status === 'current', JSON.stringify(v));
check('that old record is silently given the runtime-free baseline',
  typeof (await manifest()).skills['legacy-rt'].hashNoRuntime === 'string'
    && v.rebased !== true, JSON.stringify(v));
await setFile('legacy-rt/.state.json', '{"v":"rewritten by the skill"}\n');
up = await checkUpdates(h);
v = up.updates['legacy-rt'];
check('and a later rewrite of that shipped runtime file is not a false edit either',
  v !== undefined && v.locallyModified === false, JSON.stringify(v));

console.log('');
await rm(root, { recursive: true, force: true });
if (failed.length > 0) {
  console.log('OK: ' + passed + ' checks — FAILED: ' + failed.length + ' (' + failed.join('; ') + ')');
  process.exitCode = 1;
} else {
  console.log('OK: ' + passed + ' checks — runtime artifacts are not edits, and updates keep them.');
}
