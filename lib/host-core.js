/**
 * Transport-free host logic for the DSH skills panel.
 *
 * Every function here talks only to Cordis services and Node builtins, never to
 * a client. `lib/index.js` adapts this map onto the Connection RPC channel.
 *
 * Cross-platform by construction: the whole repository pipeline runs in Node —
 * `fetch` for the archive, `tar` for extraction, `fs.cp` for the copy, and
 * `fs.symlink` for links. There is no shell, no PowerShell and no `curl`, so
 * Windows, macOS and Linux take the same code path. `tar` is the only external
 * tool, and it ships with all three platforms.
 *
 * @module dsh-skills-panel/host-core
 */

import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const errMsg = (e) => String(e && e.message ? e.message : e);

/** Per-skill record file, written into whichever skills root owns the skill. */
const MANIFEST = '.skills-panel.json';

/** How long an extracted repository tree may be reused before re-downloading. */
const CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Archive refs tried in order. codeload accepts `HEAD`, which removes the need
 * for `git ls-remote`; the named branches are the fallback.
 */
const REFS = ['HEAD', 'main', 'master'];

/** How many times a ref is tried before its failure is taken as the answer. */
const REF_ATTEMPTS = 2;

/** Octal field from a tar header, ignoring NULs and spaces. */
function tarOctal(buf, start, length) {
  const raw = buf.subarray(start, start + length).toString('latin1').replace(/\0.*$/s, '').trim();
  if (raw === '') return 0;
  const n = parseInt(raw, 8);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Unpack a gzipped tarball in-process.
 *
 * Windows ships bsdtar, which converts entry names through the ANSI code page
 * and gives up on some non-ASCII ones: a repository with a Chinese filename
 * extracts 791 files and then fails on that one, with "Invalid empty pathname".
 * The archive is fine; the extractor is not. This reader takes the archive apart
 * directly — gzip through zlib, then the tar records — so a name is just bytes.
 *
 * Deliberately narrow: regular files and directories only. Symlinks, hardlinks
 * and device entries are skipped, because a skill folder has no use for them and
 * honouring them is how an archive writes outside its own directory. Every path
 * is resolved under `dest` and refused if it escapes.
 *
 * @param tgz - the archive bytes.
 * @param dest - directory to write into.
 * @returns `{files, skipped}`.
 */
async function untarInProcess(tgz, dest) {
  const { gunzipSync } = await import('node:zlib');
  const tar = gunzipSync(tgz);
  let pos = 0;
  let files = 0;
  let skipped = 0;
  let longName = '';
  let paxPath = '';

  /** Refuse anything that would land outside `dest`. */
  const safeJoin = (relative) => {
    const cleaned = String(relative).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = cleaned.split('/').filter((p) => p !== '' && p !== '.');
    if (parts.length === 0) return null;
    if (parts.some((p) => p === '..')) return null;
    // A colon can name a drive on Windows, and a leading dot-dot was refused
    // above; this is the last shape that resolves elsewhere.
    if (/^[A-Za-z]:/.test(parts[0])) return null;
    return join(dest, ...parts);
  };

  while (pos + 512 <= tar.length) {
    const header = tar.subarray(pos, pos + 512);
    // A record of NULs ends the archive; two of them is the tar convention.
    if (header.every((b) => b === 0)) break;

    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const mode = tarOctal(header, 100, 8);
    const size = tarOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const body = tar.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;

    if (type === 'L') { longName = body.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type === 'x') {
      const text = body.toString('utf8');
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text);
      if (m !== null) paxPath = m[1];
      continue;
    }
    if (type === 'g' || type === 'K') continue;

    let relative = paxPath !== '' ? paxPath : (longName !== '' ? longName : (prefix === '' ? name : prefix + '/' + name));
    paxPath = '';
    longName = '';

    if (type === '5') {
      const dir = safeJoin(relative);
      if (dir === null) { skipped += 1; continue; }
      try { await mkdir(dir, { recursive: true }); } catch (e) { skipped += 1; }
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '7') { skipped += 1; continue; }

    const target = safeJoin(relative);
    if (target === null) { skipped += 1; continue; }
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, body);
      if ((mode & 0o111) !== 0 && process.platform !== 'win32') {
        try { await chmod(target, mode & 0o777); } catch (e) { /* best effort */ }
      }
      files += 1;
    } catch (e) {
      skipped += 1;
    }
  }
  return { files, skipped };
}

/**
 * Turn a list of archive attempts into the one sentence a user can act on.
 *
 * Three different problems produce three different fixes, and the old
 * last-write-wins message conflated them:
 *
 *   - every ref answered 404 → the repository itself is unreadable: renamed,
 *     deleted, made private, or the owner/repo pair is wrong;
 *   - a ref the repository does not have → a branch problem, which `HEAD` makes
 *     rare, and which is worth naming only when it is the whole story;
 *   - a refused or timed-out connection → the network, and retrying later is
 *     the fix. This one is reported even when a 404 followed it, because a
 *     network failure is the cause and the 404 is only the last thing seen.
 *
 * @param source - the `owner/repo` that was being read.
 * @param attempts - `{ref, kind, text}` per try, in the order they happened.
 * @param ref - when set, the one explicit ref that was being read.
 * @returns the sentence to show.
 */
function describeArchiveFailure(source, attempts, ref) {
  if (attempts.length === 0) return 'could not download the archive for ' + source;

  const network = attempts.filter((a) => a.kind === 'network');
  const local = attempts.filter((a) => a.kind === 'local');
  const missing = attempts.filter((a) => a.kind === 'missing');
  const http = attempts.filter((a) => a.kind === 'http');

  if (network.length > 0) {
    const first = network[0];
    return 'could not download the archive for ' + source + ' (tried ' + first.ref
      + ': ' + first.text + '). This is the network, not the repository — try again.';
  }
  if (local.length > 0) {
    const first = local[0];
    return 'the archive for ' + source + ' arrived but could not be unpacked ('
      + first.text + ').';
  }
  if (missing.length === attempts.length) {
    if (ref !== undefined && ref !== '') {
      return 'GitHub has no archive for ' + source + ' at ref "' + ref
        + '" — the branch, tag or commit may not exist.';
    }
    return 'GitHub has no archive for ' + source + ' — the repository may have been '
      + 'renamed, deleted or made private, or the owner/repo pair is wrong.';
  }
  if (http.length > 0) {
    return 'GitHub refused the archive for ' + source + ' (HTTP '
      + http.map((a) => a.text).join(', ') + ').';
  }
  return 'could not download the archive for ' + source;
}

/** Depth bound for the skill-directory search, so a pathological repo cannot hang. */
const MAX_SEARCH_DEPTH = 6;

/** Archive buffers above this are refused, both by declared length and actual bytes. */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** The one shape a folder this panel creates may have. */
const SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A full or abbreviated commit id. */
const COMMIT_RE = /^[0-9a-fA-F]{7,40}$/;

/** How much of a frontmatter description a candidate row shows. */
const DESCRIPTION_MAX = 240;

/** ---------------------------------------------------------------- text utils */

/**
 * FNV-1a over UTF-16 code units.
 *
 * Used only to notice that a skill changed, never as a security check, so a
 * fast non-cryptographic hash is the right trade.
 */
function hashText(s) {
  let h = 2166136261;
  const str = String(s);
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h.toString(16);
}

/** Digest format of a record's own copy (`hash`). v1 hashed SKILL.md alone; v2
 *  did not exclude the panel's own model-invocation flag. */
const DIGEST_VERSION = 3;

/**
 * Digest format of a record's upstream baseline (`upstreamHash`).
 *
 * Its own marker rather than a second use of `DIGEST_VERSION`, because the two
 * digests answer two different questions and have to be free to move apart: a
 * change to how the local copy is digested says nothing about a baseline of
 * what upstream published, and rebuilding one must never silently invalidate
 * the other.
 */
const UPSTREAM_VERSION = 1;

/**
 * Where the cheap update check asks its question.
 *
 * Answering "has upstream moved?" does not need the content: the repository
 * publishes a commit id for every path, and comparing that id is a few
 * kilobytes of JSON instead of a multi-megabyte archive. On the slow link this
 * change exists for, checking eight repositories went from 26.8 MB and about
 * four and a half minutes to roughly 40 KB and a couple of seconds.
 */
const API_BASE = 'https://api.github.com';

/** Deadline for one API call. The check is meant to be quick or give up. */
const API_TIMEOUT_MS = 20000;

/** The skills.sh search API. Read directly, not through the web capability. */
const SKILLS_API = 'https://www.skills.sh/api/search';

/** Deadline for one skills.sh request. */
const SKILLS_API_TIMEOUT_MS = 30000;


/**
 * How long a check result stands before upstream is asked again.
 *
 * Unauthenticated GitHub allows 60 requests an hour. A check costs one request
 * per repository, so with eight repositories a ten-minute floor keeps a page
 * that is left open all day inside that budget. A `GITHUB_TOKEN` or `GH_TOKEN`
 * in the environment raises the ceiling to 5000 and this floor stops mattering.
 */
const MIN_CHECK_MS = 10 * 60 * 1000;

/** The `disable-model-invocation` state of a SKILL.md: true, false, or null. */
function disableFlagOf(text) {
  const m = /^disable-model-invocation[ \t]*:[ \t]*(\S+)/m.exec(String(text));
  return m === null ? null : m[1].toLowerCase() === 'true';
}

/**
 * A SKILL.md with the invocation flag line removed, for digesting.
 *
 * That one field is written by this panel's own switch, so digesting it as
 * content made flipping a switch look like editing the skill — and a baseline
 * captured while the flag was set disagreed for good with every repository that
 * does not ship it, which read as a permanent, unapplicable update.
 */
function withoutDisableFlag(text) {
  return String(text).replace(/^disable-model-invocation[ \t]*:[^\n]*\r?\n?/m, '');
}

/**
 * Whether a skill-relative path is a file the skill writes for itself at run
 * time rather than content it was installed with.
 *
 * Two shapes are known in the wild: `.state.json` at any depth (e.g.
 * `dsh-auto-review-default/.state.json`, a skill's saved {version, selection}),
 * and JSON files under the skill root's own `recipes/` directory (e.g.
 * `dsh-session-title-fix/recipes/0.4.0-rc.1.json`), recursively. Both are
 * regenerated by the skill, so their presence, absence or changing contents
 * say nothing about the user editing the skill.
 *
 * This rule is applied ONLY when asking "has the installed copy been edited?".
 * The digest of upstream's published content deliberately still covers the
 * whole directory: if a repository really publishes a file under one of these
 * names, it is still compared and updated like any other file.
 *
 * @param relPath - path relative to the skill directory, `/`-separated.
 */
function isRuntimeArtifact(relPath) {
  const rel = String(relPath).replace(/\\/g, '/');
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  if (base === '.state.json') return true;
  return /^recipes\/(?:.+\/)?[^/]+\.json$/.test(rel);
}

/**
 * One digest covering every file in a skill directory.
 *
 * Comparison used to hash SKILL.md alone, so a release that only touched
 * `scripts/` was invisible: the panel reported "up to date" for a skill that had
 * genuinely changed upstream. This covers the whole directory instead.
 *
 * Deterministic across platforms: paths are relative and separator-normalised
 * to `/`, the list is sorted, and contents are hashed as base64 so binary assets
 * count too. `.git` is skipped — it churns without the skill changing.
 *
 * @param dir - absolute path of the skill directory.
 * @param options.skipRuntime - leave out files matching isRuntimeArtifact.
 *   Used only for the local-edit question, never for upstream content.
 * @returns `{ hash, files }`; an unreadable directory yields an empty hash.
 */
async function dirDigestPair(dir) {
  const walk = async (rel) => {
    const abs = rel === '' ? dir : join(dir, ...rel.split('/'));
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (e) {
      return [];
    }
    const out = [];
    for (const e of entries) {
      if (e.name === '.git') continue;
      const child = rel === '' ? e.name : rel + '/' + e.name;
      if (e.isDirectory()) out.push(...(await walk(child)));
      else out.push(child);
    }
    return out;
  };

  const files = (await walk('')).sort();
  const fullParts = [];
  const cleanParts = [];
  const cleanFiles = [];
  // Each file is read once even though the caller needs two digests: the full
  // one and the one without files this panel's own runtime writes. The two
  // used to be separate walks, which read a large skill twice per check.
  for (const rel of files) {
    let tag = '?';
    try {
      const buf = await readFile(join(dir, ...rel.split('/')));
      // The skill's own document is digested without the flag this panel's
      // switch owns; every other file is digested as bytes.
      tag = rel === 'SKILL.md'
        ? hashText(withoutDisableFlag(buf.toString('utf8')))
        : hashText(buf.toString('base64'));
    } catch (e) {
      /* unreadable entries still contribute their name, so they cannot hide */
    }
    const joined = rel + '\u0000' + tag;
    fullParts.push(joined);
    if (!isRuntimeArtifact(rel)) {
      cleanParts.push(joined);
      cleanFiles.push(rel);
    }
  }
  return {
    full: { hash: hashText(fullParts.join('\n')), files },
    clean: { hash: hashText(cleanParts.join('\n')), files: cleanFiles },
  };
}

async function dirDigest(dir, options = {}) {
  const pair = await dirDigestPair(dir);
  return options.skipRuntime === true ? pair.clean : pair.full;
}

/** The YAML frontmatter body of a SKILL.md, or null when absent. */
function fmBlock(c) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(c));
  return m === null ? null : m[1];
}

/** One scalar frontmatter value, with surrounding quotes stripped. */
function fmValue(block, key) {
  if (block === null) return '';
  const m = new RegExp('^' + key + ':[ \\t]*(.+)$', 'm').exec(block);
  if (!m) return '';
  let v = m[1].trim();
  if (v.length > 1 && (v.charAt(0) === '"' || v.charAt(0) === String.fromCharCode(39))) {
    v = v.slice(1, v.length - 1);
  }
  return v;
}

/** Frontmatter `name`, falling back when it is absent or not a valid slug. */
function parseSkillName(c, fb) {
  const v = fmValue(fmBlock(c), 'name');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) ? v : fb;
}

/**
 * Add or remove `disable-model-invocation` in a SKILL.md's frontmatter.
 *
 * This is DSH's own mechanism: a skill carrying the flag stays invocable as
 * `/name` but drops out of the model-visible catalog.
 *
 * @returns the rewritten document, or null when there is no frontmatter.
 */
function withDisableFlag(text, disable) {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---[ \t]*)/.exec(String(text));
  if (!m) return null;
  const lines = m[2].split(/\r?\n/).filter((l) => !/^disable-model-invocation[ \t]*:/.test(l));
  if (disable === true) lines.push('disable-model-invocation: true');
  return m[1] + lines.join('\n') + m[3] + String(text).slice(m[0].length);
}

/** Filesystem-safe directory name for an `owner/repo` source. */
function slugOf(source) {
  return String(source).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'repo';
}

/** ------------------------------------------------------------ archive pipeline */

/**
 * Pick the directory inside an extracted repository that is the skill.
 *
 * Prefers a directory whose basename equals the skill id, then the repository
 * root, then the shallowest match — the precedence the previous PowerShell
 * implementation used, minus the shell.
 *
 * @returns `{ abs, rel }` or null when no directory holds a SKILL.md.
 */
async function findSkillDir(root, skillId) {
  const matches = [];

  const walk = async (abs, rel, depth) => {
    if (depth > MAX_SEARCH_DEPTH) return;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (e) {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
      matches.push({ abs, rel, depth, named: basename(abs) === skillId });
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === '.git' || e.name === 'node_modules') continue;
      await walk(join(abs, e.name), rel === '' ? e.name : rel + '/' + e.name, depth + 1);
    }
  };

  await walk(root, '', 0);
  if (matches.length === 0) return null;

  const named = matches.filter((m) => m.named);
  if (named.length > 0) {
    named.sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
    return { abs: named[0].abs, rel: named[0].rel };
  }

  const atRoot = matches.filter((m) => m.rel === '');
  if (atRoot.length > 0) return { abs: atRoot[0].abs, rel: '' };

  matches.sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
  return { abs: matches[0].abs, rel: matches[0].rel };
}

/**
 * Every directory in an extracted tree that directly holds a SKILL.md.
 *
 * Same walk and depth bound as `findSkillDir`, but it keeps all matches — the
 * GitHub install flow shows the user a candidate list and needs every skill in
 * the repository, not just the one whose folder happens to be named after an id.
 *
 * @returns `{abs, rel, depth}` entries, shallowest and then alphabetical.
 */
async function listSkillDirs(root) {
  const out = [];
  const walk = async (abs, rel, depth) => {
    if (depth > MAX_SEARCH_DEPTH) return;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (e) {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) out.push({ abs, rel, depth });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === '.git' || e.name === 'node_modules') continue;
      await walk(join(abs, e.name), rel === '' ? e.name : rel + '/' + e.name, depth + 1);
    }
  };
  await walk(root, '', 0);
  out.sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
  return out;
}

/** GitHub owners: letters, digits and hyphens, not beginning or ending with one. */
function githubOwnerOk(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 39
    && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(s);
}

/** GitHub repositories: letters, digits and `.`, `_`, `-`; never `.` or `..`. */
function githubRepoOk(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 100
    && /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..';
}

/** Git's ref-name rules, narrowed further: no whitespace, controls, globs or traversal. */
function gitRefOk(ref) {
  if (typeof ref !== 'string' || ref === '' || ref.length > 255) return false;
  if (/[\s\u0000-\u001f\u007f~^:?*[\\#]/.test(ref)) return false;
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//')) return false;
  if (ref === '@' || ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false;
  for (const seg of ref.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return false;
    if (seg.startsWith('.') || seg.endsWith('.lock')) return false;
  }
  return true;
}

/**
 * Validate a repository-relative path.
 *
 * No leading slash, drive letter, backslash or `.`/`..` segment: the path is
 * resolved under an extracted tree, and nothing in it may escape. `allowSpace`
 * is for a candidate's own path sent back on install — repository folders may
 * legally contain spaces, while a URL the user pasted may not.
 */
function repoPathOk(raw, allowSpace) {
  if (typeof raw !== 'string') return { ok: false, error: 'The repository path must be text.' };
  if (raw === '') return { ok: true, path: '' };
  if (raw.length > 1024) return { ok: false, error: 'The repository path is too long.' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'The repository path contains control characters.' };
  if (!allowSpace && /\s/.test(raw)) return { ok: false, error: 'The repository path must not contain spaces.' };
  if (raw.includes('\\')) return { ok: false, error: 'The repository path must use forward slashes.' };
  if (raw.startsWith('/')) return { ok: false, error: 'The repository path must be relative, not absolute.' };
  if (/^[A-Za-z]:/.test(raw)) return { ok: false, error: 'The repository path must not name a drive.' };
  const segs = raw.split('/');
  for (const seg of segs) {
    if (seg === '' || seg === '.' || seg === '..') {
      return { ok: false, error: 'The repository path must not contain empty segments, "." or "..".' };
    }
    if (seg.includes(':')) return { ok: false, error: 'The repository path must not contain ":".' };
  }
  return { ok: true, path: segs.join('/') };
}

/**
 * Parse what the user typed: `owner/repo`, a github.com repository URL (with an
 * optional `.git` and trailing slash), a `/tree/<ref>/<path...>` directory URL,
 * and any of those with a `#<ref>` suffix — the suffix may contain `/`, which
 * is the only way to name such a ref in a `/tree/` link.
 *
 * @returns `{ok:true, source, owner, repo, ref, path}` or `{ok:false, error}`.
 */
function parseGithubInput(input) {
  const fail = (message) => ({ ok: false, error: message });
  if (typeof input !== 'string') {
    return fail('Give a GitHub repository as owner/repo or a github.com link.');
  }
  let raw = input.trim();
  if (raw === '') return fail('Give a GitHub repository as owner/repo or a github.com link.');
  if (raw.includes('\\')) return fail('The repository input must use forward slashes.');
  if (/\s/.test(raw)) return fail('The repository input must not contain spaces or line breaks.');
  if (raw.includes('?')) {
    return fail('Drop the query string; only owner/repo, a repository link, or a /tree/<ref>/<path> directory link is supported.');
  }

  let fragment = '';
  const hash = raw.indexOf('#');
  if (hash >= 0) {
    fragment = raw.slice(hash + 1);
    raw = raw.slice(0, hash);
    if (fragment === '') return fail('The #suffix must name a branch, tag or commit.');
    if (!gitRefOk(fragment)) return fail('"' + fragment + '" is not a valid branch, tag or commit name.');
  }

  let owner = '';
  let repo = '';
  let treeRef = '';
  let subpath = '';
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    if (!/^https:\/\/github\.com\//i.test(raw)) {
      return fail('Only https://github.com links are supported (not other hosts, and not http).');
    }
    const rest = raw.slice('https://github.com/'.length).replace(/\/+$/, '');
    if (rest === '') return fail('The GitHub link is missing owner/repo.');
    const segs = rest.split('/');
    if (segs.some((s) => s === '')) return fail('The GitHub link has an empty path segment.');
    owner = segs[0];
    repo = segs[1] === undefined ? '' : segs[1];
    if (repo.toLowerCase().endsWith('.git')) repo = repo.slice(0, -4);
    if (!githubOwnerOk(owner) || !githubRepoOk(repo)) {
      return fail('The GitHub link must name an owner and a repository: https://github.com/owner/repo');
    }
    if (segs.length > 2) {
      if (segs[2] !== 'tree') {
        return fail('Only repository links and /tree/<ref>/<path> directory links are supported; blob, file and other links are not.');
      }
      treeRef = segs[3] === undefined ? '' : segs[3];
      if (treeRef === '' || !gitRefOk(treeRef)) {
        return fail('The /tree/ link must name a branch, tag or commit after /tree/.');
      }
      subpath = segs.slice(4).join('/');
    }
  } else {
    const segs = raw.replace(/\/+$/, '').split('/');
    owner = segs[0];
    repo = segs[1] === undefined ? '' : segs[1];
    if (repo.toLowerCase().endsWith('.git')) repo = repo.slice(0, -4);
    if (segs.length !== 2 || !githubOwnerOk(owner) || !githubRepoOk(repo)) {
      return fail('Give the repository as owner/repo, https://github.com/owner/repo, or a /tree/<ref>/<path> link.');
    }
  }
  if (subpath !== '') {
    const checked = repoPathOk(subpath, false);
    if (!checked.ok) return fail('The /tree/ link path is not usable: ' + checked.error);
    subpath = checked.path;
  }
  return {
    ok: true,
    source: owner + '/' + repo,
    owner,
    repo,
    ref: fragment !== '' ? fragment : (treeRef !== '' ? treeRef : ''),
    path: subpath,
  };
}

/** Resolve `rel` under an extracted tree, refusing any symlink on the way. */
async function safeRepoRelDir(root, rel) {
  if (rel === '') return root;
  let cur = root;
  for (const seg of String(rel).split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return null;
    cur = join(cur, seg);
    let li;
    try {
      li = await lstat(cur);
    } catch (e) {
      return null;
    }
    if (li.isSymbolicLink() || !li.isDirectory()) return null;
  }
  const back = relative(root, cur);
  if (back === '' || back.startsWith('..') || isAbsolute(back)) return null;
  return cur;
}

/** Read the SKILL.md directly inside one repository-relative directory. */
async function readRepoSkill(root, rel) {
  const label = rel === '' ? 'the repository root' : '"' + rel + '"';
  const dir = await safeRepoRelDir(root, rel);
  if (dir === null) {
    return { ok: false, error: 'There is no directory at ' + label + ' in the repository archive.' };
  }
  const md = join(dir, 'SKILL.md');
  let li;
  try {
    li = await lstat(md);
  } catch (e) {
    return { ok: false, error: 'There is no SKILL.md directly inside ' + label + '.' };
  }
  if (li.isSymbolicLink() || !li.isFile()) {
    return { ok: false, error: 'SKILL.md inside ' + label + ' is not a regular file.' };
  }
  try {
    return { ok: true, dir, content: await readFile(md, 'utf8') };
  } catch (e) {
    return { ok: false, error: 'Could not read SKILL.md inside ' + label + ': ' + errMsg(e) };
  }
}

/** A candidate's fallback name when frontmatter has no valid `name`. */
function fallbackSkillName(source, rel) {
  if (rel === '') {
    const m = /^[^/]+\/([^/]+)$/.exec(String(source));
    return m === null ? 'skill' : m[1];
  }
  return basename(rel);
}

/** One-line frontmatter description, shortened for a candidate row. */
function descriptionSummary(content) {
  const block = fmBlock(content);
  if (block === null) return '';
  const lines = block.split(/\r?\n/);
  const parts = [];
  let collecting = false;
  for (const line of lines) {
    if (!collecting) {
      const m = /^description[ \t]*:[ \t]*(.*)$/.exec(line);
      if (m === null) continue;
      const v = m[1].trim();
      if (/^[>|][+-]?$/.test(v)) {
        collecting = true;
        continue;
      }
      parts.push(v);
      break;
    }
    if (/^[ \t]+\S/.test(line)) {
      parts.push(line.trim());
      continue;
    }
    if (line.trim() === '') {
      parts.push('');
      continue;
    }
    break;
  }
  let text = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (text.length > 1 && (text.charAt(0) === '"' || text.charAt(0) === "'")) {
    const q = text.charAt(0);
    if (text.endsWith(q)) text = text.slice(1, -1);
  }
  if (text.length > DESCRIPTION_MAX) text = text.slice(0, DESCRIPTION_MAX - 1).trimEnd() + '\u2026';
  return text;
}

/**
 * Copy a skill folder without following or reproducing links.
 *
 * `fs.cp` reproduces symlinks, and a link inside an archive is a way out of the
 * folder it came from. An installed skill is plain files: only regular files
 * and directories cross, and everything else is counted as skipped.
 */
async function copySkillTree(src, dest) {
  const state = { files: 0, skipped: 0 };
  const walk = async (from, to) => {
    await mkdir(to, { recursive: true });
    const entries = await readdir(from, { withFileTypes: true });
    for (const e of entries) {
      const childFrom = join(from, e.name);
      const childTo = join(to, e.name);
      if (e.isSymbolicLink()) {
        state.skipped += 1;
        continue;
      }
      if (e.isDirectory()) {
        await walk(childFrom, childTo);
        continue;
      }
      if (!e.isFile()) {
        state.skipped += 1;
        continue;
      }
      await copyFile(childFrom, childTo);
      state.files += 1;
    }
  };
  await walk(src, dest);
  return state;
}

/**
 * Read the runtime artifacts of an installed copy before it is replaced.
 *
 * Only files matching isRuntimeArtifact are collected, as `{ rel, bytes }`.
 * Plain files only: a link must never be followed out of the skill directory.
 * Unreadable entries are left behind rather than failing the update.
 */
async function collectRuntimeArtifacts(dir) {
  const out = [];
  const walk = async (rel) => {
    const abs = rel === '' ? dir : join(dir, ...rel.split('/'));
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const child = rel === '' ? e.name : rel + '/' + e.name;
      if (e.isDirectory()) {
        await walk(child);
        continue;
      }
      if (!e.isFile() || !isRuntimeArtifact(child)) continue;
      try {
        out.push({ rel: child, bytes: await readFile(join(dir, ...child.split('/'))) });
      } catch (e) {
        /* a runtime file that cannot be read cannot be carried across */
      }
    }
  };
  await walk('');
  return out;
}

/**
 * Put collected runtime artifacts back after new content has been copied in.
 *
 * Their bytes win over a file of the same path in the new upstream copy: these
 * names are the skill's own state (saved choices, generated recipes), so a
 * preserved copy is the user's state and upstream cannot supply a newer one.
 * Non-runtime files are never collected, so a real local edit is still replaced
 * by the update.
 */
async function restoreRuntimeArtifacts(dir, artifacts) {
  for (const it of artifacts) {
    try {
      const abs = join(dir, ...it.rel.split('/'));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, it.bytes);
    } catch (e) {
      /* a usable updated skill beats failing over its state file */
    }
  }
}

/** Cache directory for one repository at one ref; different refs never share a tree. */
function treeCacheName(source, ref) {
  if (ref === undefined || ref === null || ref === '') return slugOf(source);
  return slugOf(source).slice(0, 48) + '-' + hashText(source)
    + '--' + slugOf(ref).slice(0, 32) + '-' + hashText(ref);
}

/**
 * Build the panel's host-side method map.
 *
 * @param ctx - the Cordis context of the mounted plugin row.
 * @param options.platform - override `process.platform` (link type); tests only.
 * @param options.run - override the subprocess runner; tests only.
 * @param options.fetch - override the archive fetcher; tests only.
 * @param options.cacheRoot - override the extraction cache directory; tests only.
 * @returns plain async functions, one per client-callable method. Every one
 *   resolves to JSON-safe data; none throws, so a failure surfaces in the UI
 *   instead of tearing down the transport.
 */
export function createHandlers(ctx, options = {}) {
  const platform = options.platform || process.platform;
  const fetcher = options.fetch || ((url, init) => fetch(url, init));

  const docCache = {};
  let cacheRootPath = options.cacheRoot || null;
  let tarPath = null;

  /**
   * Serialize work that shares a resource, not everything that runs.
   *
   * One queue for the whole plugin made a second install wait for the first,
   * and on a slow link the first can take minutes — so installing several skills
   * was strictly sequential even though nothing about them overlapped. The
   * shared resource is the extracted tree of ONE repository, so the queue is per
   * key: two different repositories download and unpack at the same time, while
   * two jobs touching the same repository (an update racing its own reinstall)
   * still take turns.
   *
   * @param key - the resource being protected, e.g. `install:owner/repo`.
   * @param fn - the work to run while holding it.
   * @returns the work's own promise.
   */
  const keyedQueues = new Map();
  function runExclusive(key, fn) {
    const tail = keyedQueues.get(key) || Promise.resolve();
    const run = tail.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    keyedQueues.set(key, settled);
    settled.then(() => {
      // Drop the queue once nothing follows it, so the map cannot grow with
      // every repository the panel has ever touched.
      if (keyedQueues.get(key) === settled) keyedQueues.delete(key);
    });
    return run;
  }

  /**
   * Work that outlives the request that asked for it.
   *
   * A download and a folder rewrite take long enough that the panel can be
   * closed while they run, and the settings dialog unmounting is not a reason
   * for a half-applied skill: the caller gets a job id straight away and the job
   * keeps going under its own promise. Nothing here depends on the HTTP request
   * or the Peer that started it — the webserver's per-request abort signal is
   * never consulted, on purpose.
   *
   * State is held in this closure, so it lasts as long as the plugin row and is
   * dropped with it. Only the last few jobs are kept: the panel needs the one it
   * started and whatever finished while it was away, not a history.
   */
  const jobs = new Map();
  const JOB_HISTORY = 12;
  let jobSeq = 0;
  /**
   * Jobs handed to DSH's own background registry (`ctx.jobs`, 0.4), in start
   * order. The registry owns identity, lifecycle state and progress; this map
   * only carries what the panel needs on top — the row key and the structured
   * result that the native output has no field for.
   */
  const nativeJobMeta = new Map();
  /** Open SSE responses from panel pages watching the catalog and the jobs. */
  const subscribers = new Set();

  /** The host's background job registry, when this DSH has one. */
  const jobControllers = new WeakSet();
  function nativeJobRegistry() {
    try {
      const reg = typeof ctx.get === 'function' ? ctx.get('jobs') : ctx.jobs;
      if (!(reg && typeof reg.start === 'function')) return undefined;
      // The registry only lets a plugin start jobs once a job controller is
      // attached to its scope — otherwise start() rejects with "no job
      // controller serves this agent". The shipped job tools call this in
      // their apply(); doing it lazily keeps older registries unaffected.
      if (!jobControllers.has(reg) && typeof reg.attachController === 'function') {
        jobControllers.add(reg);
        const detach = reg.attachController('skills-panel');
        try {
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => detach, 'dsh-skills-panel: jobs controller');
          }
        } catch (e) { /* the registry owns the token's lifetime */ }
      }
      return reg;
    } catch (e) {
      return undefined;
    }
  }

  /** Write one SSE frame to every open stream; drop the ones that broke. */
  function broadcast(event, data) {
    if (subscribers.size === 0) return;
    const frame = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const sub of subscribers) {
      if (!sub.alive) continue;
      try {
        sub.res.write(frame);
      } catch (e) {
        sub.alive = false;
        subscribers.delete(sub);
      }
    }
  }

  /** Current snapshots of every remembered job, oldest first. */
  function allJobSnapshots() {
    const reg = nativeJobRegistry();
    if (reg !== undefined) {
      const out = [];
      for (const meta of nativeJobMeta.values()) {
        let view;
        try {
          view = reg.get(meta.id);
        } catch (e) {
          view = undefined;
        }
        out.push(snapshot(meta, view));
      }
      return out;
    }
    return [...jobs.values()].map(function (j) { return snapshot(j); });
  }

  /**
   * GET /skills-panel/events: one long-lived Server-Sent Events stream per
   * open panel. The first frames replay the current catalog revision and every
   * job the panel might still care about, so a reconnect is lossless; after
   * that the panel is woken — never polled — when the registry changes or a
   * job moves. Comment frames keep proxies from closing an idle stream.
   */
  function openEvents(req, res) {
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const sub = { res, alive: true };
    subscribers.add(sub);
    try {
      res.write(': connected\n\n');
    } catch (e) { /* gone before the first frame */ }
    try {
      res.write('event: catalog\ndata: ' + JSON.stringify({ revision: catalogRevision }) + '\n\n');
      for (const s of allJobSnapshots()) {
        res.write('event: job\ndata: ' + JSON.stringify(s) + '\n\n');
      }
    } catch (e) { /* gone */ }
    const hb = setInterval(function () {
      if (!sub.alive) return;
      try {
        sub.res.write(': ping\n\n');
      } catch (e) {
        sub.alive = false;
        subscribers.delete(sub);
      }
    }, 15000);
    if (hb && typeof hb.unref === 'function') hb.unref();
    const cleanup = function () {
      if (!sub.alive) return;
      sub.alive = false;
      clearInterval(hb);
      subscribers.delete(sub);
    };
    if (typeof req.on === 'function') req.on('close', cleanup);
    if (typeof res.on === 'function') {
      res.on('close', cleanup);
      res.on('error', cleanup);
    }
  }

  /**
   * How many times the catalog has changed since this row loaded.
   *
   * 0.3 broadcasts `skills/change` whenever discovery notices anything —
   * including changes this panel did not make, such as DSH's own UI or a file
   * edited by hand. Counting them is enough: the panel asks for the number and
   * reloads when it moves, which is the only thing a page can do over HTTP
   * without holding a stream open.
   */
  let catalogRevision = 0;
  try {
    if (typeof ctx.on === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const off = ctx.on('skills/change', () => {
          catalogRevision += 1;
          broadcast('catalog', { revision: catalogRevision });
        });
        return () => { if (typeof off === 'function') off(); };
      }, 'dsh-skills-panel: catalog revision');
    }
  } catch (e) {
    /* an older host: the panel simply never sees a revision move */
  }

  /**
   * The wire form of a job. Plain data, safe to serialize.
   *
   * `view` is the native job projection when the job lives in `ctx.jobs`;
   * lifecycle state and progress are read from it, so the registry stays the
   * source of truth. Without it (old hosts) the job's own record is used.
   */
  function snapshot(job, view) {
    let state = job.state;
    let phase = job.phase;
    let finishedAt = job.finishedAt;
    if (view !== undefined && view !== null) {
      if (view.status === 'running' || view.status === 'stopping') {
        state = 'running';
        finishedAt = null;
        if (typeof view.progress === 'string' && view.progress !== '') phase = view.progress;
      } else if (view.status === 'completed') {
        state = 'done';
        if (typeof view.finishedAt === 'number') finishedAt = view.finishedAt;
      } else {
        state = 'failed';
        if (typeof view.finishedAt === 'number') finishedAt = view.finishedAt;
      }
    }
    const startedAt = view !== undefined && view !== null && typeof view.startedAt === 'number'
      ? view.startedAt : job.startedAt;
    return {
      id: job.id,
      kind: job.kind,
      name: job.name,
      key: job.key,
      projectPath: job.projectPath,
      state,
      phase,
      startedAt,
      finishedAt,
      elapsedMs: (finishedAt === null || finishedAt === undefined ? Date.now() : finishedAt) - startedAt,
      result: job.result,
      error: job.error,
    };
  }

  /** Push one job's current snapshot to every open panel stream. */
  function notifyJob(meta) {
    const reg = nativeJobRegistry();
    let view;
    try {
      view = reg !== undefined ? reg.get(meta.id) : undefined;
    } catch (e) {
      view = undefined;
    }
    broadcast('job', snapshot(meta, view));
  }

  /**
   * Announce a settlement on the next tick: the native registry flips its
   * record to completed/failed just after our `done` promise resolves, and the
   * frame must carry that terminal state, not the last running one.
   */
  function notifyJobSoon(meta) {
    const t = setTimeout(function () { notifyJob(meta); }, 0);
    if (t && typeof t.unref === 'function') t.unref();
  }

  /** Keep the native registry's history as short as the panel's own. */
  function pruneNativeJobs(reg) {
    if (nativeJobMeta.size <= JOB_HISTORY) return;
    for (const [id, meta] of nativeJobMeta) {
      if (nativeJobMeta.size <= JOB_HISTORY) break;
      if (meta.state === 'running') continue;
      nativeJobMeta.delete(id);
      try {
        reg.remove(id);
      } catch (e) {
        /* already gone */
      }
    }
  }

  /**
   * Start a job and return it immediately.
   *
   * The promise is deliberately not returned to the caller: a request that
   * disconnects must not take the work with it. Failures are captured onto the
   * job so a client that comes back later can read what happened.
   *
   * @param kind - what the job does, for the panel's wording.
   * @param name - the skill it acts on.
   * @param task - receives the job record for phase updates.
   * @param opts.wireKey - an explicit `job.key`, for a job whose row identity
   *   the caller already knows (a GitHub install's `source@ref/path`).
   * @returns the job record, already running.
   */
  function startJob(kind, name, task, lockKey, opts) {
    const lock = lockKey === undefined ? kind + ':' + name : lockKey;
    const projectPath = opts !== undefined && opts !== null && typeof opts.projectPath === 'string'
      ? opts.projectPath
      : '';
    // The row key the panel uses: the skill name for an update, and
    // `source/skillId` for an install (the lock key also carries the source).
    let wireKey = lockKey === undefined ? name : lockKey;
    if (kind === 'install' && wireKey.indexOf('install:') === 0) {
      wireKey = wireKey.slice('install:'.length) + '/' + name;
    }
    if (opts !== undefined && opts !== null && typeof opts.wireKey === 'string') {
      wireKey = opts.wireKey;
    }
    const nativeReg = nativeJobRegistry();
    if (nativeReg !== undefined) {
      let meta = null;
      const nativeKind = kind === 'update' ? 'skills-update' : 'skills-install';
      nativeReg.start({
        kind: nativeKind,
        label: name,
        description: (kind === 'update' ? 'Update skill ' : 'Install skill ') + name,
        run(handle) {
          meta = {
            id: String(handle.id),
            kind,
            name,
            key: wireKey,
            projectPath,
            state: 'running',
            phase: 'starting',
            startedAt: Date.now(),
            finishedAt: null,
            result: null,
            error: null,
          };
          nativeJobMeta.set(meta.id, meta);
          let cancelReason = null;
          // The task writes `j.phase = ...`; that becomes the native progress
          // line and an SSE frame, so observers follow it without polling.
          const job = new Proxy(meta, {
            set(target, prop, value) {
              target[prop] = value;
              if (prop === 'phase') {
                try {
                  handle.updateProgress(String(value));
                } catch (e) {
                  /* already settled */
                }
                notifyJob(meta);
              }
              return true;
            },
          });
          const work = runExclusive(lock, () => Promise.resolve().then(() => task(job)));
          const done = work.then(
            (result) => {
              if (cancelReason !== null) {
                meta.state = 'failed';
                meta.error = cancelReason;
                meta.phase = 'failed';
                meta.finishedAt = Date.now();
                pruneNativeJobs(nativeReg);
                notifyJobSoon(meta);
                return { status: 'killed', detail: cancelReason };
              }
              meta.state = 'done';
              meta.result = result;
              meta.phase = 'done';
              meta.finishedAt = Date.now();
              pruneNativeJobs(nativeReg);
              notifyJobSoon(meta);
              let resultText;
              try {
                resultText = typeof result === 'string' ? result : JSON.stringify(result);
              } catch (e) {
                resultText = undefined;
              }
              return resultText === undefined
                ? { status: 'completed' }
                : { status: 'completed', result: resultText };
            },
            (e) => {
              const msg = errMsg(e);
              meta.state = 'failed';
              meta.error = msg;
              meta.phase = 'failed';
              meta.finishedAt = Date.now();
              pruneNativeJobs(nativeReg);
              notifyJobSoon(meta);
              return { status: 'failed', detail: msg };
            },
          );
          return {
            cancel(reason) {
              if (meta.state === 'running') cancelReason = reason || 'Cancelled';
            },
            done,
          };
        },
      });
      if (meta === null) throw new Error('the job registry did not start the job');
      pruneNativeJobs(nativeReg);
      return meta;
    }
    jobSeq += 1;
    const job = {
      id: 'job-' + jobSeq + '-' + Date.now().toString(36),
      kind,
      name,
      // What the panel keys its own per-row state by: a skill id for an update,
      // `source/skillId` for an install. Sent back so a reopened panel can match
      // a running job to the row that started it.
      key: opts !== undefined && opts !== null && typeof opts.wireKey === 'string'
        ? opts.wireKey
        : (lockKey === undefined ? name : lockKey),
      projectPath,
      state: 'running',
      phase: 'starting',
      startedAt: Date.now(),
      finishedAt: null,
      result: null,
      error: null,
    };
    jobs.set(job.id, job);
    for (const [id, old] of jobs) {
      if (jobs.size <= JOB_HISTORY) break;
      if (old.state === 'running') continue;
      jobs.delete(id);
    }
    runExclusive(lockKey === undefined ? kind + ':' + name : lockKey,
      () => Promise.resolve().then(() => task(job))).then(
      (result) => {
        job.state = 'done';
        job.result = result;
        job.phase = 'done';
        job.finishedAt = Date.now();
      },
      (e) => {
        job.state = 'failed';
        job.error = errMsg(e);
        job.phase = 'failed';
        job.finishedAt = Date.now();
      },
    );
    return job;
  }

  /** Spawn a process through the DSH subprocess service and collect its output. */
  async function run(argv, cwd) {    const sp = ctx.get('subprocess');
    if (sp === undefined) return { code: null, out: '', err: 'no subprocess service' };
    try {
      const h = sp.spawn({
        argv,
        cwd,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 131072 }, stderr: { maxBytes: 131072 } },
        graceMs: 300000,
      });
      const outcome = await h.done;
      let out = '';
      let err = '';
      try {
        if (h.collected && h.collected.stdout) out = String(h.collected.stdout.readFrom(0).text || '').trim();
      } catch (e) {
        /* partial output is still usable */
      }
      try {
        if (h.collected && h.collected.stderr) err = String(h.collected.stderr.readFrom(0).text || '').trim();
      } catch (e) {
        /* stderr is diagnostics only */
      }
      return {
        code: outcome === undefined || outcome.exitCode === null ? null : outcome.exitCode,
        out,
        err,
      };
    } catch (e) {
      return { code: null, out: '', err: errMsg(e) };
    }
  }

  const runner = options.run || run;

  /** Locate `tar`, the one external tool this plugin needs. */
  async function resolveTar() {
    if (tarPath !== null) return tarPath;
    const sp = ctx.get('subprocess');
    const names = platform === 'win32' ? ['tar.exe', 'tar'] : ['tar'];
    if (sp !== undefined) {
      for (const n of names) {
        try {
          const p = await sp.resolveExecutable(n);
          if (p) {
            tarPath = p;
            return tarPath;
          }
        } catch (e) {
          /* try the next candidate */
        }
      }
    }
    tarPath = names[names.length - 1];
    return tarPath;
  }

  /** Root of the extraction cache. System temp keeps it out of the DSH home. */
  async function cacheRoot() {
    if (cacheRootPath !== null) return cacheRootPath;
    const dir = join(tmpdir(), 'dsh-skills-panel');
    await mkdir(dir, { recursive: true });
    cacheRootPath = dir;
    return cacheRootPath;
  }

  /** Drop cache entries older than the TTL so the temp directory cannot grow unbounded. */
  async function pruneCache(base) {
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (e) {
      return;
    }
    const now = Date.now();
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try {
        const st = await stat(join(base, e.name));
        if (now - st.mtimeMs > CACHE_TTL_MS) {
          await rm(join(base, e.name), { recursive: true, force: true });
        }
      } catch (err) {
        /* best effort */
      }
    }
  }

  /**
   * Ensure an extracted repository tree for `source`, downloading it if needed.
   *
   * `at` is the tree's generation stamp — the moment its meta record was
   * written, which is also what the TTL is measured from. Anything derived from
   * the tree (see `fetchDoc`) is only valid for the generation it was read in.
   *
   * A ref other than the default one (a branch, tag or commit named by the
   * caller) gets its own cache directory, so two versions of one repository
   * never overwrite each other's tree. `fresh` skips the TTL, for a caller that
   * has to see what the branch says now rather than up to ten minutes ago.
   *
   * @param source - `owner/repo`.
   * @param ref - explicit ref, or undefined for the historical HEAD/main/master search.
   * @param opts.fresh - ignore a cached tree and download again.
   * @returns `{ root, branch, at }` or `{ error }`.
   */
  async function ensureTreeUnlocked(source, ref, opts = {}) {
    const explicit = typeof ref === 'string' && ref !== '';
    const fresh = opts.fresh === true;
    const base = await cacheRoot();
    await pruneCache(base);
    const dir = join(base, treeCacheName(source, explicit ? ref : ''));
    const metaPath = join(dir, 'meta.json');

    if (!fresh) {
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        const st = await stat(metaPath);
        if (Date.now() - st.mtimeMs < CACHE_TTL_MS) {
          const rootStat = await stat(meta.root);
          if (rootStat.isDirectory()) return { root: meta.root, branch: meta.branch, at: st.mtimeMs };
        }
      } catch (e) {
        /* cache miss: rebuild below */
      }
    }

    // Build the new tree beside the live one and swap it in, instead of
    // extracting over a directory another process may already be reading. Two
    // DSH installations share this temp cache, and a half-written tree digested
    // as content would be reported as an upstream release.
    const staging = dir + '.staging-' + String(process.pid) + '-'
      + Math.random().toString(36).slice(2);
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    const tgz = join(staging, 'repo.tgz');
    const xdir = join(staging, 'x');
    // Every attempt is remembered rather than only the last one. Overwriting a
    // network failure with the 404 of the finally-tried branch produced the
    // worst possible message: "codeload returned HTTP 404 for ref master" for a
    // repository that was perfectly readable on `HEAD`, sending the reader off
    // to look at a branch that was never going to be used.
    const attempts = [];
    const note = (ref, kind, text) => { attempts.push({ ref, kind, text }); };

    const refs = explicit ? [ref] : REFS;
    for (const ref2 of refs) {
      let res;
      let networkError = '';
      // A dropped connection on a large archive is routine on a slow link, so a
      // ref is worth a second try before its failure is believed.
      for (let attempt = 0; attempt < REF_ATTEMPTS; attempt += 1) {
        networkError = '';
        try {
          const urlRef = explicit ? ref2.split('/').map(encodeURIComponent).join('/') : ref2;
          res = await fetcher('https://codeload.github.com/' + source + '/tar.gz/' + urlRef, {
            redirect: 'follow',
          });
          break;
        } catch (e) {
          res = undefined;
          networkError = errMsg(e);
          if (attempt + 1 < REF_ATTEMPTS) await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (res === undefined) {
        note(ref2, 'network', networkError);
        continue;
      }
      if (!res.ok) {
        note(ref2, res.status === 404 ? 'missing' : 'http', String(res.status));
        continue;
      }

      // Refuse an oversized archive on its declared length before reading a
      // byte of it, and again on the bytes that actually arrived.
      try {
        const declared = res.headers && typeof res.headers.get === 'function'
          ? Number(res.headers.get('content-length'))
          : NaN;
        if (Number.isFinite(declared) && declared > MAX_ARCHIVE_BYTES) {
          note(ref2, 'local', 'the archive is ' + String(declared) + ' bytes, above the '
            + String(MAX_ARCHIVE_BYTES) + '-byte limit');
          if (res.body && typeof res.body.cancel === 'function') {
            try { await res.body.cancel(); } catch (e) { /* already closed */ }
          }
          continue;
        }
      } catch (e) {
        /* a header this fetcher cannot read is not a reason to refuse the body */
      }
      let buf;
      try {
        buf = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        note(ref2, 'network', 'the archive body stopped early: ' + errMsg(e));
        continue;
      }
      if (buf.length > MAX_ARCHIVE_BYTES) {
        note(ref2, 'local', 'the archive is ' + String(buf.length) + ' bytes, above the '
          + String(MAX_ARCHIVE_BYTES) + '-byte limit');
        continue;
      }
      if (buf.length < 200) {
        note(ref2, 'network', 'only ' + buf.length + ' bytes');
        continue;
      }

      try {
        await writeFile(tgz, buf);
        await rm(xdir, { recursive: true, force: true });
        await mkdir(xdir, { recursive: true });
      } catch (e) {
        note(ref2, 'local', 'could not stage the download: ' + errMsg(e));
        continue;
      }

      const r = await runner([await resolveTar(), '-xzf', tgz, '-C', xdir], staging);
      if (r.code !== 0) {
        // Windows' bsdtar converts entry names through the ANSI code page and
        // gives up on some of them — a Chinese filename ends the whole extract
        // with "Invalid empty pathname" after most of the tree is already on
        // disk. The archive is not at fault, so repair rather than retry with
        // another ref: read it in-process, which treats a name as bytes.
        let repaired = null;
        try {
          repaired = await untarInProcess(buf, xdir);
        } catch (e) {
          repaired = null;
        }
        if (repaired === null || repaired.files === 0) {
          note(ref2, 'local', 'tar failed (' + String(r.code) + '): ' + (r.err || r.out || 'no output'));
          continue;
        }
      }

      let tops;
      try {
        tops = (await readdir(xdir, { withFileTypes: true })).filter((e) => e.isDirectory());
      } catch (e) {
        note(ref2, 'local', 'could not read the extracted tree: ' + errMsg(e));
        continue;
      }
      if (tops.length === 0) {
        note(ref2, 'local', 'the archive contained no directory');
        continue;
      }

      // The stamp is the meta file's mtime, because that is the clock the TTL
      // reads; `rename` carries it, so it is read before the swap.
      await writeFile(join(staging, 'meta.json'),
        JSON.stringify({
          branch: ref2,
          ref: explicit ? ref : '',
          root: join(dir, 'x', tops[0].name),
          at: Date.now(),
        }));
      const stamp = await stat(join(staging, 'meta.json'));

      // The swap itself. A reader that resolved the previous tree a moment ago
      // finds it gone and reads nothing — which is reported as unreachable, not
      // as a change — rather than a directory that is half extracted.
      try {
        await rm(dir, { recursive: true, force: true });
        await rename(staging, dir);
      } catch (e) {
        note(ref2, 'local', 'could not stage the extracted tree: ' + errMsg(e));
        continue;
      }
      return { root: join(dir, 'x', tops[0].name), branch: ref2, at: stamp.mtimeMs };
    }

    await rm(staging, { recursive: true, force: true });
    return { error: describeArchiveFailure(source, attempts, explicit ? ref : undefined) };
  }

  /**
   * Read (or refresh) one repository's extracted tree.
   *
   * The tree directory is the resource jobs share, so it — not the whole plugin
   * — is what gets a queue. Two installs of different repositories proceed
   * together; anything touching the same repository takes its turn, whichever
   * job it belongs to (an update racing a reinstall of the same source).
   *
   * @param source - `owner/repo`.
   * @param ref - explicit ref, or undefined for the default-branch search.
   * @param opts.fresh - bypass the cache TTL and download again.
   * @returns the tree, or `{error}`.
   */
  function ensureTree(source, ref, opts) {
    const explicit = typeof ref === 'string' && ref !== '';
    const key = 'tree:' + source + (explicit ? '@' + ref : '');
    return runExclusive(key, () => ensureTreeUnlocked(source, explicit ? ref : undefined, opts || {}));
  }

  /** Read a skill's SKILL.md straight out of the repository archive. */
  async function fetchDoc(source, skillId) {
    const key = source + '/' + skillId;

    const tree = await ensureTree(source);
    if (tree.error !== undefined) return { error: tree.error };

    // The memo is only as good as the generation it was read from. A tree the
    // TTL has just replaced must never answer with its predecessor's copy:
    // that re-download exists precisely to see what the repository says now,
    // and a memo that outlives the tree makes "check for updates" report the
    // first answer it ever got for as long as this process lives.
    const memo = docCache[key];
    if (memo !== undefined && memo.at === tree.at) return memo.value;

    const found = await findSkillDir(tree.root, skillId);
    if (found === null) return { error: 'no SKILL.md found for "' + skillId + '" in ' + source };

    let content;
    try {
      content = await readFile(join(found.abs, 'SKILL.md'), 'utf8');
    } catch (e) {
      return { error: 'could not read SKILL.md: ' + errMsg(e) };
    }

    const out = {
      ok: true,
      name: parseSkillName(content, skillId),
      rel: found.rel,
      branch: tree.branch,
      content,
      dir: found.abs,
    };
    docCache[key] = { at: tree.at, value: out };
    return out;
  }

  /** -------------------------------------------------------------- skill state */

  /**
   * Resolve the Agent that scopes skill discovery, preferring the caller's session.
   *
   * `undefined` is a normal answer, not a failure: a Host with no live Agent —
   * the desktop app before any conversation exists — still has the host-wide
   * skill catalog to show.
   */
  function resolveAgent(sessionId) {
    const agents = ctx.get('agents');
    if (agents === undefined) return undefined;
    if (sessionId) {
      try {
        const a = agents.get(sessionId);
        if (a !== undefined) return a;
      } catch (e) {
        /* fall through to the first live agent */
      }
    }
    try {
      const l = agents.list();
      return l.length > 0 ? l[0] : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * Lookup options for `ctx.skills`.
   *
   * `scope` is optional in DSH's skill registry: given an Agent it merges that
   * Agent's layers (such as preset-scoped providers) with the host layer;
   * omitted, the host layer alone is the catalog. Keep the key off the object
   * when there is no Agent, so a host without live sessions reads the global
   * catalog instead of being refused.
   */
  function skillOptions(agent, cwd) {
    const opts = {};
    if (agent !== undefined) opts.scope = agent;
    if (cwd) opts.cwd = String(cwd);
    return opts;
  }

  let cachedGlobalRoot;
  let globalRootPending;

  /** Expand a leading `~` the way the harness does, so an override can use it. */
  function expandHomePath(p) {
    if (p === '~') return homedir();
    if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
    return p;
  }

  /**
   * The harness home, resolved by the harness's own rule: `$DSH_HOME` (a blank
   * value counts as unset), else `~/.dsh`.
   *
   * A home that does not exist is reported as unknown rather than invented: the
   * composition may keep its data somewhere this plugin cannot name, and a
   * guessed path is how an install ends up in a directory nothing ever reads.
   *
   * @returns the home directory, or undefined when there is none to name.
   */
  async function harnessHome() {
    const env = process.env.DSH_HOME;
    const configured = env !== undefined && env.trim() !== '' ? env.trim() : join(homedir(), '.dsh');
    const home = resolve(expandHomePath(configured));
    try {
      return (await stat(home)).isDirectory() ? home : undefined;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * The global skills root: the directory DSH itself reads user skills from.
   *
   * Discovery wins, because it names the root the running composition actually
   * scans — a `user-dsh` skill's own directory is that root. Only when nothing
   * is installed yet does this fall back to the harness home, which is where
   * `dsh-skill-filesystem` puts its `user-dsh` root.
   *
   * `settings.prepareDocument()` is deliberately not consulted: that document is
   * the *profile patch* (`<home>/profiles/<name>/cordis.patch.yml`), so its
   * directory is the profile. Joining `skills` onto it yielded
   * `<home>/profiles/<name>/skills`, a path DSH never scans — an install there
   * landed on disk and then appeared in no skill list at all.
   */
  async function computeGlobalRoot() {
    const agent = resolveAgent();
    try {
      const list = await ctx.skills.list(skillOptions(agent));
      for (const s of list) {
        const b = s.resourceBase;
        if (String(s.source) === 'user-dsh' && b && b.kind === 'directory' && b.path) {
          return dirname(String(b.path));
        }
      }
    } catch (e) {
      /* fall through to the harness home */
    }
    const home = await harnessHome();
    return home === undefined ? undefined : join(home, 'skills');
  }

  /**
   * The project root DSH scopes a cwd to: the nearest ancestor holding a `.git`
   * entry, else the cwd itself. Mirrors `dsh-skill-filesystem`'s project
   * discovery, so a project install lands in the very `.dsh/skills` the panel
   * then lists — a workspace opened below its repository root would otherwise
   * install beside the skills DSH reads instead of into them.
   */
  async function projectRoot(cwd) {
    const start = resolve(cwd);
    let current = start;
    for (;;) {
      if (await exists(join(current, '.git'))) return current;
      const parent = dirname(current);
      if (parent === current) return start;
      current = parent;
    }
  }

  async function globalRoot() {
    if (cachedGlobalRoot !== undefined) return cachedGlobalRoot;
    if (globalRootPending === undefined) globalRootPending = computeGlobalRoot();
    const value = await globalRootPending;
    globalRootPending = undefined;
    if (value !== undefined) cachedGlobalRoot = value;
    return value;
  }

  async function readManifest(root) {
    const file = join(root, MANIFEST);
    // A missing manifest is a normal empty start. A manifest that exists but
    // cannot be parsed is not: treating it as empty let a concurrent reader
    // write that emptiness back and erase every recorded source, so retry a
    // torn read (an older build may be rewriting the file), then refuse.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let raw;
      try {
        raw = await readFile(file, 'utf8');
      } catch (e) {
        if (e !== null && typeof e === 'object' && e.code === 'ENOENT') {
          return { version: 1, skills: {} };
        }
        throw e;
      }
      try {
        const data = JSON.parse(raw);
        if (data === null || typeof data !== 'object' || Array.isArray(data)
          || data.skills === null || typeof data.skills !== 'object' || Array.isArray(data.skills)) {
          throw new Error('shape');
        }
        return data;
      } catch (e) {
        if (attempt === 2) throw new Error('The skills manifest (' + file + ') could not be read; it was left untouched.');
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    throw new Error('The skills manifest (' + file + ') could not be read; it was left untouched.');
  }

  async function writeManifest(root, data) {
    const file = join(root, MANIFEST);
    // Never replace a manifest that is currently unreadable: it may be a torn
    // write by another instance, and overwriting it would make the loss
    // permanent. readManifest throws in that case.
    await readManifest(root);
    // Write beside the target and rename, so a reader always sees either the
    // old complete file or the new complete file — never half of one.
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2) + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      await rename(tmp, file);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** A record's baseline for "has this copy been edited", or null when this
   *  build cannot read the digest that recorded it. */
  function localBaselineOf(entry) {
    if (String(entry.hashVersion) !== String(DIGEST_VERSION)) return null;
    return typeof entry.hash === 'string' && entry.hash !== '' ? entry.hash : null;
  }

  /**
   * A record's runtime-free local baseline, written by this build alongside
   * `hash`. Null for a record from before the field existed.
   */
  function localCleanBaselineOf(entry) {
    if (String(entry.hashVersion) !== String(DIGEST_VERSION)) return null;
    return typeof entry.hashNoRuntime === 'string' && entry.hashNoRuntime !== ''
      ? entry.hashNoRuntime
      : null;
  }

  /** A record's baseline for "has upstream moved", or null when it predates the
   *  field. Only an upstream digest is ever written here. */
  function upstreamBaselineOf(entry) {
    if (String(entry.upstreamVersion) !== String(UPSTREAM_VERSION)) return null;
    return typeof entry.upstreamHash === 'string' && entry.upstreamHash !== ''
      ? entry.upstreamHash
      : null;
  }

  /**
   * Digest the installed copy and decide whether it differs from its baseline.
   *
   * Runtime artifacts (see isRuntimeArtifact) are the skill's own state, not
   * edits, so they never make a copy locally modified. Records written by this
   * build carry `hashNoRuntime`, the digest with those files left out, and are
   * compared against it exactly. Older records only have `hash`, the
   * whole-directory digest taken at install:
   *  - usually the runtime files did not exist yet, so the runtime-free local
   *    digest still matches that baseline;
   *  - a baseline captured while upstream itself shipped such a file still
   *    matches the full local digest while that file is untouched. Once the
   *    skill rewrites it, an older record cannot distinguish that state from a
   *    user edit, so the guard stays on until the next install records
   *    `hashNoRuntime`.
   *
   * `full` is kept because upstream comparisons are always whole-directory.
   * @returns `{ edited, full, clean }`; `edited` is null when the baseline
   *   version cannot be read.
   */
async function localEditState(entry, dir) {
  const pair = await dirDigestPair(dir);
  const full = pair.full;
  const clean = pair.clean;
  const base = localBaselineOf(entry);
    if (base === null) return { edited: null, full, clean };
    const cleanBase = localCleanBaselineOf(entry);
    const edited = cleanBase !== null
      ? clean.hash !== cleanBase
      : clean.hash !== base && full.hash !== base;
    return { edited, full, clean };
  }

  /**
   * The runtime-free baseline an old record can be given without changing what
   * it reports.
   *
   * When the old whole-folder baseline still matches the full local digest but
   * not the runtime-free one, the copy is unchanged and the runtime-named files
   * in that baseline were upstream's own. Recording the runtime-free digest
   * now means later rewrites of those files by the skill stop looking like
   * edits. Nothing is recorded when the copy is edited or already carries the
   * field; this is a silent migration, not a rebase, so callers do not report
   * `rebased` for it.
   */
  function legacyCleanBaselinePatch(entry, state) {
    if (state === null || state.edited !== false) return null;
    if (localCleanBaselineOf(entry) !== null) return null;
    const base = localBaselineOf(entry);
    if (base === null || state.full.hash !== base || state.clean.hash === base) return null;
    return state.clean.hash;
  }

  /**
   * Answer this record's two questions against the repository copy just read.
   *
   * The two questions have two baselines on purpose. `hash` covers the copy on
   * disk, and `upstreamHash` covers what upstream published when that copy was
   * installed. One digest doing both jobs is what let something purely local —
   * this panel's own auto/manual switch, or a hand edit — read as an upstream
   * release, and what let two installations sharing one skills root rewrite each
   * other's baseline in incompatible formats and then report a permanent
   * "update available" that updating could never clear.
   *
   * A record that has no readable upstream baseline is re-baselined from
   * upstream, and answers "current" for this round: nothing is claimed that
   * cannot be compared. The one shortcut is a copy this panel installed and
   * nothing has edited since — that copy *is* what upstream published, so a
   * difference against it is a real release and is reported as one.
   *
   * @param root - the skills root owning the record.
   * @param name - the skill's name.
   * @param entry - the record as read.
   * @param dir - absolute path of the installed copy.
   * @param upstreamHash - digest of the repository's copy, read just now.
   * @returns `{ status, locallyModified, rebased }`.
   */
  async function compareWithUpstream(root, name, entry, dir, upstreamHash) {
    const local = await localEditState(entry, dir);
    const upgrade = legacyCleanBaselinePatch(entry, local);
    const localBase = localBaselineOf(entry);
    const upstreamBase = upstreamBaselineOf(entry);
    const edited = local.edited;

    let next = entry;
    let status;

    if (upstreamBase !== null) {
      // The ordinary case: one question, one upstream baseline.
      status = upstreamHash === upstreamBase ? 'current' : 'update';
    } else if (edited === false) {
      // Unedited and installed by this panel, so the copy can stand in for the
      // baseline it should have had. Its runtime artifacts are not upstream's
      // content, so compare the full upstream digest against both the whole
      // copy (upstream itself ships such a file) and the runtime-free copy
      // (the usual case) and record whichever one actually matched.
      const matchesFull = upstreamHash === local.full.hash;
      const matchesClean = upstreamHash === local.clean.hash;
      const seeded = matchesClean && !matchesFull ? local.clean.hash : local.full.hash;
      next = Object.assign({}, entry, {
        upstreamHash: seeded,
        upstreamVersion: UPSTREAM_VERSION,
        upstreamAt: String(Date.now()),
      });
      status = matchesFull || matchesClean ? 'current' : 'update';
    } else {
      // The copy was edited, or its digest was written by a different build and
      // cannot be read here. Take upstream as the baseline and claim nothing:
      // the alternative is the permanent false "update" this shape exists to
      // avoid.
      next = Object.assign({}, entry, {
        upstreamHash,
        upstreamVersion: UPSTREAM_VERSION,
        upstreamAt: String(Date.now()),
      });
      status = 'current';
    }

    if (localBase === null) {
      // Whatever wrote this digest wrote it to other rules; re-record it so
      // later rounds can compare local content again.
      next = Object.assign({}, next, {
        hash: local.full.hash,
        hashNoRuntime: local.clean.hash,
        hashVersion: DIGEST_VERSION,
        fileCount: local.full.files.length,
        rebased: true,
      });
    }

    if (next !== entry) {
      const mf = await readManifest(root);
      mf.skills[name] = next;
      await writeManifest(root, mf);
    } else if (upgrade !== null) {
      // A silent baseline upgrade is persisted without being reported as a
      // rebase; `next` keeps deciding the verdict the caller sees. Only touch
      // the record if it is still the one this comparison was made against.
      const mf = await readManifest(root);
      const current = mf.skills[name];
      if (current !== undefined && current !== null
        && current.hash === entry.hash
        && String(current.hashVersion) === String(entry.hashVersion)
        && current.upstreamHash === entry.upstreamHash
        && String(current.upstreamVersion) === String(entry.upstreamVersion)
        && localCleanBaselineOf(current) === null) {
        mf.skills[name] = Object.assign({}, current, { hashNoRuntime: upgrade });
        await writeManifest(root, mf);
      }
    }

    return {
      status,
      locallyModified: edited === true,
      rebased: next !== entry,
    };
  }

  /**
   * Check every tracked skill recorded in one skills root.
   *
   * Three tiers, cheapest first:
   *
   *   1. one request per repository asks for its default-branch tip. If it
   *      matches what the record was last checked against, nothing in that
   *      repository can have moved and every skill inside it is settled.
   *   2. for a repository that did move, one request per skill asks for the last
   *      commit touching that skill's own directory.
   *   3. only when api.github.com cannot answer at all does the old
   *      archive-comparison path run, which is slow but still correct.
   *
   * The record keeps the two commit ids it was checked against, so tier 1 and
   * tier 2 both compare against what this installation last saw rather than
   * against anything derived from local content.
   *
   * @param root - the skills root owning `mf`.
   * @param mf - that root's manifest, already read.
   * @param list - the installed skills DSH reports for this root.
   * @returns `{ updates, checkedAt, rateLimited, fellBack }`.
   */
  async function checkRoot(root, mf, list) {
    const updates = {};
    const groups = new Map();
    const viaArchive = [];
    const isGithub = (e) => e !== null && typeof e === 'object' && e.origin === 'github';

    for (const s of list) {
      const e = mf.skills[s.name];
      if (e === undefined || e === null || typeof e !== 'object') {
        updates[s.name] = { status: 'no-record' };
        continue;
      }
      // A fixed version (tag or commit) is not followed, so there is nothing
      // upstream to compare. It is left out of the results entirely rather than
      // reported as an update, current or unreachable.
      if (isGithub(e) && e.follow === false) continue;
      const parts = splitSource(e.source);
      if (parts === null) {
        // Not a GitHub source at all; the archive path is the only answer.
        viaArchive.push({ s, e, gh: false });
        continue;
      }
      const repo = parts.owner + '/' + parts.repo;
      // A branch-following GitHub entry asks about its own branch; skills.sh
      // entries and the default-branch case ask without `sha=`, as before.
      let branch;
      if (isGithub(e)) {
        const refName = String(e.refName === undefined ? '' : e.refName);
        branch = refName !== '' && refName !== 'HEAD' ? refName : undefined;
      }
      const key = repo + '\u0000' + (branch === undefined ? '' : branch);
      if (!groups.has(key)) groups.set(key, { repo, branch, items: [] });
      groups.get(key).items.push({ s, e });
    }

    const groupList = [...groups.values()];
    const heads = await Promise.all(groupList.map((g) => commitShaAt(g.repo, '', g.branch)));

    // "Has this copy been edited?" is answered from local bytes alone, so it
    // needs no request — but a skill can be tens of megabytes, so the digests
    // run together rather than one after another.
    const editFlags = new Map();
    const cleanUpgrades = new Map();
    await Promise.all(list.map(async (s) => {
      const e = mf.skills[s.name];
      if (e === undefined || e === null || typeof e !== 'object') return;
      if (isGithub(e) && e.follow === false) return;
      try {
        const state = await localEditState(e, String(s.dir));
        editFlags.set(s.name, state.edited);
        const upgrade = legacyCleanBaselinePatch(e, state);
        if (upgrade !== null) cleanUpgrades.set(s.name, upgrade);
      } catch (err) {
        editFlags.set(s.name, null);
      }
    }));
    const editedFor = (name) => {
      const v = editFlags.get(name);
      return v === undefined || v === null ? false : v;
    };

    let rateLimited = false;
    let fellBack = viaArchive.length > 0;
    const moved = [];

    for (let i = 0; i < groupList.length; i += 1) {
      const { repo, branch, items } = groupList[i];
      const head = heads[i];

      if (!head.ok) {
        // A spent request budget is not a reason to start downloading tens of
        // megabytes instead: that is the slowness this check exists to remove.
        // Report it, and keep whatever the last good check said.
        if (head.rateLimited === true) {
          rateLimited = true;
          for (const it of items) {
            if (isGithub(it.e)) {
              // A GitHub-installed skill can still be checked without the REST
              // API: codeload is not rate limited like api.github.com, and the
              // archive digest answers whether the skill directory changed.
              viaArchive.push({ s: it.s, e: it.e, gh: true });
              continue;
            }
            const prev = mf.lastCheckResults && mf.lastCheckResults[it.s.name];
            updates[it.s.name] = prev !== undefined && prev !== null
              ? prev
              : { status: 'unreachable', reason: 'rate-limited' };
          }
          continue;
        }
        for (const it of items) viaArchive.push({ s: it.s, e: it.e, gh: isGithub(it.e) });
        continue;
      }

      // The tip is unchanged and both ids are on record: nothing inside this
      // repository can have moved, so no second request is needed.
      const settled = items.every((it) => String(it.e.repoHead === undefined ? '' : it.e.repoHead) === head.sha
        && (skillDirOf(it.e) === '' || String(it.e.skillSha === undefined ? '' : it.e.skillSha) !== ''));
      if (settled) {
        for (const it of items) {
          updates[it.s.name] = { status: 'current', locallyModified: editedFor(it.s.name) };
        }
        continue;
      }

      moved.push({ repo, branch, items, headSha: head.sha });
    }

    // Tier 2: ask for each moved skill's own directory, all at once.
    const pathResults = await Promise.all(moved.map(({ repo, branch, items }) => Promise.all(
      items.map((it) => {
        const dir = skillDirOf(it.e);
        return dir === '' ? Promise.resolve({ ok: true, sha: '' }) : commitShaAt(repo, dir, branch);
      }),
    )));

    /** Record patches applied to a freshly read manifest at the end. */
    const patches = {};

    for (let i = 0; i < moved.length; i += 1) {
      const { items, headSha } = moved[i];
      const results = pathResults[i];

      for (let j = 0; j < items.length; j += 1) {
        const { s, e } = items[j];
        const r = results[j];

        if (!r.ok) {
          if (r.rateLimited === true) {
            rateLimited = true;
            if (isGithub(e)) {
              viaArchive.push({ s, e, gh: true });
              continue;
            }
            const prev = mf.lastCheckResults && mf.lastCheckResults[s.name];
            updates[s.name] = prev !== undefined && prev !== null
              ? prev
              : { status: 'unreachable', reason: 'rate-limited' };
            continue;
          }
          viaArchive.push({ s, e, gh: isGithub(e) });
          continue;
        }

        // A repository-root skill has no directory of its own, so the tip is
        // its commit id by construction.
        const sha = r.sha === '' ? headSha : r.sha;
        const prev = String(e.skillSha === undefined ? '' : e.skillSha);

        let status;
        if (prev === '') {
          // No baseline of what this skill was installed at, so there is
          // nothing to compare and nothing is claimed this round.
          status = 'current';
        } else {
          status = prev === sha ? 'current' : 'update';
        }

        updates[s.name] = {
          status,
          locallyModified: editedFor(s.name),
          ...(prev === '' ? { rebased: true } : {}),
        };
        patches[s.name] = { repoHead: headSha, skillSha: sha, upstreamCheckedAt: String(Date.now()) };
      }
    }

    // Tier 3: repositories the API could not answer for.
    for (const { s, e, gh } of viaArchive) {
      fellBack = true;
      try {
        let d;
        if (gh) {
          // Read the recorded path at the recorded branch, freshly: a GitHub
          // entry's path was never a name to search for.
          const refName = String(e.refName === undefined ? '' : e.refName);
          d = await fetchGithubDoc(
            String(e.source),
            refName !== '' && refName !== 'HEAD' ? refName : null,
            skillDirOf(e),
            { fresh: true },
          );
        } else {
          d = await fetchDoc(String(e.source), String(e.skillId));
        }
        if (!d.ok) {
          updates[s.name] = { status: 'unreachable' };
          continue;
        }
        const up = await dirDigest(String(d.dir));
        if (up.files.length === 0) {
          // The extracted tree went away between locating the skill and reading
          // it. An empty read is not an answer, and recording it as upstream's
          // baseline would invent an update that never happened.
          updates[s.name] = { status: 'unreachable' };
          continue;
        }
        const verdict = await compareWithUpstream(root, s.name, e, String(s.dir), up.hash);
        updates[s.name] = {
          status: verdict.status,
          locallyModified: verdict.locallyModified,
          ...(verdict.rebased ? { rebased: true } : {}),
        };
      } catch (err) {
        updates[s.name] = { status: 'unreachable' };
      }
    }

    // `compareWithUpstream` writes the manifest itself, so the commit ids are
    // merged into a fresh read rather than a stale copy.
    const now = String(Date.now());
    const fresh = await readManifest(root);
    for (const name in patches) {
      if (fresh.skills[name] === undefined) continue;
      fresh.skills[name] = Object.assign({}, fresh.skills[name], patches[name]);
    }
    // Old records whose whole-folder baseline included an upstream-shipped
    // runtime-named file are upgraded silently once they are known unchanged.
    for (const [nm, cleanHash] of cleanUpgrades) {
      const old = mf.skills[nm];
      const current = fresh.skills[nm];
      if (current === undefined || current === null || old === undefined) continue;
      if (current.hash !== old.hash || String(current.hashVersion) !== String(old.hashVersion)) continue;
      if (localCleanBaselineOf(current) !== null) continue;
      fresh.skills[nm] = Object.assign({}, current, { hashNoRuntime: cleanHash });
    }
    fresh.lastCheckAt = now;
    fresh.lastCheckResults = updates;
    await writeManifest(root, fresh);

    return { updates, checkedAt: Number(now), rateLimited, fellBack };
  }

  /**
   * Read skills.sh's search API directly.
   *
   * The archive pipeline already reaches codeload and api.github.com this way,
   * so reading a JSON API is the same rule rather than a new exception — and it
   * is the only way to be sure of the bytes, because `ctx.web` is whatever the
   * deployment configured. A profile pointing `fetchProvider` at a page-to-
   * Markdown service gets that service's rendering of a JSON document, which is
   * not JSON.
   *
   * @param url - the full search URL.
   * @returns `{ ok: true, results }` or `{ ok: false, error }`.
   */
  async function fetchSkillsJson(url) {
    const headers = { accept: 'application/json' };
    let init = { headers };
    let timer = null;
    if (typeof AbortController === 'function') {
      const ctl = new AbortController();
      init = { headers, signal: ctl.signal };
      timer = setTimeout(() => ctl.abort(), SKILLS_API_TIMEOUT_MS);
    }

    let res;
    try {
      res = await fetcher(url, init);
    } catch (e) {
      if (timer !== null) clearTimeout(timer);
      return { ok: false, error: 'could not reach skills.sh: ' + errMsg(e) };
    }
    if (timer !== null) clearTimeout(timer);

    if (!res.ok) return { ok: false, error: 'skills.sh returned HTTP ' + String(res.status) + '.' };

    let text;
    try {
      text = await res.text();
    } catch (e) {
      return { ok: false, error: 'could not read the skills.sh response: ' + errMsg(e) };
    }
    return parseSkillsJson(text);
  }

  /**
   * Parse a skills.sh search body into result rows.
   *
   * Accepts the escaped form as well as the plain one, because a web capability
   * that converts pages to Markdown returns a JSON document with its `{ [ : , /`
   * and `"` escaped — text that `JSON.parse` rejects outright. Nothing else
   * about that body is trustworthy either, so it is a fallback, not the path.
   *
   * @param text - the response body as text.
   * @returns `{ ok: true, results }` or `{ ok: false, error }`.
   */
  function parseSkillsJson(text) {
    const raw = String(text).trim();
    if (raw === '') return { ok: false, error: 'skills.sh returned an empty response.' };

    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      try {
        data = JSON.parse(raw.replace(/\\(["\\/{}\[\]:,])/g, '$1'));
      } catch (e2) {
        return { ok: false, error: 'skills.sh did not answer with JSON.' };
      }
    }

    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: 'skills.sh answered with something other than a result list.' };
    }
    return {
      ok: true,
      results: (Array.isArray(data.skills) ? data.skills : []).map((s) => ({
        name: String(s.name),
        source: String(s.source),
        installs: Number(s.installs || 0),
        skillId: String(s.skillId || s.name),
      })),
    };
  }

  /** --------------------------------------------------- upstream, without content */

  /** `owner/repo`, or null when the source is not one. */
  function splitSource(source) {
    const m = /^([^/\s]+)\/([^/\s]+)$/.exec(String(source));
    return m === null ? null : { owner: m[1], repo: m[2] };
  }

  /** A token if the environment carries one, which lifts the rate limit. */
  function githubToken() {
    const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    return typeof t === 'string' && t.trim() !== '' ? t.trim() : '';
  }

  let ghTokenTried = false;
  let ghTokenValue = '';

  /**
   * A token from the GitHub CLI, once, and only after the budget ran out.
   *
   * Unauthenticated GitHub allows 60 requests an hour, which a check of a
   * handful of repositories exhausts in a few rounds. `gh` is commonly installed
   * and already authenticated on the machines that run into this; asking it
   * costs one process and is remembered for the life of the process.
   */
  async function ghToken() {
    if (ghTokenTried) return ghTokenValue;
    ghTokenTried = true;
    try {
      // Resolve the executable the same way `tar` is resolved: on Windows a bare
      // `gh` does not spawn, because the launcher is `gh.exe` on PATH.
      const sp = ctx.get('subprocess');
      const names = platform === 'win32' ? ['gh.exe', 'gh'] : ['gh'];
      let exe = names[0];
      if (sp !== undefined) {
        for (const n of names) {
          try {
            const p = await sp.resolveExecutable(n);
            if (p) { exe = p; break; }
          } catch (e) {
            /* try the next candidate */
          }
        }
      }
      const r = await runner([exe, 'auth', 'token'], undefined);
      if (r.code === 0 && typeof r.out === 'string' && r.out.trim() !== '') {
        ghTokenValue = r.out.trim();
      }
    } catch (e) {
      /* no gh, or not logged in: stay unauthenticated */
    }
    return ghTokenValue;
  }

  /**
   * One GitHub REST read.
   *
   * Never throws: every failure is a value, because a check that cannot reach
   * upstream has to say so per skill rather than tear the whole panel down.
   *
   * @returns `{ ok, body, remaining }` or `{ ok: false, error, rateLimited }`.
   */
  async function apiJson(urlPath) {
    const r = await apiOnce(urlPath, githubToken());
    if (r.ok || r.rateLimited !== true || githubToken() !== '') return r;
    // The budget ran out. A `gh` login raises it from 60 requests an hour to
    // 5000, and only here is it worth spending a process to find out.
    const gh = await ghToken();
    if (gh === '') return r;
    return apiOnce(urlPath, gh);
  }

  /** One attempt, with whatever token the caller settled on. */
  async function apiOnce(urlPath, token) {
    const headers = { accept: 'application/vnd.github+json' };
    if (token !== '') headers.authorization = 'Bearer ' + token;

    let timer = null;
    let init = { headers };
    if (typeof AbortController === 'function') {
      const ctl = new AbortController();
      init = { headers, signal: ctl.signal };
      timer = setTimeout(() => ctl.abort(), API_TIMEOUT_MS);
    }

    let res;
    try {
      res = await fetcher(API_BASE + urlPath, init);
    } catch (e) {
      if (timer !== null) clearTimeout(timer);
      return { ok: false, error: 'could not reach api.github.com: ' + errMsg(e) };
    }
    if (timer !== null) clearTimeout(timer);

    const remaining = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('x-ratelimit-remaining')
      : null;

    if (!res.ok) {
      const rateLimited = res.status === 403 || res.status === 429;
      return {
        ok: false,
        error: rateLimited
          ? 'api.github.com rate limit reached (set GITHUB_TOKEN, or log in with gh, to raise it)'
          : 'api.github.com returned HTTP ' + String(res.status),
        rateLimited,
      };
    }

    let body;
    try {
      body = await res.json();
    } catch (e) {
      return { ok: false, error: 'api.github.com sent unreadable JSON' };
    }
    return { ok: true, body, remaining };
  }

  /**
   * The commit id that last touched `path` in `repo`.
   *
   * An empty path means the tip of the branch in question, which answers "did
   * anything at all move?" in one request — the answer that lets a whole
   * repository be skipped without looking at its skills one by one. `branch`
   * pins the question to one branch (`sha=<branch>`); only a branch-following
   * entry passes it, so existing records keep asking the default branch.
   */
  async function commitShaAt(repo, path, branch) {
    let q = '?';
    if (path !== '') q += 'path=' + encodeURIComponent(path) + '&';
    if (typeof branch === 'string' && branch !== '') q += 'sha=' + encodeURIComponent(branch) + '&';
    q += 'per_page=1';
    const r = await apiJson('/repos/' + repo + '/commits' + q);
    if (!r.ok) return r;
    if (!Array.isArray(r.body) || r.body.length === 0) {
      // The path was renamed or removed upstream. That is not "no change".
      return { ok: false, error: 'no commit found for ' + (path === '' ? 'the branch' : path) };
    }
    const sha = String(r.body[0] && r.body[0].sha ? r.body[0].sha : '');
    if (sha === '') return { ok: false, error: 'api.github.com sent no commit id' };
    return { ok: true, sha, remaining: r.remaining };
  }

  /** Encode a ref for a URL path without escaping its slashes. */
  function encodeRefPath(ref) {
    return String(ref).split('/').map(encodeURIComponent).join('/');
  }

  /**
   * Decide what a ref names: a hex id is a commit, a name that exists as a tag
   * is a tag, anything else is a branch. With no ref, ask the repository for
   * its default branch; when even that cannot be answered, leave the archive
   * ref empty so the pipeline can try HEAD/main/master.
   *
   * @returns `{refKind, refName, follow, codeloadRef}`; `codeloadRef ''` means
   *   "the default branch, name not known".
   */
  async function resolveGithubRef(parsed) {
    if (parsed.ref !== '') {
      if (COMMIT_RE.test(parsed.ref)) {
        const commit = parsed.ref.toLowerCase();
        return { refKind: 'commit', refName: commit, follow: false, codeloadRef: commit };
      }
      const tag = await apiJson('/repos/' + parsed.source + '/git/ref/tags/' + encodeRefPath(parsed.ref));
      if (tag.ok) return { refKind: 'tag', refName: parsed.ref, follow: false, codeloadRef: parsed.ref };
      return { refKind: 'branch', refName: parsed.ref, follow: true, codeloadRef: parsed.ref };
    }
    const info = await apiJson('/repos/' + parsed.source);
    const def = info.ok && info.body && typeof info.body.default_branch === 'string'
      ? info.body.default_branch : '';
    if (def !== '' && gitRefOk(def)) {
      return { refKind: 'branch', refName: def, follow: true, codeloadRef: def };
    }
    return { refKind: 'branch', refName: '', follow: true, codeloadRef: '' };
  }

  /**
   * Read a skill by its explicit repository path at a given ref.
   *
   * Never searches for a folder with a matching name: for a tracked GitHub
   * entry the recorded path is the identity, so a renamed path is an error
   * rather than a reason to install something else.
   */
  async function fetchGithubDoc(source, ref, rel, opts = {}) {
    const relCheck = repoPathOk(rel, true);
    if (!relCheck.ok) return { error: relCheck.error };
    rel = relCheck.path;
    const key = source + '@' + (ref === null || ref === undefined ? '' : ref) + '#' + rel;
    const tree = await ensureTree(source, ref === null || ref === undefined ? null : ref,
      { fresh: opts.fresh === true });
    if (tree.error !== undefined) return { error: tree.error };
    const memo = docCache[key];
    if (memo !== undefined && memo.at === tree.at) return memo.value;
    const located = await readRepoSkill(tree.root, rel);
    if (!located.ok) {
      const where = rel === '' ? 'SKILL.md' : rel + '/SKILL.md';
      return {
        error: 'No SKILL.md at "' + where + '" in ' + source + ' at "' + String(tree.branch)
          + '" — the path may have moved or been renamed upstream. ' + located.error,
      };
    }
    const out = {
      ok: true,
      name: parseSkillName(located.content, fallbackSkillName(source, rel)),
      rel,
      branch: tree.branch,
      content: located.content,
      dir: located.dir,
    };
    docCache[key] = { at: tree.at, value: out };
    return out;
  }

  /**
   * Install one skill from a GitHub repository at an explicit path, or
   * reinstall it when the same source and path are already recorded there.
   *
   * Shared by `github-install` and the GitHub branch of `update`. The target
   * root comes only from the caller's own resolution — target/projectPath for
   * an install, the owning skills root for an update — never from a request
   * field such as the `rootOverride` that the skills.sh path accepts.
   *
   * Identity is source + skillPath. A folder of the same name from anywhere
   * else is refused, with or without `force`: `force` only allows replacing a
   * locally edited copy of the same skill, after the caller has confirmed it.
   *
   * @param source - `owner/repo`.
   * @param rel - repository-relative skill directory, `''` for the root.
   * @param root - absolute skills root the folder belongs in.
   * @param kind - `global` or `project`, reported back only.
   * @param force - allow replacing a locally edited copy of the same skill.
   * @param opts.refSpec - pre-resolved ref (an update uses the recorded branch).
   * @param opts.destName - reuse this folder name (an update stays in place).
   * @param opts.fresh - bypass the archive cache TTL.
   * @param opts.job - job record, for phases and the final wire key/name.
   * @returns the existing install result shape.
   */
  async function githubInstallCore(source, rel, root, kind, force, opts = {}) {
    const j = opts.job;
    // A path from an update comes out of the manifest, so validate it here as
    // well as in the install request: no `..`, no absolute or drive path.
    const relCheck = repoPathOk(rel, true);
    if (!relCheck.ok) return { ok: false, error: relCheck.error };
    rel = relCheck.path;
    let rs = opts.refSpec;
    if (rs === undefined) {
      const parsed = parseGithubInput(source);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      rs = await resolveGithubRef(parsed);
    }
    // A non-root row's key is already final; a root row's name — and so its
    // key — is only known after the archive is read, so it gets no progress
    // frame until the key is set below. Every frame then carries one key.
    if (j && rel !== '') j.phase = 'checking ' + source + (rs.codeloadRef !== '' ? ' at ' + rs.codeloadRef : '');
    const tree = await ensureTree(source, rs.codeloadRef === '' ? null : rs.codeloadRef,
      { fresh: opts.fresh === true });
    if (tree.error !== undefined) return { ok: false, error: tree.error };
    const actualRef = String(tree.branch);
    if (j && rel !== '') j.phase = 'reading ' + actualRef;

    const located = await readRepoSkill(tree.root, rel);
    if (!located.ok) {
      const where = rel === '' ? 'SKILL.md' : rel + '/SKILL.md';
      return {
        ok: false,
        error: 'No SKILL.md at "' + where + '" in ' + source + ' at "' + actualRef + '". ' + located.error,
      };
    }
    const derivedName = parseSkillName(located.content, fallbackSkillName(source, rel));
    const name = opts.destName === undefined ? derivedName : String(opts.destName);
    if (j) {
      // The final row identity: an install knows the ref and the skill's folder.
      // For a root skill the folder name comes from the archive, so the
      // handler's first snapshot carries a provisional tail (the repository
      // name) and this is the key every later SSE frame carries instead.
      j.name = name;
      j.key = source + '@' + actualRef + '/' + (rel === '' ? name : rel);
      j.phase = 'reading ' + actualRef;
    }
    if (!SKILL_SLUG_RE.test(name)) {
      return {
        ok: false,
        error: 'The skill name "' + name + '" is not a valid folder name. '
          + 'A skill folder must be lowercase letters, digits and dashes.',
      };
    }
    const rootAbs = resolve(String(root));
    const destDir = join(rootAbs, name);
    if (dirname(resolve(destDir)) !== rootAbs) {
      return { ok: false, error: 'Refusing to install outside the skills root.' };
    }
    const skillPath = rel === '' ? 'SKILL.md' : rel + '/SKILL.md';
    const mf = await readManifest(rootAbs);
    const prior = mf.skills[name];
    const priorMode = prior !== undefined && prior !== null && typeof prior === 'object'
      && String(prior.mode === undefined ? 'install' : prior.mode) === 'install'
      ? prior : null;
    const sameOrigin = priorMode !== null
      && String(priorMode.source) === source
      && String(priorMode.skillPath) === skillPath;
    const destExists = await exists(destDir);
    if (destExists && !sameOrigin) {
      return {
        ok: false,
        error: 'Something already exists at ' + destDir + ' that was not installed from '
          + source + ' at "' + skillPath + '". Refusing to overwrite it.',
      };
    }

    // Same source and path: a reinstall. It is only safe to replace the folder
    // when its digest still matches what was installed, or the caller confirmed.
    let locallyModified = false;
    if (destExists && sameOrigin) {
      const flag = await localEditFlag(priorMode, destDir);
      if (flag !== null) locallyModified = flag;
    }
    if (destExists && locallyModified && force !== true) {
      return {
        ok: false,
        locallyModified: true,
        error: 'The installed copy has local changes, and replacing it would discard them. '
          + 'Confirm the overwrite to continue.',
      };
    }

    let priorDisabled = null;
    if (destExists) {
      try {
        priorDisabled = disableFlagOf(await readFile(join(destDir, 'SKILL.md'), 'utf8')) === true;
      } catch (e) {
        priorDisabled = null;
      }
    }

    // Replacing the folder would also take the state files the skill wrote for
    // itself. Collect them before the old copy goes, and restore them after the
    // new content is in. Real local edits are not collected, so a confirmed
    // replacement still discards them.
    let runtimeKept = [];
    if (destExists) runtimeKept = await collectRuntimeArtifacts(destDir);

    if (j) j.phase = 'installing';
    try {
      await mkdir(rootAbs, { recursive: true });
      if (destExists) await rm(destDir, { recursive: true, force: true });
      // Regular files and directories only: a link in the archive must neither
      // be followed nor reproduced into the skills root.
      const copied = await copySkillTree(located.dir, destDir);
      let mdInfo = null;
      try {
        mdInfo = await lstat(join(destDir, 'SKILL.md'));
      } catch (e) {
        mdInfo = null;
      }
      if (mdInfo === null || mdInfo.isSymbolicLink() || !mdInfo.isFile() || copied.files === 0) {
        await rm(destDir, { recursive: true, force: true });
        return { ok: false, error: 'the copy produced no SKILL.md' };
      }
    } catch (e) {
      return { ok: false, error: 'could not copy the skill into place: ' + errMsg(e) };
    }

    if (runtimeKept.length > 0) await restoreRuntimeArtifacts(destDir, runtimeKept);

    if (priorDisabled !== null) {
      try {
        const now = await readFile(join(destDir, 'SKILL.md'), 'utf8');
        const next = withDisableFlag(now, priorDisabled);
        if (next !== null && next !== now) await writeFile(join(destDir, 'SKILL.md'), next, 'utf8');
      } catch (e) {
        /* a usable copy without the flag still beats failing the install */
      }
    }

    const copyDig = await dirDigestPair(destDir);
    const dig = copyDig.full;
    const cleanDig = copyDig.clean;
    const upDig = await dirDigest(located.dir);
    const now = String(Date.now());
    const record = {
      source,
      // The skill id and path both come from the repository path, never from a
      // basename guess: for a root skill the id is its folder name.
      skillId: rel === '' ? name : basename(rel),
      branch: actualRef,
      skillPath,
      hash: dig.hash,
      hashNoRuntime: cleanDig.hash,
      hashVersion: DIGEST_VERSION,
      fileCount: dig.files.length,
      upstreamHash: upDig.hash,
      upstreamVersion: UPSTREAM_VERSION,
      upstreamAt: now,
      mode: 'install',
      at: now,
      origin: 'github',
      refKind: String(rs.refKind),
      refName: actualRef,
      follow: rs.follow === true,
    };
    // Seed the cheap check for a branch-following entry. Fixed versions are
    // never checked, so they need no ids. Best effort: an unreachable API only
    // means the first check re-baselines instead of reporting a release.
    if (record.follow) {
      try {
        const branchArg = actualRef === 'HEAD' ? undefined : actualRef;
        const head = await commitShaAt(source, '', branchArg);
        if (head.ok) {
          record.repoHead = head.sha;
          if (rel === '') {
            record.skillSha = head.sha;
          } else {
            const dirSha = await commitShaAt(source, rel, branchArg);
            if (dirSha.ok) record.skillSha = dirSha.sha;
          }
          record.upstreamCheckedAt = String(Date.now());
        }
      } catch (e) {
        /* the archive is already in place; the ids are an optimisation */
      }
    }
    const mf2 = await readManifest(rootAbs);
    mf2.skills[name] = record;
    await writeManifest(rootAbs, mf2);

    // The content changed, so any cached verdict for this root is stale.
    try {
      const after = await readManifest(rootAbs);
      after.lastCheckAt = '0';
      if (after.lastCheckResults !== null && typeof after.lastCheckResults === 'object') {
        delete after.lastCheckResults[name];
      }
      await writeManifest(rootAbs, after);
    } catch (e) {
      /* a stale cache entry only costs one extra request */
    }
    if (j) j.phase = 'done';
    return {
      ok: true,
      name,
      dir: destDir,
      root: rootAbs,
      targetKind: kind,
      via: 'archive',
      written: dig.files.length > 0 ? dig.files : ['SKILL.md'],
      failed: [],
      skipped: [],
    };
  }

  /**
   * The in-repository directory holding a skill, or `''` for a repository-root
   * skill. The recorded path is relative to the archive's tree root, so it is
   * already the repository path.
   */
  function skillDirOf(entry) {
    const p = String(entry.skillPath === undefined ? '' : entry.skillPath).replace(/\\/g, '/');
    if (p === '' || p === 'SKILL.md') return '';
    const cut = p.lastIndexOf('/');
    return cut <= 0 ? '' : p.slice(0, cut);
  }

  /**
   * Whether the installed copy was edited since it was installed.
   *
   * Purely local, so it costs no request. Runtime artifacts the skill generates
   * for itself are ignored here (see localEditState); everything else counts.
   * `null` means the recorded digest was written to rules this build cannot
   * read, and nothing is claimed either way.
   */
  async function localEditFlag(entry, dir) {
    const state = await localEditState(entry, dir);
    return state.edited;
  }

  /** The skills root a listed skill belongs to, used to locate its manifest. */
  function rootOfSkill(s) {
    if (s.dir === null) return null;
    const d = String(s.dir);
    if (basename(d) === String(s.name)) {
      const parent = dirname(d);
      if (basename(parent) === 'skills') return parent;
    }
    return dirname(d);
  }

  /** Resolve the destination root for an install or import. */
  async function targetRoot(args) {
    const a = args || {};
    const kind = a.target === 'project' ? 'project' : 'global';
    if (kind === 'project') {
      const pp = a.projectPath ? String(a.projectPath) : '';
      if (!pp) return { error: 'Select a project before installing locally.' };
      // A project root is where files are written, so a stale or mistyped
      // value must fail here instead of creating a directory that happens to
      // be named after it. Reads stay tolerant of a gap; writes do not.
      if (!isAbsolute(pp)) {
        return { error: 'The project path must be an absolute directory.' };
      }
      let st;
      try {
        st = await stat(pp);
      } catch (e) {
        st = undefined;
      }
      if (st === undefined || !st.isDirectory()) {
        return { error: 'The project directory does not exist.' };
      }
      return { root: join(await projectRoot(pp), '.dsh', 'skills'), kind: 'project' };
    }
    const g = await globalRoot();
    if (g === undefined) return { error: 'Could not determine the global skills directory.' };
    return { root: g, kind: 'global' };
  }

  const exists = async (p) => {
    try {
      await lstat(p);
      return true;
    } catch (e) {
      return false;
    }
  };

  /** The client-facing view of every skill visible in one scope. */
  /**
   * Read the catalog, preferring the answer that says whether it is finished.
   *
   * 0.3 added `snapshot()`, whose `complete` flag distinguishes "this skill does
   * not exist" from "discovery has not finished looking". The panel used to
   * infer that from the filesystem, because a refresh racing DSH's own cache
   * invalidation could be answered with a catalog that still listed a skill
   * already deleted. Older hosts have no `snapshot`: `list` is the answer then,
   * and an answer that never asks the question is taken as complete.
   */
  async function readCatalog(opts) {
    const svc = ctx.skills;
    if (svc !== undefined && typeof svc.snapshot === 'function') {
      try {
        const snap = await svc.snapshot(opts);
        if (snap !== null && typeof snap === 'object' && Array.isArray(snap.skills)) {
          return { skills: snap.skills, complete: snap.complete !== false };
        }
      } catch (e) {
        /* fall through to list */
      }
    }
    return { skills: await svc.list(opts), complete: true };
  }

  async function buildSkills(agent, projectPath) {
    const opts = skillOptions(agent, projectPath);
    let catalog;
    let globalOnly = null;
    if (projectPath) {
      const pair = await Promise.all([
        readCatalog(opts),
        readCatalog(skillOptions(agent)).then(
          (v) => v,
          () => null,
        ),
      ]);
      catalog = pair[0];
      globalOnly = pair[1] === null ? null : pair[1].skills;
    } else {
      catalog = await readCatalog(opts);
    }
    const list = catalog.skills;
    const globalSources = {};
    if (globalOnly !== null) {
      for (const s of globalOnly) globalSources[String(s.name)] = String(s.source);
    }
    const skills = list.map((s) => {
      const b = s.resourceBase;
      const nm = String(s.name);
      const gsrc = globalSources[nm];
      return {
        name: nm,
        description: String(s.description === undefined ? '' : s.description),
        whenToUse: s.whenToUse === undefined ? null : String(s.whenToUse),
        source: String(s.source),
        provider: String(s.provider),
        modelInvocable: !!(s.invocation && s.invocation.modelInvocable),
        userInvocable: !!(s.invocation && s.invocation.userInvocable),
        dir: b && b.kind === 'directory' && b.path ? String(b.path) : null,
        togglable: false,
        ownerNote: null,
        mode: null,
        shadowsGlobal: projectPath && gsrc !== undefined && gsrc !== String(s.source) ? gsrc : null,
      };
    });

    // A skill is only editable here when it is a real directory that DSH owns;
    // a link belongs to another tool and must not be rewritten.
    //
    // The same stat answers a second question: whether the skill is still on
    // disk. DSH answers `list()` from a discovery cache, and the watcher that
    // invalidates that cache settles a moment after this panel's own `rm`. The
    // refresh the panel runs straight after a successful remove therefore raced
    // the watcher and could be answered from a catalog that still held the
    // deleted skill, so the row stayed until the page was reloaded. A directory
    // that no longer exists cannot be an installed skill, so drop it here — but
    // only for the sources this panel may remove, never for a provider whose
    // catalog is not plain local directories.
    const probes = await Promise.all(
      skills.map(async (s) => {
        if (s.dir === null) return { note: 'no-directory', gone: false };
        try {
          const li = await lstat(s.dir);
          if (li.isSymbolicLink()) return { note: 'link', gone: false };
        } catch (e) {
          const absent = e !== null && typeof e === 'object' && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
          const owned = s.source === 'user-dsh' || s.source === 'project-dsh';
          return { note: 'lstat-failed', gone: absent && owned };
        }
        if (s.source !== 'user-dsh' && s.source !== 'project-dsh') return { note: 'not-owned', gone: false };
        return { note: null, gone: false };
      }),
    );
    const live = [];
    for (let i = 0; i < skills.length; i += 1) {
      // Only trust a missing directory when DSH said its discovery finished. An
      // incomplete catalog is a snapshot of a search still running, so a gap in
      // it says nothing about the disk — and dropping a row on that basis is how
      // a skill disappears from the panel while it is still installed.
      if (probes[i].gone && catalog.complete) continue;
      if (probes[i].note === null) skills[i].togglable = true;
      else skills[i].ownerNote = probes[i].note;
      live.push(skills[i]);
    }

    const manifests = {};
    for (const s of live) {
      const root = rootOfSkill(s);
      if (root === null) continue;
      if (manifests[root] === undefined) manifests[root] = await readManifest(root);
      const e = manifests[root].skills[s.name];
      if (e !== undefined && typeof e === 'object') {
        s.mode = e.mode === undefined ? 'install' : String(e.mode);
        // Where a direct GitHub install came from, and whether it follows a
        // branch or is pinned. Other records simply carry no `github` field.
        if (e.origin === 'github') {
          s.github = {
            source: String(e.source === undefined ? '' : e.source),
            path: skillDirOf(e),
            refName: String(e.refName === undefined ? '' : e.refName),
            refKind: String(e.refKind === undefined ? '' : e.refKind),
            follow: e.follow !== false,
            pinned: e.follow === false,
          };
        }
      }
    }
    // Carried on the array rather than in a second return value: four callers
    // iterate the list directly, and rewriting them to unwrap an object would be
    // churn for one boolean. Non-enumerable, so a spread cannot resurrect it.
    Object.defineProperty(live, 'complete', { value: catalog.complete, enumerable: false });
    return live;
  }

  /** Map `repository/skillId` to its install mode, so search results can be badged. */
  async function installedMap(projectPath) {
    const out = {};
    const roots = [];
    const g = await globalRoot();
    if (g !== undefined) roots.push(g);
    if (projectPath) roots.push(join(await projectRoot(projectPath), '.dsh', 'skills'));
    for (const root of roots) {
      const mf = await readManifest(root);
      for (const nm in mf.skills) {
        const e = mf.skills[nm];
        if (e === null || typeof e !== 'object') continue;
        const src = String(e.source === undefined ? '' : e.source);
        const sid = String(e.skillId === undefined ? nm : e.skillId);
        // Imported skills record a local path, which must not collide with a
        // repository key.
        if (src === '' || src.indexOf('/') < 0) continue;
        out[src + '/' + sid] = e.mode === undefined ? 'install' : String(e.mode);
      }
    }
    return out;
  }

  /** Install (or re-install) one skill from its repository archive. */
  async function doInstall(a, force) {
    const source = String(a.source);
    const skillId = String(a.skillId);
    // An update has to land back where the skill already lives, not wherever the
    // panel's scope selector happens to point. Without this, updating a
    // project-scoped skill silently installed a second copy into the global root
    // instead of replacing the one the user was looking at.
    const tr = a.rootOverride === undefined
      ? await targetRoot(a)
      : { root: String(a.rootOverride), kind: a.targetKind };
    if (tr.error) return { ok: false, error: tr.error };

    const doc = await fetchDoc(source, skillId);
    if (!doc.ok) return { ok: false, error: doc.error };

    // The directory name follows the skill's own frontmatter name, not the
    // search-result id, so a renamed upstream skill lands in one stable place.
    const name = doc.name === '' ? skillId : doc.name;
    const destDir = join(tr.root, name);

    // Replacing an existing folder takes more than asking for it: the panel's
    // own record has to say that this very repository put a skill of this name
    // there. That is the Reinstall a search result offers for a skill it
    // already installed, and it is deliberately not the same thing as a folder
    // that merely shares the name — a hand-written skill is not ours to
    // overwrite, so that case still refuses below.
    const prior = (await readManifest(tr.root)).skills[name];
    const replace =
      force === true
      || (prior !== undefined
        && typeof prior === 'object'
        && String(prior.mode === undefined ? 'install' : prior.mode) === 'install'
        && String(prior.source) === source
        && String(prior.skillId) === skillId);

    if (!replace && (await exists(destDir))) {
      return {
        ok: false,
        error: 'Something already exists at ' + destDir
          + ', and it was not installed from ' + source + '.',
      };
    }

    // Replacing the folder would drop the panel's own model-invocation switch,
    // because upstream mostly does not ship the flag. Carry the setting across
    // by hand, so an update refreshes the skill without resetting a preference.
    let priorDisabled = null;
    let runtimeKept = [];
    if (replace && (await exists(destDir))) {
      try {
        priorDisabled = disableFlagOf(await readFile(join(destDir, 'SKILL.md'), 'utf8')) === true;
      } catch (e) {
        priorDisabled = null;
      }
      // The skill's own runtime state (see isRuntimeArtifact) is carried across
      // the replacement too; a confirmed overwrite still discards real edits.
      runtimeKept = await collectRuntimeArtifacts(destDir);
    }

    try {
      await mkdir(tr.root, { recursive: true });
      if (replace) await rm(destDir, { recursive: true, force: true });
      // fs.cp copies bytes, so a skill's scripts and assets survive intact.
      await cp(doc.dir, destDir, { recursive: true });
      if (!(await exists(join(destDir, 'SKILL.md')))) {
        await rm(destDir, { recursive: true, force: true });
        return { ok: false, error: 'the copy produced no SKILL.md' };
      }
    } catch (e) {
      return { ok: false, error: 'could not copy the skill into place: ' + errMsg(e) };
    }

    if (runtimeKept.length > 0) await restoreRuntimeArtifacts(destDir, runtimeKept);

    if (priorDisabled !== null) {
      try {
        const now = await readFile(join(destDir, 'SKILL.md'), 'utf8');
        const next = withDisableFlag(now, priorDisabled);
        if (next !== null && next !== now) await writeFile(join(destDir, 'SKILL.md'), next, 'utf8');
      } catch (e) {
        /* a usable copy without the flag still beats failing the install */
      }
    }

    // Baseline the digest of what was actually copied, so a later check can ask
    // two separate questions: has upstream moved, and has this copy been edited.
    // The second baseline is read from the archive rather than from the copy, so
    // the first question is answered against upstream and nothing else.
    const copyDig = await dirDigestPair(destDir);
    const dig = copyDig.full;
    const cleanDig = copyDig.clean;
    const entries = dig.files;
    const upDig = await dirDigest(String(doc.dir));

    const mf = await readManifest(tr.root);
    const skillPath = doc.rel === '' ? 'SKILL.md' : doc.rel + '/SKILL.md';
    mf.skills[name] = {
      source,
      skillId,
      branch: doc.branch,
      skillPath,
      hash: dig.hash,
      hashNoRuntime: cleanDig.hash,
      hashVersion: DIGEST_VERSION,
      fileCount: entries.length,
      upstreamHash: upDig.hash,
      upstreamVersion: UPSTREAM_VERSION,
      upstreamAt: String(Date.now()),
      mode: 'install',
      at: String(Date.now()),
    };

    // Seed the commit ids the cheap check compares against, so the next check
    // can settle this skill without a second request. Best effort: if the API
    // cannot be reached the fields are simply absent, and the first check that
    // does reach it re-baselines instead of reporting a release that never was.
    const parts = splitSource(source);
    if (parts !== null) {
      try {
        const head = await commitShaAt(parts.owner + '/' + parts.repo, '');
        if (head.ok) {
          const dir = skillPath === 'SKILL.md' ? '' : skillPath.slice(0, skillPath.lastIndexOf('/'));
          let sha = head.sha;
          if (dir !== '') {
            const c = await commitShaAt(parts.owner + '/' + parts.repo, dir);
            if (c.ok) sha = c.sha;
          }
          mf.skills[name].repoHead = head.sha;
          mf.skills[name].skillSha = sha;
          mf.skills[name].upstreamCheckedAt = String(Date.now());
        }
      } catch (e) {
        /* the archive is already in place; the ids are an optimisation */
      }
    }

    await writeManifest(tr.root, mf);

    // The content changed, so any cached verdict for this root is stale. The
    // background check would otherwise keep showing the previous answer.
    try {
      const after = await readManifest(tr.root);
      after.lastCheckAt = '0';
      await writeManifest(tr.root, after);
    } catch (e) {
      /* a stale cache entry only costs one extra request */
    }

    return {
      ok: true,
      name,
      dir: destDir,
      root: tr.root,
      targetKind: tr.kind,
      via: 'archive',
      written: entries.length > 0 ? entries : ['SKILL.md'],
      failed: [],
      skipped: [],
    };
  }

  /** ------------------------------------------------------------------ methods */

  const handlers = {
    /** Panel scopes and environment capabilities. */
    async bootstrap() {
      const out = {
        ok: true,
        projects: [],
        globalRoot: null,
        webAvailable: ctx.get('web') !== undefined,
        subprocessAvailable: ctx.get('subprocess') !== undefined,
        platform,
      };
      try {
        const g = await globalRoot();
        out.globalRoot = g === undefined ? null : g;
      } catch (e) {
        /* reported as null */
      }
      const wr = ctx.get('workspaceRegistry');
      if (wr !== undefined) {
        try {
          // A workspace has no `path` of its own: that field is `undefined` on
          // the real entity, and stringifying it used to turn every project
          // scope into the literal value "undefined". Its directory lives in
          // the environment store, keyed by defaultEnvironmentId. The old
          // `w.path` read stays as a fallback for older registries and test
          // doubles that only expose the path.
          const envs = wr.environments;
          const list = wr.list();
          const projects = [];
          for (const w of Array.isArray(list) ? list : []) {
            let dir = '';
            try {
              if (envs !== undefined && typeof envs.mainDirectory === 'function') {
                dir = String(envs.mainDirectory(w.defaultEnvironmentId) || '');
              }
            } catch (e) {
              dir = '';
            }
            if (dir === '' && typeof w.path === 'string' && w.path !== '') dir = w.path;
            if (dir === '') continue;
            projects.push({
              id: String(w.id),
              title: String(w.title === undefined ? '' : w.title),
              path: dir,
            });
          }
          out.projects = projects;
        } catch (e) {
          out.projectsError = errMsg(e);
        }
      }
      return out;
    },

    /** Installed skills plus the repository keys already present. */
    async list(args) {
      const a = args || {};
      const agent = resolveAgent(a.sessionId);
      try {
        const projectPath = a.projectPath ? String(a.projectPath) : '';
        const pair = await Promise.all([buildSkills(agent, projectPath), installedMap(projectPath)]);
        let scopeCwd = projectPath || null;
        if (agent !== undefined) {
          try {
            scopeCwd = String(agent.session.header.cwd);
          } catch (e) {
            /* informational only */
          }
        }
        const g2 = (await globalRoot()) || null;
        return {
          ok: true,
          skills: pair[0],
          // Whether discovery had finished when this answer was built. The panel
          // uses it to tell "no such skill" from "still looking".
          complete: pair[0].complete !== false,
          revision: catalogRevision,
          installed: pair[1],
          scopeCwd,
          globalRoot: g2,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /** The full SKILL.md of one installed skill, for the read-only viewer. */
    async body(args) {
      const a = args || {};
      const opts = skillOptions(resolveAgent(a.sessionId), a.projectPath);
      try {
        const def = await ctx.skills.get(String(a.name), opts);
        if (def === undefined) return { ok: false, error: 'Skill not found.' };
        return {
          ok: true,
          name: String(def.name),
          content: String(def.content),
          path: def.path ? String(def.path) : null,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /** Toggle whether a skill is auto-injected into the model context. */
    async 'set-enabled'(args) {
      const a = args || {};
      const opts = skillOptions(resolveAgent(a.sessionId), a.projectPath);
      try {
        const def = await ctx.skills.get(String(a.name), opts);
        if (def === undefined) return { ok: false, error: 'Skill not found.' };
        const p = def.path === undefined ? '' : String(def.path);
        if (p === '') return { ok: false, error: 'This skill has no file to edit.' };
        try {
          const li = await lstat(dirname(p));
          if (li.isSymbolicLink()) {
            return {
              ok: false,
              error: 'This skill is a link, so its file is shared with another tool and will not be edited here.',
            };
          }
        } catch (e) {
          /* proceed: lstat failure alone is not a reason to refuse */
        }
        const updated = withDisableFlag(await readFile(p, 'utf8'), a.enabled !== true);
        if (updated === null) {
          return { ok: false, error: 'This skill has no YAML frontmatter to update.' };
        }
        await writeFile(p, updated, 'utf8');
        return { ok: true, name: String(def.name), path: p, modelInvocable: a.enabled === true };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Delete a skill.
     *
     * A link is unlinked rather than removed recursively, so the folder it
     * points at — which belongs to whoever created it — is left untouched. That
     * holds for a Windows junction and a POSIX symlink alike.
     */
    async uninstall(args) {
      const a = args || {};
      const projectPath = a.projectPath ? String(a.projectPath) : '';
      const opts = skillOptions(resolveAgent(a.sessionId), projectPath);
      try {
        const def = await ctx.skills.get(String(a.name), opts);
        if (def === undefined) return { ok: false, error: 'Skill not found.' };
        const src = String(def.source);
        const p = def.path === undefined ? '' : String(def.path);
        if (p === '') return { ok: false, error: 'This skill has no directory to remove.' };
        const dir = dirname(p);

        // Refuse anything outside a root this panel is allowed to own.
        const roots = [];
        const g = await globalRoot();
        if (g !== undefined) roots.push(g);
        if (projectPath) {
          const pr = await projectRoot(projectPath);
          roots.push(join(pr, '.dsh', 'skills'));
          roots.push(join(pr, '.agents', 'skills'));
        }
        const inside = roots.some((r) => {
          const a2 = r.replace(/[\\/]+$/, '').toLowerCase();
          const b2 = dir.replace(/[\\/]+$/, '').toLowerCase();
          // Derive the separator from `platform` rather than `path.sep` so the
          // two platform decisions in this file stay consistent and testable.
          return b2 !== a2 && b2.startsWith(a2 + (platform === 'win32' ? '\\' : '/'));
        });
        if (!inside) {
          return { ok: false, error: 'Refusing to remove: not inside a known skills root.' };
        }
        if (src !== 'user-dsh' && src !== 'project-dsh') {
          // Same rule the panel already shows as a "built-in" tag: this skill
          // ships inside DSH or an installed plugin, so the folder to delete is
          // not a folder in a skills root — and is not ours to delete.
          return {
            ok: false,
            error: 'This skill ships with DSH or an installed plugin, so there is no folder in a skills root to remove.',
          };
        }

        let li;
        try {
          li = await lstat(dir);
        } catch (e) {
          return { ok: false, error: 'The skill directory no longer exists.' };
        }
        const isLink = li.isSymbolicLink();

        let detail = '';
        try {
          if (isLink) await unlink(dir);
          else await rm(dir, { recursive: true, force: true });
        } catch (e) {
          detail = errMsg(e);
        }

        const removed = !(await exists(dir));
        if (removed) {
          try {
            const rootDir = basename(dir) === String(def.name) ? dirname(dir) : dir;
            const mf = await readManifest(rootDir);
            if (mf.skills[String(def.name)] !== undefined) {
              delete mf.skills[String(def.name)];
              await writeManifest(rootDir, mf);
            }
          } catch (e) {
            /* a stale manifest entry is harmless */
          }
        }
        return {
          ok: removed,
          name: String(def.name),
          dir,
          linked: isLink,
          removed,
          detail: removed ? '' : detail,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Compare every panel-installed skill against upstream.
     *
     * Asks by commit id rather than by content: one request per repository says
     * whether anything in it moved at all, and a skill directory's last commit
     * says whether that skill moved. Nothing is downloaded, so a check costs
     * kilobytes instead of every repository's archive — on the slow link this
     * was reported from, 26.8 MB and four and a half minutes became about 40 KB
     * and a couple of seconds.
     *
     * A repository whose tip is unchanged settles every skill inside it without
     * a second request. A result stands for `MIN_CHECK_MS`, so reloading the page
     * asks nothing; pass `force` to bypass that.
     *
     * If api.github.com cannot answer for a repository, that repository falls
     * back to comparing archives, which is slow but still correct. Content is
     * read only for installs and updates.
     */
    async 'check-updates'(args) {
      const a = args || {};
      const agent = resolveAgent(a.sessionId);
      try {
        const skills = await buildSkills(agent, a.projectPath ? String(a.projectPath) : '');

        // Skills the panel installed, grouped by the root whose manifest records
        // them — one manifest read per root rather than one per skill.
        const byRoot = new Map();
        const updates = {};
        for (const s of skills) {
          if (s.mode !== 'install') continue;
          const root = rootOfSkill(s);
          if (root === null || s.dir === null) {
            updates[s.name] = { status: 'no-record' };
            continue;
          }
          if (!byRoot.has(root)) byRoot.set(root, []);
          byRoot.get(root).push(s);
        }

        let checkedAt = 0;
        let cached = false;
        let rateLimited = false;
        let fellBack = false;

        for (const [root, list] of byRoot) {
          const mf = await readManifest(root);
          const last = Number(mf.lastCheckAt === undefined ? 0 : mf.lastCheckAt);

          // Reuse is opt-in, and only the background check asks for it: a call
          // that says nothing means "check now" and always asks upstream. The
          // recent result is also what the panel shows as "last checked", so it
          // is recorded either way.
          if (a.reuse === true && a.force !== true
            && Date.now() - last < MIN_CHECK_MS
            && mf.lastCheckResults !== undefined && mf.lastCheckResults !== null) {
            for (const nm in mf.lastCheckResults) updates[nm] = mf.lastCheckResults[nm];
            cached = true;
            checkedAt = Math.max(checkedAt, last);
            continue;
          }

          const r = await checkRoot(root, mf, list);
          Object.assign(updates, r.updates);
          if (r.rateLimited) rateLimited = true;
          if (r.fellBack) fellBack = true;
          checkedAt = Math.max(checkedAt, r.checkedAt);
        }

        // A fixed GitHub entry never appears in the results, even when a round
        // cached before it was pinned still carries an entry under its name.
        for (const s of skills) {
          if (s.github !== undefined && s.github.pinned && updates[s.name] !== undefined) {
            delete updates[s.name];
          }
        }

        return {
          ok: true,
          updates,
          checkedAt: checkedAt === 0 ? null : checkedAt,
          cached,
          rateLimited,
          fellBack,
          nextCheckInMs: MIN_CHECK_MS,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Re-install one skill, but only after confirming it actually changed.
     *
     * Started as a job rather than answered inline. The archive download is the
     * slow part on this kind of link, and it used to be the whole request:
     * closing the settings panel dropped the answer, so a finished update looked
     * like a failed one. The caller now gets a job id and polls, and the work
     * does not know the request existed.
     *
     * The cheap checks still run here, before any job starts, so a mistyped name
     * or a skill with no recorded source is rejected while the caller is still
     * listening.
     */
    async update(args) {
      const a = args || {};
      const agent = resolveAgent(a.sessionId);
      const name = String(a.name || '');
      if (name === '') return { ok: false, error: 'No skill name was given.' };
      const job = startJob('update', name, async (j) => {
      try {
        const skills = await buildSkills(agent, a.projectPath ? String(a.projectPath) : '');
        let found = null;
        for (const s of skills) {
          if (s.name === name) {
            found = s;
            break;
          }
        }
        if (found === null) return { ok: false, error: 'Skill not found.' };
        const root = rootOfSkill(found);
        if (root === null || found.dir === null) {
          return { ok: false, error: 'This skill has no directory.' };
        }
        const mf = await readManifest(root);
        const e = mf.skills[name];
        if (e === undefined) {
          return { ok: false, error: 'No recorded source for this skill, so it cannot be updated.' };
        }
        if (String(e.mode) !== 'install') {
          return { ok: false, error: 'This skill was imported, and imported skills are not updated.' };
        }

        if (e.origin === 'github') {
          // A fixed tag or commit is deliberately not followed; there is no
          // "latest" for it, and silently moving it would defeat the pin.
          if (e.follow === false) {
            const pinnedKind = String(e.refKind === 'tag' || e.refKind === 'commit' ? e.refKind : 'version');
            return {
              ok: false,
              error: 'This skill is pinned to a fixed ' + pinnedKind
                + ' and cannot be updated. Reinstall it from GitHub to pick another version.',
            };
          }
          const rel = skillDirOf(e);
          const branchName = String(e.refName === undefined ? '' : e.refName);
          const ref = branchName !== '' && branchName !== 'HEAD' ? branchName : null;
          j.phase = 'reading upstream';
          // The recorded path is read at the recorded branch, bypassing the
          // archive TTL: an update has to see the branch as it is now.
          const chk = await fetchGithubDoc(String(e.source), ref, rel, { fresh: true });
          if (!chk.ok) return { ok: false, error: chk.error };
          const up = await dirDigest(String(chk.dir));
          if (up.files.length === 0) {
            return { ok: false, error: 'The repository archive could not be read this time. Try again.' };
          }
          j.phase = 'comparing';
          const verdict = await compareWithUpstream(root, name, e, String(found.dir), up.hash);
          if (verdict.status === 'current') {
            return {
              ok: true,
              upToDate: true,
              name,
              written: [],
              failed: [],
              via: null,
              rebased: verdict.rebased === true,
            };
          }
          const locallyModified = verdict.locallyModified;
          if (locallyModified && a.force !== true) {
            return {
              ok: false,
              locallyModified: true,
              error: 'This skill has local changes, and updating replaces the whole folder.',
            };
          }
          const g = await globalRoot();
          const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase();
          j.phase = 'downloading and writing';
          const r2 = await githubInstallCore(String(e.source), rel, root,
            g !== undefined && norm(root) === norm(g) ? 'global' : 'project', true, {
              refSpec: {
                refKind: 'branch',
                refName: branchName,
                follow: true,
                codeloadRef: ref === null ? '' : ref,
              },
              destName: name,
              job: j,
            });
          if (!r2.ok) return r2;
          return {
            ok: true,
            upToDate: false,
            name: r2.name,
            dir: r2.dir,
            written: r2.written,
            failed: r2.failed,
            via: r2.via,
            replacedLocalChanges: locallyModified,
          };
        }

        // No memo to drop first: `fetchDoc` answers for the tree generation it
        // read from, so a re-downloaded archive is always read freshly.
        j.phase = 'reading upstream';
        const chk = await fetchDoc(String(e.source), String(e.skillId));
        if (!chk.ok) return { ok: false, error: chk.error };

        // Upstream may not have moved at all. Then there is nothing to apply and
        // the installed copy is left strictly alone, local edits included. The
        // verdict is upstream's: a switch flip or an edit cannot reach it.
        const up = await dirDigest(String(chk.dir));
        if (up.files.length === 0) {
          // The tree vanished under us; saying "no change" would be a guess, and
          // installing from a tree we cannot read is not possible.
          return { ok: false, error: 'The repository archive could not be read this time. Try again.' };
        }
        j.phase = 'comparing';
        const verdict = await compareWithUpstream(root, name, e, String(found.dir), up.hash);
        if (verdict.status === 'current') {
          return {
            ok: true,
            upToDate: true,
            name,
            written: [],
            failed: [],
            via: null,
            rebased: verdict.rebased === true,
          };
        }

        // An update replaces the folder outright, so a copy that no longer
        // matches the baseline would lose whatever was changed in it. Say so and
        // let the caller decide; `force` is that decision.
        const locallyModified = verdict.locallyModified;
        if (locallyModified && a.force !== true) {
          return {
            ok: false,
            locallyModified: true,
            error: 'This skill has local changes, and updating replaces the whole folder.',
          };
        }

        const g = await globalRoot();
        const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase();
        j.phase = 'downloading and writing';
        const r = await doInstall(
          {
            source: String(e.source),
            skillId: String(e.skillId),
            rootOverride: root,
            targetKind: g !== undefined && norm(root) === norm(g) ? 'global' : 'project',
          },
          true,
        );
        if (!r.ok) return r;
        return {
          ok: true,
          upToDate: false,
          name: r.name,
          dir: r.dir,
          written: r.written,
          failed: r.failed,
          via: r.via,
          replacedLocalChanges: locallyModified,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
      }, undefined, { projectPath: a.projectPath ? String(a.projectPath) : '' });
      return { ok: true, job: snapshot(job) };
    },

    /** One job's current state, for the panel's poll. */
    async job(args) {
      const id = String((args || {}).id || '');
      const reg = nativeJobRegistry();
      if (reg !== undefined) {
        const meta = nativeJobMeta.get(id);
        if (meta === undefined) return { ok: false, error: 'No such job.' };
        let view;
        try {
          view = reg.get(id);
        } catch (e) {
          view = undefined;
        }
        return { ok: true, job: snapshot(meta, view) };
      }
      const found = jobs.get(id);
      if (found === undefined) return { ok: false, error: 'No such job.' };
      return { ok: true, job: snapshot(found) };
    },

    /** Every job this plugin row still remembers, newest first. */
    async jobs() {
      return { ok: true, jobs: allJobSnapshots().reverse(), now: Date.now() };
    },

    /**
     * Whether anything has changed since the caller last looked.
     *
     * Tiny on purpose: the panel polls this while it is open, and reloads the
     * list only when the number moves. That is how a change made elsewhere —
     * another tool, DSH's own skill UI, a hand-edited folder — reaches a panel
     * that is already on screen.
     */
    async 'catalog-revision'() {
      return { ok: true, revision: catalogRevision };
    },

    /**
     * Attach a repository to a skill this panel did not install.
     *
     * Only the panel's own installs carry provenance, so a skill brought in from
     * a repository by other means is skipped by every check. Nothing on disk can
     * stand in for it either: a folder unpacked from a tarball has no `.git`, so
     * there is no remote to read. The source has to be stated once. After that
     * the skill is indistinguishable from a panel install.
     *
     * Two phases on purpose. Without `confirm` this only reports what the
     * repository holds, because attaching is what lets a later update REPLACE
     * the local folder — a guessed source would let someone else's copy
     * overwrite the user's own work.
     */
    async adopt(args) {
      const a = args || {};
      const agent = resolveAgent(a.sessionId);
      try {
        const name = String(a.name || '');
        if (name === '') return { ok: false, error: 'No skill was named.' };
        // Accept what a person is likely to paste: a full URL, a clone URL, or
        // the bare owner/repo the search results already use.
        const source = String(a.source || '')
          .trim()
          .replace(/^https?:\/\/github\.com\//i, '')
          .replace(/\.git$/i, '')
          .replace(/\/+$/, '');
        if (!/^[^/\s]+\/[^/\s]+$/.test(source)) {
          return { ok: false, error: 'Give the source as owner/repo.' };
        }

        const skills = await buildSkills(agent, a.projectPath ? String(a.projectPath) : '');
        let found = null;
        for (const s of skills) {
          if (s.name === name) {
            found = s;
            break;
          }
        }
        if (found === null) return { ok: false, error: 'Skill not found.' };
        if (found.dir === null) return { ok: false, error: 'This skill has no directory.' };
        const root = rootOfSkill(found);
        if (root === null) return { ok: false, error: 'This skill has no skills root.' };

        const skillId = String(a.skillId || name);
        const doc = await fetchDoc(source, skillId);
        if (!doc.ok) return { ok: false, error: doc.error };

        const upstream = await dirDigest(String(doc.dir));
        const localCopy = await dirDigestPair(String(found.dir));
        const local = localCopy.full;
        const localClean = localCopy.clean;
        const skillPath = doc.rel === '' ? 'SKILL.md' : doc.rel + '/SKILL.md';
        const existing = (await readManifest(root)).skills[name];

        if (a.confirm !== true) {
          return {
            ok: true,
            needsConfirm: true,
            name,
            found: { name: doc.name, skillPath, fileCount: upstream.files.length },
            localFileCount: local.files.length,
            matchesUpstream: upstream.hash === local.hash,
            replaces: existing === undefined ? null : String(existing.source),
          };
        }

        const mf = await readManifest(root);
        mf.skills[name] = {
          source,
          skillId,
          branch: doc.branch,
          skillPath,
          // The copy's own digest is baselined from what is on disk: this copy
          // may be a fork, and the local baseline's job is to notice your edits,
          // not to flag your own work as an edit the instant you attach it.
          hash: local.hash,
          // Runtime artifacts already in this folder are not edits either, so
          // the local-edit comparison skips them from the start.
          hashNoRuntime: localClean.hash,
          hashVersion: DIGEST_VERSION,
          fileCount: local.files.length,
          // The upstream baseline is what the repository holds right now, which
          // is what a later "has upstream moved" has to be measured against.
          // Attaching still reports no pending update: with both baselines on
          // today's content, the next change reported is upstream's own.
          upstreamHash: upstream.hash,
          upstreamVersion: UPSTREAM_VERSION,
          upstreamAt: String(Date.now()),
          mode: 'install',
          adopted: true,
          at: String(Date.now()),
        };
        await writeManifest(root, mf);
        return {
          ok: true,
          adopted: true,
          name,
          source,
          skillId,
          skillPath,
          matchesUpstream: upstream.hash === local.hash,
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Import a skill folder from disk, by link or by copy.
     *
     * `fs.symlink(..., 'junction')` creates a Windows junction without needing
     * elevation; on POSIX the type argument is ignored and a normal symlink is
     * made. Either way the original folder stays the source of truth.
     */
    async 'import-skill'(args) {
      const a = args || {};
      const raw = String(a.sourcePath || '').trim();
      if (raw === '') return { ok: false, error: 'Give the folder that holds the skill (or its SKILL.md).' };
      const mode = a.mode === 'copy' ? 'copy' : 'link';
      try {
        let skillDir = raw;
        let info = null;
        try {
          info = await lstat(raw);
        } catch (e) {
          info = null;
        }
        if (info === null) return { ok: false, error: 'Path not found: ' + raw };
        if (info.isFile()) {
          if (basename(raw).toLowerCase() !== 'skill.md') {
            return { ok: false, error: 'That file is not a SKILL.md.' };
          }
          skillDir = dirname(raw);
        } else if (!info.isDirectory()) {
          return { ok: false, error: 'Path is neither a folder nor SKILL.md.' };
        }

        let mdText = '';
        try {
          mdText = await readFile(join(skillDir, 'SKILL.md'), 'utf8');
        } catch (e) {
          return { ok: false, error: 'No readable SKILL.md inside ' + skillDir };
        }
        const name = parseSkillName(mdText, basename(skillDir));
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
          return { ok: false, error: 'Could not derive a valid skill name.' };
        }

        const tr = await targetRoot(a);
        if (tr.error) return { ok: false, error: tr.error };
        const destDir = join(tr.root, name);
        if (await exists(destDir)) {
          return { ok: false, error: 'Something already exists at ' + destDir };
        }

        await mkdir(tr.root, { recursive: true });
        let written = [];
        if (mode === 'link') {
          try {
            await symlink(skillDir, destDir, platform === 'win32' ? 'junction' : 'dir');
          } catch (e) {
            return { ok: false, error: 'Link creation failed: ' + errMsg(e) };
          }
          written = ['(link)'];
        } else {
          try {
            await cp(skillDir, destDir, { recursive: true });
          } catch (e) {
            return { ok: false, error: 'Copy failed: ' + errMsg(e) };
          }
          try {
            written = await readdir(destDir);
          } catch (e) {
            written = ['SKILL.md'];
          }
        }

        const mf = await readManifest(tr.root);
        mf.skills[name] = {
          source: skillDir,
          skillId: name,
          branch: '',
          skillPath: 'SKILL.md',
          hash: hashText(mdText.trim()),
          mode,
          at: String(Date.now()),
        };
        await writeManifest(tr.root, mf);

        return {
          ok: true,
          name,
          dir: destDir,
          root: tr.root,
          targetKind: tr.kind,
          mode,
          written,
          skipped: [],
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Search skills.sh.
     *
     * Fetched directly rather than through `ctx.web`, because that capability is
     * a deployment choice and the choice can change what a body *is*. A profile
     * that points `fetchProvider` at DeepSeek's Fetch API — which exists to turn
     * a **page** into Markdown — hands back `{\"query\":\"pdf\",...}`: the JSON
     * with its punctuation escaped, which no JSON parser accepts. The plugin's
     * archive pipeline already reads codeload and api.github.com directly, so
     * reading a JSON API directly is the same rule, not a new exception.
     *
     * The provider stays as the fallback, for a deployment whose egress is only
     * reachable through it, and its escaped text is unescaped before parsing.
     */
    async search(args) {
      const q = String((args && args.query) || '').trim();
      if (q.length < 2) return { ok: false, error: 'Enter at least two characters.' };
      const url = SKILLS_API + '?q=' + encodeURIComponent(q) + '&limit=30';
      try {
        const direct = await fetchSkillsJson(url);
        if (direct.ok) return direct;

        const w = ctx.get('web');
        if (w === undefined) return { ok: false, error: direct.error };

        const r = await w.fetch({ url });
        if (r.statusCode !== 200) {
          return { ok: false, error: 'skills.sh returned HTTP ' + r.statusCode + '.' };
        }
        const text = String(r.body && r.body.content !== undefined ? r.body.content : '');
        const parsed = parseSkillsJson(text);
        if (parsed.ok) return parsed;
        return { ok: false, error: direct.error };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Read a GitHub repository and list the skills it holds, without writing
     * anything. Backs the "install from a GitHub repository" block: the user
     * sees candidates, picks one, and only then is `github-install` called.
     */
    async 'github-inspect'(args) {
      const a = args || {};
      try {
        const parsed = parseGithubInput(a.url);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const rs = await resolveGithubRef(parsed);
        const tree = await ensureTree(parsed.source, rs.codeloadRef === '' ? null : rs.codeloadRef);
        if (tree.error !== undefined) return { ok: false, error: tree.error };
        const refName = String(tree.branch);
        const found = [];
        if (parsed.path !== '') {
          // A link that already names a folder narrows the answer to that one
          // folder: if it holds no SKILL.md, say so instead of scanning around.
          const one = await readRepoSkill(tree.root, parsed.path);
          if (!one.ok) {
            return {
              ok: false,
              error: 'No SKILL.md directly inside "' + parsed.path + '" in ' + parsed.source
                + ' at "' + refName + '"; a linked folder must itself contain SKILL.md. ' + one.error,
            };
          }
          found.push({ rel: parsed.path, content: one.content });
        } else {
          for (const d of await listSkillDirs(tree.root)) {
            let content;
            try {
              content = await readFile(join(d.abs, 'SKILL.md'), 'utf8');
            } catch (e) {
              continue;
            }
            found.push({ rel: d.rel, content });
          }
          if (found.length === 0) {
            return {
              ok: false,
              error: 'No SKILL.md found in ' + parsed.source + ' at "' + refName
                + '", so there is nothing to install.',
            };
          }
        }
        return {
          ok: true,
          source: parsed.source,
          refKind: rs.refKind,
          refName,
          follow: rs.follow === true,
          candidates: found.map((f) => ({
            name: parseSkillName(f.content, fallbackSkillName(parsed.source, f.rel)),
            rel: f.rel,
            description: descriptionSummary(f.content),
          })),
        };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Install one skill from a GitHub repository at an explicit path.
     *
     * The URL is parsed and the ref re-resolved on the server; `path` only
     * selects which folder inside the freshly read archive is meant, and the
     * destination root comes solely from `target`/`projectPath`. The download
     * and the folder rewrite are a job, so closing the panel does not strand
     * them; the job's `key` is the row the panel shows busy.
     */
    async 'github-install'(args) {
      const a = args || {};
      try {
        if (options.run === undefined && ctx.get('subprocess') === undefined) {
          return { ok: false, error: 'No subprocess capability is available, so archives cannot be extracted.' };
        }
        const parsed = parseGithubInput(a.url);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        const relCheck = repoPathOk(a.path === undefined ? '' : a.path, true);
        if (!relCheck.ok) return { ok: false, error: relCheck.error };
        const rel = relCheck.path;
        // Only target/projectPath decide where this lands. Nothing else in the
        // request object reaches the installer, so a caller cannot name a root.
        const tr = await targetRoot({
          target: a.target === 'project' ? 'project' : 'global',
          projectPath: a.projectPath ? String(a.projectPath) : '',
        });
        if (tr.error) return { ok: false, error: tr.error };
        const force = a.force === true;
        // Resolve just the ref now: it names the job's row and its lock. The
        // archive is downloaded by the job, not while this request waits.
        let rs;
        try {
          rs = await resolveGithubRef(parsed);
        } catch (e) {
          rs = {
            refKind: parsed.ref !== '' && COMMIT_RE.test(parsed.ref) ? 'commit' : 'branch',
            refName: parsed.ref,
            follow: true,
            codeloadRef: parsed.ref,
          };
        }
        const keyRef = rs.codeloadRef !== '' ? rs.codeloadRef : 'HEAD';
        const rowName = rel === '' ? parsed.repo : basename(rel);
        const job = startJob('install', rowName, async (j) => {
          try {
            // Re-resolve the ref inside the job from the parsed URL: the
            // branch/tag/commit decision is the server's, made again when the
            // work actually runs rather than trusted from an earlier answer.
            let jobRef = rs;
            try {
              jobRef = await resolveGithubRef(parsed);
            } catch (e) {
              /* keep the handler's resolution when the API is unreachable */
            }
            return await githubInstallCore(parsed.source, rel, tr.root, tr.kind, force,
              { refSpec: jobRef, job: j });
          } catch (e) {
            return { ok: false, error: errMsg(e) };
          }
        }, 'install:' + parsed.source + '@' + keyRef, {
          wireKey: parsed.source + '@' + keyRef + '/' + (rel === '' ? parsed.repo : rel),
          projectPath: a.projectPath ? String(a.projectPath) : '',
        });
        return { ok: true, job: snapshot(job) };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },

    /**
     * Install one skill from a repository archive.
     *
     * A job, like an update, for two reasons that are really the same one: it is
     * long, and it is independent. Long, so closing the settings panel must not
     * strand the answer. Independent, so a second install must not wait behind
     * the first — the lock is the repository being read, not the plugin, which
     * lets different skills download and unpack at the same time while a second
     * job on the same repository still takes its turn.
     *
     * The capability check runs here, before any job starts, so a deployment
     * without a subprocess service is answered immediately instead of by a job
     * the panel has to poll to discover it could never have worked.
     */
    async install(args) {
      const a = args || {};
      if (options.run === undefined && ctx.get('subprocess') === undefined) {
        return { ok: false, error: 'No subprocess capability is available, so archives cannot be extracted.' };
      }
      const source = String(a.source || '');
      const skillId = String(a.skillId || '');
      if (source === '' || skillId === '') {
        return { ok: false, error: 'An install needs both a source and a skill id.' };
      }
      // The cheap part of a project install is answered before a job starts,
      // so a stale scope is a plain error instead of a job that fails later.
      if (a.target === 'project') {
        const tr = await targetRoot(a);
        if (tr.error) return { ok: false, error: tr.error };
      }
      const job = startJob('install', skillId, async (j) => doInstall(a, false),
        'install:' + source, { projectPath: a.projectPath ? String(a.projectPath) : '' });
      return { ok: true, job: snapshot(job) };
    },
  };
  // The SSE stream is a GET with a live response, so it is not one of the JSON
  // methods above; the route calls this by name before reading a body.
  Object.defineProperty(handlers, 'openEvents', { value: openEvents });
  return handlers;
}
