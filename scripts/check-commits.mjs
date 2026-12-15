import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every line of product code was traced through the history to find out how
// regressions get in here. Half of what the fix commits added was code that had
// existed before, and 72% of what they had written was deleted again by feature
// commits of 300 or more product lines that rewrote a region of a file. So the
// two rules a script can hold are the size of a commit, and whether a commit
// that deletes a fix knows it.

// The code an installed extension runs. Tests and scripts are left out: a
// change to them cannot take a behaviour away.
export const PRODUCT_PATHS = Object.freeze([
  'sidepanel.js',
  'background.js',
  'sidepanel.html',
  'sidepanel.css',
  'manifest.json',
  'src/shared/',
]);
export const DEFAULT_MAX_ADDED_LINES = 300;
// Shorter lines are too common to belong to the commit that wrote them.
export const MIN_TRACKED_LINE_LENGTH = 20;
// `git log` prints a short hash of this length, which is what a commit body
// can quote.
export const HASH_PREFIX_LENGTH = 7;

const RECORD = '\x01';
const FIELD = '\x02';
const NULL_BLOB = '0'.repeat(40);
const EMPTY_PROFILE = { counts: new Map(), tracked: new Set() };
const USAGE = `usage: node scripts/check-commits.mjs [--base <rev>] [--head <rev>] [--max-lines <n>]

Checks every commit in <base>..<head>, oldest first. The base is origin/main,
or main when there is no remote.

- A commit may add at most 300 lines to product files that already existed.
  A new file is not limited: it deletes nothing.
- A commit that deletes a line a fix commit wrote names that fix by its commit
  hash in its body.
`;

// A commit is a fix when its subject says so first. A feature commit that
// mentions a fix along the way is still a feature commit.
export function isFixSubject(subject = '') {
  return /^(fix|bugfix|hotfix|regression)\b/i.test(String(subject).trim());
}

function git(repoDir, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${String(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

export function resolveRevision(repoDir, revision) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], {
    cwd: repoDir,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function resolveBase(repoDir, candidates = ['origin/main', 'main']) {
  for (const candidate of candidates) {
    const hash = resolveRevision(repoDir, candidate);
    if (hash) return { revision: candidate, hash };
  }
  return null;
}

// `git log --raw` output with the format collectCommitChecks asks for, oldest
// commit first. A merge is one record, diffed against its first parent, since
// that is what lands on the branch.
export function parseProductLog(output) {
  const commits = [];
  let current = null;
  for (const line of output.split('\n')) {
    if (line.startsWith(RECORD)) {
      const [hash, parents, subject] = line.slice(1).split(FIELD);
      current = { hash, parents: parents.split(' ').filter(Boolean), subject, files: [] };
      commits.push(current);
    } else if (line.startsWith(':') && current) {
      const [meta, path] = line.slice(1).split('\t');
      const [oldMode, newMode, oldBlob, newBlob, status] = meta.split(' ');
      current.files.push({ path, status, oldMode, newMode, oldBlob, newBlob });
    }
  }
  return commits;
}

// The content of each blob, in the order asked for.
export function readBlobs(repoDir, blobIds) {
  const blobs = new Map();
  if (blobIds.length === 0) return blobs;
  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: repoDir,
    input: `${blobIds.join('\n')}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git cat-file failed: ${String(result.stderr || '').trim()}`);
  }
  const output = result.stdout;
  let offset = 0;
  for (const blobId of blobIds) {
    const headerEnd = output.indexOf(10, offset);
    const [sha, type, size] = output.toString('utf8', offset, headerEnd).split(' ');
    if (type !== 'blob') throw new Error(`git cat-file: ${sha} is not a blob`);
    const bodyEnd = headerEnd + 1 + Number(size);
    blobs.set(blobId, output.toString('utf8', headerEnd + 1, bodyEnd));
    offset = bodyEnd + 1;
  }
  return blobs;
}

// Every line with the number of times it occurs, and the lines long enough to
// be attributed to the commit that wrote them.
export function profileLines(text) {
  const counts = new Map();
  const tracked = new Set();
  for (const rawLine of text.split('\n')) {
    if (!rawLine) continue;
    const line = rawLine.replace(/\r$/u, '');
    counts.set(line, (counts.get(line) || 0) + 1);
    const stripped = line.trim();
    if (stripped.length >= MIN_TRACKED_LINE_LENGTH) tracked.add(stripped);
  }
  return { counts, tracked };
}

export function collectCommitChecks({
  repoDir,
  base = null,
  head = 'HEAD',
  maxAddedLines = DEFAULT_MAX_ADDED_LINES,
}) {
  const headHash = resolveRevision(repoDir, head);
  if (!headHash) throw new Error(`No commit "${head}"`);
  let baseHash = null;
  if (base) {
    baseHash = resolveRevision(repoDir, base);
    if (!baseHash) throw new Error(`No commit "${base}"`);
  }
  const range = baseHash ? `${baseHash}..${headHash}` : headHash;
  const checked = new Set(git(repoDir, ['rev-list', range]).split('\n').filter(Boolean));
  const log = git(repoDir, [
    'log',
    `--format=${RECORD}%H${FIELD}%P${FIELD}%s`,
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '--diff-merges=first-parent',
    '--topo-order',
    '--reverse',
    '--root',
    headHash,
    '--',
    ...PRODUCT_PATHS,
  ]);

  const profiles = new Map(); // blob id -> lines, kept while a later commit can still show it
  const latest = new Map(); // path -> blob id the next commit on its line is diffed against
  const origins = new Map(); // path and line -> the commit that wrote it as a fix, or the last one otherwise
  const commits = [];
  for (const commit of parseProductLog(log)) {
    const isFix = isFixSubject(commit.subject);
    const missing = new Set();
    for (const file of commit.files) {
      for (const blobId of [file.oldBlob, file.newBlob]) {
        if (blobId !== NULL_BLOB && !profiles.has(blobId)) missing.add(blobId);
      }
    }
    for (const [blobId, text] of readBlobs(repoDir, [...missing])) {
      profiles.set(blobId, profileLines(text));
    }

    let addedToExisting = 0;
    const deletedFixes = new Map(); // fix commit -> the lines of it this commit deletes
    for (const file of commit.files) {
      const before = file.oldBlob === NULL_BLOB ? EMPTY_PROFILE : profiles.get(file.oldBlob);
      const after = file.newBlob === NULL_BLOB ? EMPTY_PROFILE : profiles.get(file.newBlob);
      if (file.status !== 'A' && file.status !== 'D') {
        for (const [line, count] of after.counts) {
          const previous = before.counts.get(line) || 0;
          if (count > previous) addedToExisting += count - previous;
        }
      }
      // A line that comes back keeps the fix that wrote it. A revert or a
      // rewrite that restores it is not the reason it exists.
      for (const line of after.tracked) {
        if (before.tracked.has(line)) continue;
        const key = `${file.path}\n${line}`;
        const origin = origins.get(key);
        if (!origin || !origin.fix) {
          origins.set(key, { commit: commit.hash, fix: isFix, subject: commit.subject });
        }
      }
      for (const line of before.tracked) {
        if (after.tracked.has(line)) continue;
        const origin = origins.get(`${file.path}\n${line}`);
        if (!origin?.fix || origin.commit === commit.hash) continue;
        const deleted = deletedFixes.get(origin.commit)
          || { commit: origin.commit, subject: origin.subject, lines: [] };
        deleted.lines.push({ path: file.path, line });
        deletedFixes.set(origin.commit, deleted);
      }
      if (file.newBlob === NULL_BLOB) latest.delete(file.path);
      else latest.set(file.path, file.newBlob);
    }
    const inUse = new Set(latest.values());
    for (const blobId of profiles.keys()) {
      if (!inUse.has(blobId)) profiles.delete(blobId);
    }

    if (!checked.has(commit.hash)) continue;
    const message = deletedFixes.size === 0 ? '' : git(repoDir, ['log', '-1', '--format=%B', commit.hash]);
    const unnamed = [...deletedFixes.values()].filter(
      (deleted) => !message.includes(deleted.commit.slice(0, HASH_PREFIX_LENGTH)),
    );
    const unnamedLines = unnamed.reduce((total, deleted) => total + deleted.lines.length, 0);
    commits.push({
      commit: commit.hash,
      subject: commit.subject,
      isFix,
      addedToExisting,
      deletedFixes: [...deletedFixes.values()],
      problems: [
        ...(addedToExisting > maxAddedLines
          ? [{ rule: 'size', added: addedToExisting, limit: maxAddedLines }]
          : []),
        ...(unnamed.length > 0 ? [{ rule: 'deleted-fix', fixes: unnamed, lines: unnamedLines }] : []),
      ],
    });
  }
  const violations = commits.filter((entry) => entry.problems.length > 0);
  return { base: baseHash, head: headHash, maxAddedLines, commits, violations };
}

export function formatCommitChecks(report) {
  const short = (hash) => hash.slice(0, HASH_PREFIX_LENGTH);
  const from = report.base ? short(report.base) : 'the first commit';
  const lines = [`[check-commits] ${report.commits.length} commit(s) from ${from} to ${short(report.head)}`];
  if (report.violations.length === 0) {
    lines.push(`[check-commits] passed: no commit adds more than ${report.maxAddedLines} lines to existing product files, and none deletes fix code without naming the fix`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(`[check-commits] failed: ${report.violations.length} commit(s) break the rules`);
  for (const violation of report.violations) {
    lines.push(`${short(violation.commit)} ${violation.subject}`);
    for (const problem of violation.problems) {
      if (problem.rule === 'size') {
        lines.push(`  adds ${problem.added} lines to existing product files; the limit is ${problem.limit}. Split the commit.`);
        continue;
      }
      lines.push(`  deletes ${problem.lines} line(s) that fixes wrote and does not name these fixes:`);
      for (const fix of problem.fixes) {
        lines.push(`    ${short(fix.commit)} ${fix.subject}: ${fix.lines.length} line(s)`);
        for (const { path, line } of fix.lines.slice(0, 3)) {
          lines.push(`      ${path}: ${line.slice(0, 100)}`);
        }
        if (fix.lines.length > 3) lines.push(`      and ${fix.lines.length - 3} more`);
      }
    }
  }
  lines.push('[check-commits] name each fix in the body by its commit hash and say why its code is no longer needed, or split the commit');
  return `${lines.join('\n')}\n`;
}

export function parseCommitChecksArguments(argv = []) {
  const options = {};
  const values = { '--base': 'base', '--head': 'head', '--max-lines': 'maxLines' };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else if (values[argument]) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} needs a value`);
      options[values[argument]] = argument === '--max-lines' ? Number(value) : value;
      index += 1;
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  if (options.maxLines !== undefined && !Number.isInteger(options.maxLines)) {
    throw new Error('--max-lines needs a whole number');
  }
  return options;
}

export async function runCommitChecksCli(args = [], options = {}) {
  const cwd = options.cwd || process.cwd();
  const writeOutput = options.writeOutput || ((value) => process.stdout.write(value));
  const setExitCode = options.setExitCode || ((value) => { process.exitCode = value; });
  const configured = parseCommitChecksArguments(args);
  if (configured.help) {
    writeOutput(USAGE);
    return { report: null, passed: true };
  }
  const base = configured.base ?? resolveBase(cwd)?.revision ?? null;
  const report = collectCommitChecks({
    repoDir: cwd,
    base,
    head: configured.head ?? 'HEAD',
    maxAddedLines: configured.maxLines ?? DEFAULT_MAX_ADDED_LINES,
  });
  writeOutput(formatCommitChecks(report));
  if (report.violations.length > 0) setExitCode(1);
  return { report, passed: report.violations.length === 0 };
}

export function reportCommitChecksCliError(error, options = {}) {
  const writeError = options.writeError || ((value) => process.stderr.write(value));
  const setExitCode = options.setExitCode || ((value) => { process.exitCode = value; });
  writeError(`[check-commits] ${error?.message || String(error)}\n`);
  setExitCode(1);
}

export async function runCommitChecksCliIfMain(importMetaUrl, argv = process.argv, options = {}) {
  // Both sides go through the real path: under a symlinked checkout, such as
  // /tmp on macOS, the two spellings differ and the gate would pass silently.
  if (!argv[1] || realpathSync(resolve(argv[1])) !== realpathSync(fileURLToPath(importMetaUrl))) return null;
  try {
    return await runCommitChecksCli(argv.slice(2), options);
  } catch (error) {
    reportCommitChecksCliError(error, options);
    return null;
  }
}

void runCommitChecksCliIfMain(import.meta.url);
