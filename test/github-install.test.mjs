/**
 * dsh-skills-panel — installing a skill straight from a GitHub repository, and
 * checking / applying updates to it afterwards.
 *
 * Covers the whole contract:
 *
 *   1. Input parsing: owner/repo, github.com links (`.git`, trailing slash),
 *      /tree/<ref>/<path> links, `#<ref>` suffixes (with `/`), and the shapes
 *      that must be refused.
 *   2. Ref resolution: default branch, branch, tag and commit; a branch is
 *      followed, a tag or commit is fixed.
 *   3. Reading a repository: candidates, explicit subpaths, no skills.
 *   4. Install: files and manifest, the GitHub metadata, conflict refusal, and
 *      the force guard for a same-source reinstall of a locally edited copy.
 *   5. Tracking: branch-following entries are checked by path-level commits on
 *      their own branch; fixed versions are not checked at all.
 *   6. Update: content is replaced in place, local edits need `force`, and a
 *      path that moved upstream is an error rather than a new guess.
 *   7. Safety: traversal paths and foreign roots are refused; oversized
 *      archives are rejected; links are not copied.
 *
 * Same fixtures as the other host tests: a mocked api.github.com + codeload,
 * real tarballs, and the real `tar`.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createHandlers } from '../lib/host-core.js';

const exec = promisify(execFile);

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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** --------------------------------------------------------------- fixtures */

const root = await mkdtemp(join(tmpdir(), 'dsh-skills-panel-gh-'));
const envHome = join(root, 'env-home');
const globalRoot = join(envHome, 'skills');
const projectRepo = join(root, 'repo');
const projectSub = join(projectRepo, 'packages', 'app');
const projectRoot = join(projectRepo, '.dsh', 'skills');
await mkdir(globalRoot, { recursive: true });
await mkdir(projectSub, { recursive: true });
await mkdir(join(projectRepo, '.git'), { recursive: true });
process.env.DSH_HOME = envHome;

async function put(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
}

/** A fake GitHub: repos carry refs, each ref carries an archive and commit ids. */
const state = {
  repos: new Map(), // slug -> { defaultBranch, refs: Map(ref -> {archive, head, dirs}) }
  tags: new Set(), // slug + NUL + tag
  noHead: new Set(), // slugs for which codeload HEAD must 404
  apiDown: false,
  calls: { api: [], codeload: [] },
  hugeBuffered: false,
};
const repoEntry = (slug) => {
  if (!state.repos.has(slug)) state.repos.set(slug, { defaultBranch: 'main', refs: new Map() });
  return state.repos.get(slug);
};

/**
 * Define (or replace) one ref of one repository, as a real tarball.
 * `files` are relative to the repository root; `dirs` are the path-level
 * commit ids the fake API reports; `head` is the branch tip.
 */
async function defineRef(slug, ref, files, opts = {}) {
  const repo = repoEntry(slug);
  if (opts.defaultBranch !== undefined) repo.defaultBranch = opts.defaultBranch;
  const base = join(root, 'upstream', slug.replace('/', '_'), ref.replace(/[^A-Za-z0-9._-]/g, '_'));
  await rm(base, { recursive: true, force: true });
  // codeload wraps the tree in `repo-ref/`; the fixture must too, or the
  // pipeline would take the first repository folder as the tree root.
  const top = slug.split('/')[1] + '-' + ref.replace(/[^A-Za-z0-9._-]/g, '-');
  const dir = join(base, top);
  await put(dir, files);
  const tgz = join(root, 'tgz', slug.replace('/', '_') + '@' + ref.replace(/[^A-Za-z0-9._-]/g, '_') + '.tgz');
  await mkdir(dirname(tgz), { recursive: true });
  await exec('tar', ['-czf', tgz, '-C', base, top]);
  const archive = await readFile(tgz);
  const prev = repo.refs.get(ref) || {};
  repo.refs.set(ref, {
    archive,
    head: opts.head !== undefined ? opts.head : (prev.head !== undefined ? prev.head : 'H-' + ref),
    dirs: opts.dirs !== undefined ? opts.dirs : (prev.dirs !== undefined ? prev.dirs : {}),
  });
  if (opts.tag === true) state.tags.add(slug + '\u0000' + ref);
  return repo.refs.get(ref);
}
const skillMd = (name, description, body) =>
  '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body + '\n';

const LIB = 'acme/lib';
await defineRef(LIB, 'main', {
  'README.md': 'A test repository.\n',
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from the main branch.', 'Alpha v1.'),
  'skills/alpha/scripts/run.mjs': 'export const v = 1;\n',
  'skills/beta/SKILL.md': skillMd('beta', 'Beta is second.', 'Beta v1.'),
}, { head: 'H-main-1', dirs: { 'skills/alpha': 'A-main-1', 'skills/beta': 'B-main-1' } });
await defineRef(LIB, 'dev', {
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from the dev branch.', 'Alpha dev v1.'),
}, { head: 'H-dev-1', dirs: { 'skills/alpha': 'A-dev-1' } });
await defineRef(LIB, 'v1', {
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill at tag v1.', 'Alpha tag v1.'),
}, { tag: true, dirs: { 'skills/alpha': 'A-v1' } });
await defineRef(LIB, 'abcdef1', {
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill at commit abcdef1.', 'Alpha commit abcdef1.'),
}, { dirs: { 'skills/alpha': 'A-abcdef1' } });
await defineRef(LIB, 'feature/x', {
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from feature/x.', 'Alpha feature x.'),
}, { head: 'H-feature-x-1', dirs: { 'skills/alpha': 'A-feature-x-1' } });

await defineRef('acme/root', 'trunk', {
  'SKILL.md': skillMd('root-skill', 'A skill at the repository root.', 'Root v1.'),
  'notes.txt': 'root notes\n',
}, { defaultBranch: 'trunk', head: 'HR-1', dirs: {} });

await defineRef('acme/alt', 'main', {
  'skills/alt/SKILL.md': skillMd('alt', 'Alt skill.', 'Alt v1.'),
}, { head: 'H-alt-1', dirs: { 'skills/alt': 'ALT-1' } });
state.noHead.add('acme/alt');

await defineRef('acme/legacy', 'master', {
  'skills/legacy/SKILL.md': skillMd('legacy', 'Legacy skill.', 'Legacy v1.'),
}, { defaultBranch: 'master', head: 'H-legacy-1', dirs: { 'skills/legacy': 'LEG-1' } });
state.noHead.add('acme/legacy');

await defineRef('acme/noskills', 'main', {
  'README.md': 'This repository has no skills at all, only a long enough readme.\n'
    + 'x'.repeat(400) + '\n',
}, { head: 'H-ns-1', dirs: {} });

await defineRef('acme/dupe', 'main', {
  'skills/one/SKILL.md': skillMd('dupe', 'First dupe.', 'Dupe one.'),
  'other/two/SKILL.md': skillMd('dupe', 'Second dupe.', 'Dupe two.'),
}, { head: 'H-dupe-1', dirs: { 'skills/one': 'D1', 'other/two': 'D2' } });

await defineRef('acme/move', 'main', {
  'skills/mover/SKILL.md': skillMd('mover', 'A skill that will move.', 'Mover v1.'),
}, { head: 'H-move-1', dirs: { 'skills/mover': 'MOV-1' } });

await defineRef('acme/bad', 'main', {
  'skills/Upper_Case/SKILL.md': '---\ndescription: No frontmatter name here.\n---\n\nBad name.\n',
  'README.md': 'bad names\n',
}, { head: 'H-bad-1', dirs: { 'skills/Upper_Case': 'BAD-1' } });

// The oversized-archive repo has no archives; codeload answers its header.
repoEntry('acme/huge');

/** ------------------------------------------------------------- fake fetch */

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'x-ratelimit-remaining' ? '57' : null) },
    json: async () => body,
  };
}

const notFound = () => ({ ok: false, status: 404, headers: { get: () => null } });

const fakeFetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://api.github.com/')) {
    state.calls.api.push(u);
    if (state.apiDown) throw new Error('network unreachable');
    const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(u);
    if (m === null) return jsonRes(404, { message: 'Not Found' });
    const slug = m[1];
    const rest = m[2] || '';
    const repo = state.repos.get(slug);
    if (repo === undefined) return jsonRes(404, { message: 'Not Found' });
    if (rest === '') return jsonRes(200, { default_branch: repo.defaultBranch });
    const tagM = /^\/git\/ref\/tags\/(.+)$/.exec(rest);
    if (tagM !== null) {
      const ref = decodeURIComponent(tagM[1]);
      return state.tags.has(slug + '\u0000' + ref)
        ? jsonRes(200, { ref: 'refs/tags/' + ref })
        : jsonRes(404, { message: 'Not Found' });
    }
    if (rest.startsWith('/commits?')) {
      const params = new URLSearchParams(rest.slice('/commits?'.length));
      const refName = params.get('sha') || repo.defaultBranch;
      const entry = repo.refs.get(refName);
      if (entry === undefined) return jsonRes(404, { message: 'Not Found' });
      const path = params.get('path');
      if (path === null) return jsonRes(200, [{ sha: entry.head }]);
      const sha = entry.dirs[path];
      return sha === undefined ? jsonRes(200, []) : jsonRes(200, [{ sha }]);
    }
    return jsonRes(404, { message: 'Not Found' });
  }

  const m = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/(.+)$/.exec(u);
  if (m === null) return notFound();
  const slug = m[1];
  let ref = decodeURIComponent(m[2]);
  state.calls.codeload.push(slug + '@' + ref);
  if (slug === 'acme/huge') {
    return {
      ok: true,
      status: 200,
      headers: {
        get: (k) => (String(k).toLowerCase() === 'content-length'
          ? String(65 * 1024 * 1024) : null),
      },
      arrayBuffer: async () => {
        state.hugeBuffered = true;
        return new ArrayBuffer(0);
      },
    };
  }
  const repo = state.repos.get(slug);
  if (repo === undefined) return notFound();
  if (ref === 'HEAD') {
    if (state.noHead.has(slug)) return notFound();
    ref = repo.defaultBranch;
  }
  const entry = repo.refs.get(ref);
  if (entry === undefined) return notFound();
  const buf = entry.archive;
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
};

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
      if (options.cwd) out.push(...(await catalogue(projectRoot, 'project-dsh')));
      return out;
    },
    async get(name, options = {}) {
      return (await this.list(options)).find((s) => s.name === name);
    },
  },
};

let cacheSeq = 0;
/** A fresh handler per test section, with its own archive cache. */
const handlers = () => {
  cacheSeq += 1;
  return createHandlers(ctx, { cacheRoot: join(root, 'cache-' + cacheSeq), fetch: fakeFetch });
};

const manifest = async (dir) =>
  JSON.parse(await readFile(join(dir, '.skills-panel.json'), 'utf8'));

const settle = async (h, started) => {
  if (!started || !started.ok) return { started, settled: null, result: started };
  let job = started.job;
  for (let i = 0; i < 4000 && job.state === 'running'; i += 1) {
    await sleep(5);
    const poll = await h.job({ id: job.id });
    if (poll.ok) job = poll.job;
  }
  return {
    started,
    settled: job,
    result: job.state === 'done' ? job.result : { ok: false, error: job.error || 'the job never settled' },
  };
};

/** Run a GitHub install and return `{started, settled, result}`. */
const ghInstall = async (h, args) => settle(h, await h['github-install'](args));

const inspect = async (h, url) => h['github-inspect']({ url });

/** ------------------------------------------------------------------ URL parsing, inspection */

console.log('== reading a repository: forms, refs, candidates');
const h1 = handlers();
let r = await inspect(h1, 'acme/lib');
check('owner/repo reads the default branch', r.ok === true && r.source === 'acme/lib'
  && r.refKind === 'branch' && r.refName === 'main' && r.follow === true, JSON.stringify(r).slice(0, 200));
check('the default branch was asked of the API',
  state.calls.api.some((u) => /\/repos\/acme\/lib$/.test(u)));
check('and its archive was fetched by that branch name',
  state.calls.codeload.includes('acme/lib@main'));
check('every skill folder with a SKILL.md is a candidate', r.ok === true && r.candidates.length === 2,
  JSON.stringify(r.candidates));
check('candidates carry name, path and description',
  r.ok === true && r.candidates[0].name === 'alpha' && r.candidates[0].rel === 'skills/alpha'
    && r.candidates[0].description === 'Alpha skill from the main branch.'
    && r.candidates[1].name === 'beta' && r.candidates[1].rel === 'skills/beta'
    && r.candidates[1].description === 'Beta is second.',
  JSON.stringify(r.candidates));

for (const url of ['https://github.com/acme/lib', 'https://github.com/acme/lib/',
  'https://github.com/acme/lib.git', 'https://github.com/acme/lib.git/']) {
  r = await inspect(h1, url);
  check('accepted URL form: ' + url, r.ok === true && r.source === 'acme/lib'
    && r.refName === 'main' && r.candidates.length === 2, r.error);
}

r = await inspect(h1, 'https://github.com/acme/lib/tree/main/skills/alpha');
check('a /tree/ link names one candidate', r.ok === true && r.candidates.length === 1
  && r.candidates[0].rel === 'skills/alpha' && r.refName === 'main', JSON.stringify(r).slice(0, 200));

r = await inspect(h1, 'https://github.com/acme/lib/tree/main/skills/alpha#dev');
check('a #ref overrides the /tree/ ref segment', r.ok === true && r.refName === 'dev'
  && r.follow === true && r.candidates[0].description === 'Alpha skill from the dev branch.',
  JSON.stringify(r).slice(0, 200));

r = await inspect(h1, 'acme/lib#dev');
check('a branch suffix is followed', r.ok === true && r.refKind === 'branch'
  && r.refName === 'dev' && r.follow === true
  && r.candidates[0].description === 'Alpha skill from the dev branch.', JSON.stringify(r).slice(0, 200));

r = await inspect(h1, 'acme/lib#v1');
check('a tag suffix is a tag and is fixed', r.ok === true && r.refKind === 'tag'
  && r.refName === 'v1' && r.follow === false, JSON.stringify(r).slice(0, 200));

r = await inspect(h1, 'acme/lib#abcdef1');
check('a hex suffix is a commit and is fixed', r.ok === true && r.refKind === 'commit'
  && r.refName === 'abcdef1' && r.follow === false, JSON.stringify(r).slice(0, 200));
check('a commit is never looked up as a tag',
  !state.calls.api.some((u) => /\/git\/ref\/tags\/abcdef1$/.test(u)));

r = await inspect(h1, 'acme/lib#feature/x');
check('a #ref may contain /', r.ok === true && r.refKind === 'branch'
  && r.refName === 'feature/x' && r.follow === true && r.candidates.length === 1,
  JSON.stringify(r).slice(0, 200));

const beforeReject = { api: state.calls.api.length, codeload: state.calls.codeload.length };
const refused = [
  'https://gitlab.com/acme/lib',
  'http://github.com/acme/lib',
  'https://www.github.com/acme/lib',
  'https://github.com/acme/lib/blob/main/SKILL.md',
  'https://github.com/acme/lib/extra',
  'https://github.com/acme/lib?tab=readme',
  'acme/lib/extra',
  'acme/lib#',
  'acme/lib#a/../b',
  'acme/lib#bad ref',
  'acme/lib#feature/x?x=1',
  '../lib',
  '/lib',
  'acme/',
  'acme//lib',
  'https://github.com/acme/lib/tree/main/../x',
  'https://github.com/acme/lib/tree/',
  'git@github.com:acme/lib.git',
  'acme',
  'https://github.com/acme',
  '',
  'acme/lib#-',
  'acme/lib#.hidden',
];
for (const url of refused) {
  r = await inspect(h1, url);
  check('refused: ' + (url === '' ? '(empty)' : url),
    r.ok === false && typeof r.error === 'string' && r.error !== '', JSON.stringify(r));
}
check('a refused input makes no request at all',
  state.calls.api.length === beforeReject.api && state.calls.codeload.length === beforeReject.codeload,
  (state.calls.api.length - beforeReject.api) + ' api, '
    + (state.calls.codeload.length - beforeReject.codeload) + ' archives');

r = await inspect(h1, 'acme/lib#deadbee');
check('a hex id that does not exist fails as a commit', r.ok === false
  && /no archive for acme\/lib at ref "deadbee"/.test(String(r.error)), r.error);

r = await inspect(h1, 'https://github.com/acme/lib/tree/main/skills');
check('a /tree/ folder without its own SKILL.md is refused with a clear error',
  r.ok === false && /No SKILL.md directly inside "skills"/.test(String(r.error)), r.error);

r = await inspect(h1, 'https://github.com/acme/lib/tree/main/docs');
check('a /tree/ folder that does not exist is refused', r.ok === false
  && /No SKILL.md directly inside "docs"/.test(String(r.error)), r.error);

r = await inspect(h1, 'acme/noskills');
check('a repository with no skill is an explicit error', r.ok === false
  && /No SKILL.md found in acme\/noskills/.test(String(r.error)), r.error);

r = await inspect(h1, 'acme/root');
check('a root-level SKILL.md is a candidate with rel ""', r.ok === true
  && r.candidates.length === 1 && r.candidates[0].rel === ''
  && r.candidates[0].name === 'root-skill'
  && r.candidates[0].description === 'A skill at the repository root.', JSON.stringify(r));

console.log('\n== the default branch when the API cannot answer');
state.apiDown = true;
const hDown = handlers();
r = await inspect(hDown, 'acme/lib');
check('codeload HEAD carries the read when the repo API is down', r.ok === true
  && r.refName === 'HEAD' && r.refKind === 'branch' && r.follow === true, JSON.stringify(r).slice(0, 200));
r = await inspect(hDown, 'acme/alt');
check('HEAD then main is tried when HEAD has no archive', r.ok === true && r.refName === 'main',
  JSON.stringify(r).slice(0, 200));
r = await inspect(hDown, 'acme/legacy');
check('HEAD, main and master are all tried', r.ok === true && r.refName === 'master',
  JSON.stringify(r).slice(0, 200));
check('the fallback requests really were HEAD, then main, then master',
  state.calls.codeload.includes('acme/legacy@HEAD')
    && state.calls.codeload.includes('acme/legacy@main')
    && state.calls.codeload.includes('acme/legacy@master'));
state.apiDown = false;

console.log('\n== a plain tag is not mistaken for a branch');
const h2 = handlers();
r = await inspect(h2, 'https://github.com/acme/lib/tree/main/skills/alpha');
check('a /tree/ link with no # uses its ref segment as a branch', r.ok === true
  && r.refKind === 'branch' && r.refName === 'main');

console.log('\n== an oversized archive is refused before it is read');
const hHuge = handlers();
const codeloadBefore = state.calls.codeload.length;
r = await inspect(hHuge, 'acme/huge');
check('the declared length above 64 MiB is refused', r.ok === false
  && /byte limit/.test(String(r.error)), r.error);
check('and no body was buffered from it', state.hugeBuffered === false);
check('the oversized archive was not retried', state.calls.codeload.length === codeloadBefore + 1,
  String(state.calls.codeload.length - codeloadBefore));

/** ------------------------------------------------------------------ install + tracking */

console.log('\n== install from a branch, and track it');
const h = handlers();
await inspect(h, 'acme/lib');
const alphaRun = await ghInstall(h, { url: 'acme/lib', path: 'skills/alpha', target: 'global' });
check('github-install answers with a job before the work starts',
  alphaRun.started.ok === true && alphaRun.started.job.kind === 'install'
    && alphaRun.started.job.state === 'running', JSON.stringify(alphaRun.started).slice(0, 200));
check('its row key is source@ref/path', alphaRun.started.job.key === 'acme/lib@main/skills/alpha',
  alphaRun.started.job.key);
check('the job succeeds', alphaRun.result.ok === true && alphaRun.result.name === 'alpha',
  JSON.stringify(alphaRun.result));
check('the skill lands in the target root', alphaRun.result.dir === join(globalRoot, 'alpha'));
check('the files are copied', existsSync(join(globalRoot, 'alpha', 'SKILL.md'))
  && existsSync(join(globalRoot, 'alpha', 'scripts', 'run.mjs')));
check('the content is what the branch holds',
  (await readFile(join(globalRoot, 'alpha', 'SKILL.md'), 'utf8')).includes('Alpha v1.'));
let mf = await manifest(globalRoot);
let rec = mf.skills.alpha;
check('the record identifies the skill by its repository path',
  rec.source === 'acme/lib' && rec.skillPath === 'skills/alpha/SKILL.md'
    && rec.skillId === 'alpha', JSON.stringify(rec));
check('the record carries the GitHub identity',
  rec.origin === 'github' && rec.refKind === 'branch' && rec.refName === 'main'
    && rec.follow === true && rec.mode === 'install', JSON.stringify(rec));
check('the record carries both baselines and the commit ids',
  typeof rec.hash === 'string' && rec.hashVersion === 3
    && typeof rec.upstreamHash === 'string' && rec.upstreamVersion === 1
    && rec.repoHead === 'H-main-1' && rec.skillSha === 'A-main-1', JSON.stringify(rec));

let listed = await h.list({});
let rowA = listed.ok ? listed.skills.find((s) => s.name === 'alpha') : undefined;
check('list exposes the GitHub metadata for that row',
  rowA !== undefined && rowA.github !== undefined && rowA.github.source === 'acme/lib'
    && rowA.github.path === 'skills/alpha' && rowA.github.refName === 'main'
    && rowA.github.refKind === 'branch' && rowA.github.follow === true
    && rowA.github.pinned === false, JSON.stringify(rowA && rowA.github));
check('a skill without that record has no GitHub metadata',
  listed.ok && listed.skills.every((s) => s.name === 'alpha' || s.github === undefined));

// The cheap check, on the branch this entry follows.
state.calls.api.length = 0;
state.calls.codeload.length = 0;
let up = await h['check-updates']({});
check('the check asks the followed branch for its tip',
  state.calls.api.some((u) => /\/repos\/acme\/lib\/commits\?sha=main&per_page=1$/.test(u)),
  state.calls.api.join(' | '));
check('an unmoved branch is current', up.updates.alpha !== undefined
  && up.updates.alpha.status === 'current', JSON.stringify(up.updates));
check('and the check downloads nothing', state.calls.codeload.length === 0,
  state.calls.codeload.join(', '));

// Move only alpha's directory on main; beta must stay current.
await defineRef(LIB, 'main', {
  'README.md': 'A test repository.\n',
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from the main branch.', 'Alpha v2.'),
  'skills/alpha/scripts/run.mjs': 'export const v = 2;\n',
  'skills/beta/SKILL.md': skillMd('beta', 'Beta is second.', 'Beta v1.'),
}, { head: 'H-main-2', dirs: { 'skills/alpha': 'A-main-2', 'skills/beta': 'B-main-1' } });
state.calls.api.length = 0;
state.calls.codeload.length = 0;
up = await h['check-updates']({});
check('a moved skill directory is an update', up.updates.alpha !== undefined
  && up.updates.alpha.status === 'update', JSON.stringify(up.updates.alpha));
check('the directory question is asked at the followed branch',
  state.calls.api.some((u) => /\/commits\?path=skills%2Falpha&sha=main&per_page=1$/.test(u)),
  state.calls.api.join(' | '));
check('an untracked sibling skill is not dragged into the check',
  up.updates.beta === undefined, JSON.stringify(up.updates.beta));
check('the check still downloads nothing', state.calls.codeload.length === 0,
  state.calls.codeload.join(', '));
check('the moved ids are recorded', (await manifest(globalRoot)).skills.alpha.repoHead === 'H-main-2'
  && (await manifest(globalRoot)).skills.alpha.skillSha === 'A-main-2');

console.log('\n== update applies the followed branch, bypassing the TTL');
const codeloadBeforeUpdate = state.calls.codeload.length;
const updated = await settle(h, await h.update({ name: 'alpha' }));
check('update succeeds', updated.result.ok === true && updated.result.upToDate === false,
  JSON.stringify(updated.result));
check('the new content arrives', (await readFile(join(globalRoot, 'alpha', 'SKILL.md'), 'utf8')).includes('Alpha v2.')
  && (await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('v = 2'));
check('update re-read the archive despite the fresh cache from the install',
  state.calls.codeload.length > codeloadBeforeUpdate, String(state.calls.codeload.length));
rec = (await manifest(globalRoot)).skills.alpha;
check('the record keeps its GitHub identity and the new ids',
  rec.origin === 'github' && rec.refKind === 'branch' && rec.refName === 'main'
    && rec.follow === true && rec.skillPath === 'skills/alpha/SKILL.md'
    && rec.repoHead === 'H-main-2' && rec.skillSha === 'A-main-2', JSON.stringify(rec));
check('the check is current again after the update',
  (await h['check-updates']({})).updates.alpha.status === 'current');

console.log('\n== local edits guard both update and the same-source reinstall');
await writeFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'export const v = 999; // mine\n', 'utf8');
await defineRef(LIB, 'main', {
  'README.md': 'A test repository.\n',
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from the main branch.', 'Alpha v3.'),
  'skills/alpha/scripts/run.mjs': 'export const v = 3;\n',
  'skills/beta/SKILL.md': skillMd('beta', 'Beta is second.', 'Beta v1.'),
}, { head: 'H-main-3', dirs: { 'skills/alpha': 'A-main-3', 'skills/beta': 'B-main-1' } });
const refusedUpdate = await settle(h, await h.update({ name: 'alpha' }));
check('update without force refuses to discard the edit',
  refusedUpdate.result.ok === false && refusedUpdate.result.locallyModified === true,
  JSON.stringify(refusedUpdate.result));
check('the edit is still there',
  (await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('mine'));

const refusedReinstall = await ghInstall(h, { url: 'acme/lib', path: 'skills/alpha', target: 'global' });
check('reinstalling the same source and path without force also refuses',
  refusedReinstall.result.ok === false && refusedReinstall.result.locallyModified === true,
  JSON.stringify(refusedReinstall.result));
check('and nothing on disk changed',
  (await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('mine'));

const forcedReinstall = await ghInstall(h, {
  url: 'acme/lib', path: 'skills/alpha', target: 'global', force: true,
});
check('force replaces the local copy', forcedReinstall.result.ok === true
  && forcedReinstall.result.name === 'alpha', JSON.stringify(forcedReinstall.result));
check('the new upstream content is in place, the edit is gone',
  (await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('v = 3')
    && !(await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('mine'));
check('the reinstall records the new ids',
  (await manifest(globalRoot)).skills.alpha.skillSha === 'A-main-3');

await writeFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'export const v = 1000; // mine again\n', 'utf8');
await defineRef(LIB, 'main', {
  'README.md': 'A test repository.\n',
  'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill from the main branch.', 'Alpha v4.'),
  'skills/alpha/scripts/run.mjs': 'export const v = 4;\n',
  'skills/beta/SKILL.md': skillMd('beta', 'Beta is second.', 'Beta v1.'),
}, { head: 'H-main-4', dirs: { 'skills/alpha': 'A-main-4', 'skills/beta': 'B-main-1' } });
const forcedUpdate = await settle(h, await h.update({ name: 'alpha', force: true }));
check('update with force proceeds after the confirmation',
  forcedUpdate.result.ok === true && forcedUpdate.result.upToDate === false
    && forcedUpdate.result.replacedLocalChanges === true, JSON.stringify(forcedUpdate.result));
check('and the edit is gone',
  !(await readFile(join(globalRoot, 'alpha', 'scripts', 'run.mjs'), 'utf8')).includes('mine again'));

/** ------------------------------------------------------------------ conflicts and identity */

console.log('\n== a folder of the same name from somewhere else is never overwritten');
await put(join(globalRoot, 'beta'), { 'SKILL.md': skillMd('beta', 'My own beta.', 'My manual beta.') });
const conflict = await ghInstall(h, { url: 'acme/lib', path: 'skills/beta', target: 'global' });
check('installing over a hand-made folder is refused', conflict.result.ok === false
  && /Refusing to overwrite/.test(String(conflict.result.error)), JSON.stringify(conflict.result));
check('the hand-made folder is untouched',
  (await readFile(join(globalRoot, 'beta', 'SKILL.md'), 'utf8')).includes('My manual beta.'));
const conflictForce = await ghInstall(h, {
  url: 'acme/lib', path: 'skills/beta', target: 'global', force: true,
});
check('force does not override a different origin', conflictForce.result.ok === false
  && /Refusing to overwrite/.test(String(conflictForce.result.error)), JSON.stringify(conflictForce.result));
check('the hand-made folder is still untouched',
  (await readFile(join(globalRoot, 'beta', 'SKILL.md'), 'utf8')).includes('My manual beta.'));

const hDupe = handlers();
const firstDupe = await ghInstall(hDupe, { url: 'acme/dupe', path: 'skills/one', target: 'global' });
check('the first path installs', firstDupe.result.ok === true
  && firstDupe.result.dir === join(globalRoot, 'dupe'), JSON.stringify(firstDupe.result));
const secondDupe = await ghInstall(hDupe, { url: 'acme/dupe', path: 'other/two', target: 'global' });
check('same repository but a different path is not the same origin', secondDupe.result.ok === false
  && /Refusing to overwrite/.test(String(secondDupe.result.error)), JSON.stringify(secondDupe.result));
const secondDupeForce = await ghInstall(hDupe, {
  url: 'acme/dupe', path: 'other/two', target: 'global', force: true,
});
check('not even with force', secondDupeForce.result.ok === false
  && /Refusing to overwrite/.test(String(secondDupeForce.result.error)), JSON.stringify(secondDupeForce.result));
check('the first path still owns the folder',
  (await readFile(join(globalRoot, 'dupe', 'SKILL.md'), 'utf8')).includes('Dupe one.'));

/** ------------------------------------------------------------------ root skill, project target, foreign root */

console.log('\n== a root skill, the project target, and a foreign root in the request');
const outsideRoot = join(root, 'outside-skills');
const hRoot = handlers();
const rootRun = await ghInstall(hRoot, {
  url: 'https://github.com/acme/root', path: '', target: 'global', rootOverride: outsideRoot,
});
check('a root skill installs with path ""', rootRun.result.ok === true
  && rootRun.result.name === 'root-skill'
  && rootRun.result.dir === join(globalRoot, 'root-skill'), JSON.stringify(rootRun.result));
check('the final job key names the root skill',
  rootRun.settled.key === 'acme/root@trunk/root-skill', rootRun.settled.key);
check('a rootOverride in the request reaches nothing',
  !existsSync(outsideRoot), outsideRoot);
rec = (await manifest(globalRoot)).skills['root-skill'];
check('the root skill records SKILL.md and an empty skillPath directory',
  rec.skillPath === 'SKILL.md' && rec.skillId === 'root-skill'
    && rec.skillSha === 'HR-1' && rec.repoHead === 'HR-1', JSON.stringify(rec));
listed = await hRoot.list({});
rowA = listed.ok ? listed.skills.find((s) => s.name === 'root-skill') : undefined;
check('list reports the root skill\'s GitHub path as ""',
  rowA !== undefined && rowA.github !== undefined && rowA.github.path === ''
    && rowA.github.refName === 'trunk' && rowA.github.follow === true,
  JSON.stringify(rowA && rowA.github));

const projectRun = await ghInstall(hRoot, {
  url: 'acme/root', path: '', target: 'project', projectPath: projectSub,
});
check('the same skill can also be installed into a project\'s own skills root',
  projectRun.result.ok === true && projectRun.result.dir === join(projectRoot, 'root-skill'),
  JSON.stringify(projectRun.result));
check('the project copy landed under the repository root, not the global root',
  existsSync(join(projectRoot, 'root-skill', 'SKILL.md')));

await defineRef('acme/root', 'trunk', {
  'SKILL.md': skillMd('root-skill', 'A skill at the repository root.', 'Root v2.'),
  'notes.txt': 'root notes\n',
}, { defaultBranch: 'trunk', head: 'HR-2', dirs: {} });
state.calls.api.length = 0;
state.calls.codeload.length = 0;
up = await hRoot['check-updates']({});
check('the root skill is checked against its branch tip', up.updates['root-skill'] !== undefined
  && up.updates['root-skill'].status === 'update', JSON.stringify(up.updates['root-skill']));
check('the branch tip question names trunk, not the default-branch API',
  state.calls.api.some((u) => /\/repos\/acme\/root\/commits\?sha=trunk&per_page=1$/.test(u)),
  state.calls.api.join(' | '));
const rootUpdate = await settle(hRoot, await hRoot.update({ name: 'root-skill' }));
check('the root skill updates by reading SKILL.md at the repository root',
  rootUpdate.result.ok === true && rootUpdate.result.upToDate === false
    && (await readFile(join(globalRoot, 'root-skill', 'SKILL.md'), 'utf8')).includes('Root v2.'),
  JSON.stringify(rootUpdate.result));
check('the root record stays rooted', (await manifest(globalRoot)).skills['root-skill'].skillPath === 'SKILL.md');

/** ------------------------------------------------------------------ pinned versions */

console.log('\n== a fixed tag is installed as-is, never checked, never updated');
const hPin = handlers();
const tagRun = await ghInstall(hPin, { url: 'acme/lib#v1', path: 'skills/alpha', target: 'global' });
check('the tag install replaces the branch copy of the same skill', tagRun.result.ok === true,
  JSON.stringify(tagRun.result));
check('the tag content is what arrived',
  (await readFile(join(globalRoot, 'alpha', 'SKILL.md'), 'utf8')).includes('Alpha tag v1.'));
rec = (await manifest(globalRoot)).skills.alpha;
check('the record says tag, v1, fixed',
  rec.origin === 'github' && rec.refKind === 'tag' && rec.refName === 'v1'
    && rec.follow === false, JSON.stringify(rec));
check('a fixed version has no commit-id baseline to check',
  rec.repoHead === undefined && rec.skillSha === undefined, JSON.stringify(rec));
listed = await hPin.list({});
rowA = listed.ok ? listed.skills.find((s) => s.name === 'alpha') : undefined;
check('list marks the row pinned', rowA !== undefined && rowA.github !== undefined
  && rowA.github.pinned === true && rowA.github.follow === false
  && rowA.github.refKind === 'tag' && rowA.github.refName === 'v1',
  JSON.stringify(rowA && rowA.github));

state.calls.api.length = 0;
state.calls.codeload.length = 0;
up = await hPin['check-updates']({});
check('a fixed entry is not in the check results at all',
  up.ok === true && up.updates.alpha === undefined, JSON.stringify(up.updates.alpha));
check('and no commit question was asked about its fixed ref',
  !state.calls.api.some((u) => /sha=v1/.test(u)), state.calls.api.join(' | '));
check('the check downloaded nothing for it', state.calls.codeload.length === 0,
  state.calls.codeload.join(', '));
check('a check made only of fixed entries still succeeds', up.ok === true);

const pinnedUpdate = await settle(hPin, await hPin.update({ name: 'alpha' }));
check('calling update on a fixed entry is refused with a clear message',
  pinnedUpdate.result.ok === false && /pinned to a fixed/.test(String(pinnedUpdate.result.error)),
  JSON.stringify(pinnedUpdate.result));
check('and the installed tag content is untouched',
  (await readFile(join(globalRoot, 'alpha', 'SKILL.md'), 'utf8')).includes('Alpha tag v1.'));

/** ------------------------------------------------------------------ moved paths, bad slugs */

console.log('\n== a moved path is an error, not a new guess');
const hMove = handlers();
const moveRun = await ghInstall(hMove, { url: 'acme/move', path: 'skills/mover', target: 'global' });
check('the skill installs at its recorded path', moveRun.result.ok === true
  && moveRun.result.dir === join(globalRoot, 'mover'), JSON.stringify(moveRun.result));
await defineRef('acme/move', 'main', {
  'skills/renamed/SKILL.md': skillMd('mover', 'A skill that moved.', 'Mover v2.'),
}, { head: 'H-move-2', dirs: { 'skills/renamed': 'MOV-2' } });
const movedAway = await settle(hMove, await hMove.update({ name: 'mover' }));
check('update names the missing path', movedAway.result.ok === false
  && /skills\/mover\/SKILL\.md/.test(String(movedAway.result.error))
  && /moved or been renamed/.test(String(movedAway.result.error)), JSON.stringify(movedAway.result));
check('the old copy is untouched',
  (await readFile(join(globalRoot, 'mover', 'SKILL.md'), 'utf8')).includes('Mover v1.'));
check('nothing was guessed and installed under a new folder', !existsSync(join(globalRoot, 'renamed')));

console.log('\n== an uninstallable name is refused, not invented');
const hBad = handlers();
r = await inspect(hBad, 'acme/bad');
check('the candidate falls back to the directory name', r.ok === true
  && r.candidates.length === 1 && r.candidates[0].name === 'Upper_Case'
  && r.candidates[0].rel === 'skills/Upper_Case', JSON.stringify(r.candidates));
const badRun = await ghInstall(hBad, { url: 'acme/bad', path: 'skills/Upper_Case', target: 'global' });
check('a name that is not a valid folder slug is refused', badRun.result.ok === false
  && /not a valid folder name/.test(String(badRun.result.error)), JSON.stringify(badRun.result));
check('and nothing was written', !existsSync(join(globalRoot, 'Upper_Case')));

/** ------------------------------------------------------------------ traversal, bad URLs, trust */

console.log('\n== paths and requests cannot escape the skills root');
const hSec = handlers();
const badPaths = ['../evil', 'skills/alpha/../beta', '/etc/passwd', 'C:\\evil', 'C:evil', 'a//b', 'a/./b'];
for (const p of badPaths) {
  const started = await hSec['github-install']({ url: 'acme/lib', path: p, target: 'global' });
  check('refused path: ' + p, started.ok === false && typeof started.error === 'string'
    && started.error !== '', JSON.stringify(started));
}
check('a refused path starts no job and writes nothing',
  !existsSync(join(envHome, 'evil')) && !existsSync(join(root, 'evil')));

const foreignUrl = await hSec['github-install']({
  url: 'https://gitlab.com/acme/lib', path: 'skills/alpha', target: 'global',
});
check('install re-parses the URL and refuses another host', foreignUrl.ok === false, JSON.stringify(foreignUrl));
const blobUrl = await hSec['github-install']({
  url: 'https://github.com/acme/lib/blob/main/SKILL.md', path: 'skills/alpha', target: 'global',
});
check('install refuses a blob link', blobUrl.ok === false, JSON.stringify(blobUrl));
const noProject = await hSec['github-install']({
  url: 'acme/lib', path: 'skills/alpha', target: 'project',
});
check('a project install without a project path is refused', noProject.ok === false,
  JSON.stringify(noProject));
const missingSkill = await hSec['github-install']({
  url: 'acme/lib', path: 'skills/does-not-exist', target: 'global',
});
const missingRun = await settle(hSec, missingSkill);
check('a path that holds no SKILL.md fails inside the job', missingRun.result.ok === false
  && /does-not-exist/.test(String(missingRun.result.error)), JSON.stringify(missingRun.result));

/** ------------------------------------------------------------------ links */

if (process.platform === 'win32') {
  console.log('\n== (skipped: creating a symlink inside an upstream folder needs extra rights on Windows)');
} else {
  console.log('\n== a link inside the archive is neither followed nor copied');
  const secret = join(root, 'secret.txt');
  await writeFile(secret, 'top secret\n', 'utf8');
  await defineRef('acme/links', 'main', {
    'skills/linkskill/SKILL.md': skillMd('linkskill', 'Has a link beside it.', 'Link skill.'),
  }, { head: 'H-links-1', dirs: { 'skills/linkskill': 'L-1' } });
  const treeBase = join(root, 'upstream', 'acme_links', 'main');
  const treeDir = join(treeBase, (await readdir(treeBase))[0]);
  await (await import('node:fs/promises')).symlink(secret, join(treeDir, 'skills', 'linkskill', 'leak.txt'));
  const tgz = join(root, 'tgz', 'acme_links@main.tgz');
  await exec('tar', ['-czf', tgz, '-C', treeBase, (await readdir(treeBase))[0]]);
  const repo = state.repos.get('acme/links');
  repo.refs.get('main').archive = await readFile(tgz);
  const hLinks = handlers();
  const linksRun = await ghInstall(hLinks, { url: 'acme/links', path: 'skills/linkskill', target: 'global' });
  check('the skill installs', linksRun.result.ok === true, JSON.stringify(linksRun.result));
  check('the link is not in the installed copy',
    !existsSync(join(globalRoot, 'linkskill', 'leak.txt')));
  check('and its target is untouched', (await readFile(secret, 'utf8')) === 'top secret\n');
}

/** ------------------------------------------------------------------ native ctx.jobs */

console.log('\n== a GitHub install is a native ctx.jobs job when the host has that registry');
{
  const nativeCache = join(root, 'cache-native');
  let startedSpec = null;
  let seq = 0;
  const recs = new Map();
  const registry = {
    start(spec) {
      startedSpec = spec;
      const id = 'skills-install-gh-' + (++seq);
      const rec = {
        id, kind: spec.kind, status: 'running', progress: undefined,
        startedAt: Date.now(), finishedAt: undefined,
      };
      recs.set(id, rec);
      const handle = { id, updateProgress(line) { rec.progress = line; }, append() {} };
      const hooks = spec.run(handle);
      Promise.resolve(hooks.done).then((outcome) => {
        rec.status = outcome.status;
        rec.finishedAt = Date.now();
      });
      return id;
    },
    get(id) {
      const rec = recs.get(id);
      if (!rec) throw new Error('no such job: ' + id);
      return {
        id: rec.id, kind: rec.kind, status: rec.status, progress: rec.progress,
        startedAt: rec.startedAt, finishedAt: rec.finishedAt,
      };
    },
    list() { return [...recs.values()].map((rec) => this.get(rec.id)); },
    remove(id) { recs.delete(id); },
    kill() { return 'requested'; },
  };
  const nctx = {
    get(name) { if (name === 'jobs') return registry; return ctx.get(name); },
    effect: (fn) => { fn(); return () => {}; },
    on: () => () => {},
    skills: ctx.skills,
  };
  const hN = createHandlers(nctx, { cacheRoot: nativeCache, fetch: fakeFetch });
  const started = await hN['github-install']({
    url: 'acme/lib#dev', path: 'skills/alpha', target: 'global', projectPath: '',
  });
  check('the handler answers with the native job record', started.ok === true
    && started.job.id === 'skills-install-gh-1' && started.job.state === 'running',
    JSON.stringify(started).slice(0, 200));
  check('it is registered as a skills-install job for that skill',
    startedSpec !== null && startedSpec.kind === 'skills-install' && startedSpec.label === 'alpha');
  check('its wire key is source@ref/path from the start', started.job.key === 'acme/lib@dev/skills/alpha',
    started.job.key);
  let done = null;
  for (let i = 0; i < 4000; i += 1) {
    await sleep(5);
    if (registry.get(started.job.id).status !== 'running') {
      done = (await hN.job({ id: started.job.id })).job;
      break;
    }
  }
  check('the native job settles with the install result', done !== null && done.state === 'done'
    && done.result !== null && done.result.ok === true && done.result.name === 'alpha',
    JSON.stringify(done).slice(0, 220));
  check('and its key never changed', done !== null && done.key === 'acme/lib@dev/skills/alpha',
    done && done.key);
  check('the job is listed by the panel\'s jobs endpoint',
    (await hN.jobs({})).jobs.some((j) => j.id === 'skills-install-gh-1'));
}

console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — GitHub URL parsing and refs, inspection, install, conflicts, pinned versions, branch-following updates, path safety.');
