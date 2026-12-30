/**
 * Project scope: the panel must read a workspace's directory from the place
 * DSH actually keeps it, and a write target must never be a made-up path.
 *
 * A Workspace has no `path` field — its directory is
 * `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`. The
 * old bootstrap read `w.path`, so every project scope became the string
 * "undefined" and installs into a project could land under `<cwd>/undefined`.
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

const cacheRoot = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-scope-'));
const realDir = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-ws-'));
const legacyDir = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-legacy-'));
const existingProject = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-proj-'));

// The shape of a module workspace: id, title, environment ids. No `path`.
const realWorkspace = { id: 'ws-real', title: 'Demo project', defaultEnvironmentId: 'env-1' };
// An older registry (and older test doubles) only exposed `path`.
const legacyWorkspace = { id: 'ws-legacy', title: 'Legacy', path: legacyDir };
// A workspace whose environment cannot be resolved must be dropped, not
// stringified into "undefined".
const brokenWorkspace = { id: 'ws-broken', title: 'Broken', defaultEnvironmentId: 'missing' };

const ctx = {
  get(name) {
    if (name !== 'workspaceRegistry') return undefined;
    return {
      list: () => [realWorkspace, legacyWorkspace, brokenWorkspace],
      environments: {
        mainDirectory(id) {
          if (id === 'env-1') return realDir;
          if (id === 'env-2') throw new Error('environment unavailable');
          return undefined;
        },
      },
    };
  },
  on() { return () => {}; },
  effect(fn) { fn(); },
};
const handlers = createHandlers(ctx, {
  cacheRoot,
  fetch: async () => { throw new Error('offline in test'); },
  run: async () => ({ code: 1, out: '', err: 'offline' }),
});

// ── the directory comes from the environment store ─────────────────────────
const boot = await handlers.bootstrap({});
const projects = boot.ok === true && Array.isArray(boot.projects) ? boot.projects : [];
const real = projects.find((p) => p.id === 'ws-real');
check('bootstrap reads a workspace directory from its default environment',
  real !== undefined && real.path === realDir && real.title === 'Demo project',
  JSON.stringify(real));
check('a registry that only exposes path still works',
  projects.some((p) => p.id === 'ws-legacy' && p.path === legacyDir), JSON.stringify(projects));
check('an unresolvable workspace is left out instead of becoming "undefined"',
  !projects.some((p) => p.id === 'ws-broken') && !projects.some((p) => p.path === 'undefined' || p.path === ''),
  JSON.stringify(projects));
check('every project path is a usable absolute directory',
  projects.length === 2 && projects.every((p) => p.path === realDir || p.path === legacyDir));

// ── writes through a project scope check their target first ─────────────────
const relative = await handlers.install({ source: 'acme/demo', skillId: 'x', target: 'project', projectPath: 'relative/dir' });
check('an install to a relative project path is refused before a job starts',
  relative.ok === false && /absolute/i.test(String(relative.error)), JSON.stringify(relative));
const missingAbs = join(existingProject, 'does-not-exist');
const missing = await handlers.install({ source: 'acme/demo', skillId: 'x', target: 'project', projectPath: missingAbs });
check('an install to a missing project directory is refused before a job starts',
  missing.ok === false && /does not exist/i.test(String(missing.error)), JSON.stringify(missing));
const ghMissing = await handlers['github-install']({ url: 'acme/demo', target: 'project', projectPath: missingAbs });
check('a GitHub install to a missing project directory is refused',
  ghMissing.ok === false && /does not exist/i.test(String(ghMissing.error)), JSON.stringify(ghMissing));

const good = await handlers.install({ source: 'acme/demo', skillId: 'demo', target: 'project', projectPath: existingProject });
check('an install to an existing absolute project directory still starts a job',
  good.ok === true && good.job !== undefined && good.job.projectPath === existingProject,
  JSON.stringify(good).slice(0, 200));
for (let i = 0; i < 50; i += 1) {
  const cur = await handlers.job({ id: good.job.id });
  if (!cur.ok || cur.job.state !== 'running') break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}
console.log('');
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  for (const d of [cacheRoot, realDir, legacyDir, existingProject]) rmSync(d, { recursive: true, force: true });
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — workspace scope paths and project write targets.');
for (const d of [cacheRoot, realDir, legacyDir, existingProject]) rmSync(d, { recursive: true, force: true });
