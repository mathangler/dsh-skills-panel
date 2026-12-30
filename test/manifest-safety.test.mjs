/**
 * The manifest is the only record of where installed skills came from and what
 * their baselines are. A torn read during a concurrent write used to look like
 * an empty manifest, and the next check wrote that emptiness back over every
 * record. A manifest that exists but cannot be parsed must be left alone.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandlers } from '../lib/host-core.js';

let passed = 0;
const failed = [];
const check = (name, ok, detail) => {
  if (ok) { passed += 1; console.log('ok   ' + name); }
  else { failed.push(name); console.error('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail)); }
};

const root = mkdtempSync(join(tmpdir(), 'dsh-skills-panel-manifest-'));
const envHome = join(root, 'home');
const skillsRoot = join(envHome, 'skills');
const cacheRoot = join(root, 'cache');
mkdirSync(join(skillsRoot, 'alpha'), { recursive: true });
mkdirSync(cacheRoot, { recursive: true });
writeFileSync(join(skillsRoot, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: a.\n---\n\nAlpha.\n', 'utf8');
process.env.DSH_HOME = envHome;

const manifestPath = join(skillsRoot, '.skills-panel.json');
const item = {
  name: 'alpha',
  description: 'a.',
  whenToUse: undefined,
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'user-dsh',
  provider: 'filesystem',
  path: join(skillsRoot, 'alpha', 'SKILL.md'),
  resourceBase: { kind: 'directory', path: join(skillsRoot, 'alpha') },
};
const ctx = {
  get(name) {
    if (name === 'agents') return { list: () => [], get: () => undefined };
    if (name === 'workspaceRegistry') return { list: () => [] };
    return undefined;
  },
  on() { return () => {}; },
  effect(fn) { fn(); },
  skills: {
    list: async () => [item],
    snapshot: async () => ({ skills: [item], complete: true }),
    get: async () => undefined,
  },
};
const offline = async () => ({
  ok: false, status: 503,
  headers: { get: () => null },
  json: async () => ({}),
  text: async () => 'offline',
  arrayBuffer: async () => new ArrayBuffer(0),
});
const handlers = createHandlers(ctx, { cacheRoot, fetch: offline });

const record = {
  source: 'acme/repo', skillId: 'alpha', branch: 'HEAD', skillPath: 'skills/alpha/SKILL.md',
  hash: 'aaaa', hashNoRuntime: 'aaaa', hashVersion: 3,
  upstreamHash: 'aaaa', upstreamVersion: 1, upstreamAt: '1',
  mode: 'install', at: '1',
};
const valid = { version: 1, skills: { alpha: record }, lastCheckAt: '1', lastCheckResults: {} };
writeFileSync(manifestPath, JSON.stringify(valid, null, 2), 'utf8');

// ── a torn manifest is refused, not treated as empty ───────────────────────
const torn = '{"version":1,"skills":{"alpha":{"source":"acme/repo"';
writeFileSync(manifestPath, torn, 'utf8');
const refused = await handlers['check-updates']({ force: true });
check('a check refuses to proceed while the manifest is unreadable',
  refused.ok === false && /could not be read/i.test(String(refused.error)), JSON.stringify(refused));
check('the unreadable manifest is left exactly as it was',
  readFileSync(manifestPath, 'utf8') === torn);
check('no temporary manifest file is left behind', !readdirSync(skillsRoot).some((n) => n.endsWith('.tmp')));

// ── a valid manifest keeps every record through a check ────────────────────
writeFileSync(manifestPath, JSON.stringify(valid, null, 2), 'utf8');
const checked = await handlers['check-updates']({ force: true });
let after = null;
try { after = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (e) { after = null; }
check('a check on a readable manifest still answers', checked.ok === true, JSON.stringify(checked).slice(0, 200));
check('the skill record survives the check write',
  after !== null && after.skills && after.skills.alpha && after.skills.alpha.source === 'acme/repo',
  JSON.stringify(after && after.skills));
check('the check stamps its time without dropping the record',
  after !== null && after.lastCheckAt !== undefined && after.lastCheckAt !== '1');
check('the write leaves no temporary file behind', !readdirSync(skillsRoot).some((n) => n.endsWith('.tmp')));

// ── a missing manifest is still a normal empty start ───────────────────────
rmSync(manifestPath, { force: true });
const fresh = await handlers.list({ projectPath: '' });
const freshRow = fresh.ok === true ? fresh.skills.find((s) => s.name === 'alpha') : undefined;
check('a missing manifest is still read as an empty start',
  fresh.ok === true && freshRow !== undefined && freshRow.mode === null,
  JSON.stringify(fresh).slice(0, 200));

console.log('');
try { rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
if (failed.length > 0) {
  console.error('FAILED: ' + failed.length + ' of ' + (passed + failed.length) + ': ' + failed.join('; '));
  process.exit(1);
}
console.log('OK: ' + passed + ' checks — a torn manifest is never overwritten with emptiness.');
