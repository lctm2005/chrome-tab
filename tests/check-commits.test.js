import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectCommitChecks,
  formatCommitChecks,
  isFixSubject,
  parseCommitChecksArguments,
  parseProductLog,
  profileLines,
  readBlobs,
  runCommitChecksCli,
  runCommitChecksCliIfMain,
} from '../scripts/check-commits.mjs';

const scriptUrl = new URL('../scripts/check-commits.mjs', import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
// Longer than the shortest line the check tracks.
const GUARD = 'if (!snapshot.space) return panelStateBeforeTheSwitch();';
const REPLACEMENT = "if (!snapshot.space) return console.warn('no snapshot space');";
const filler = (start, count) => Array.from(
  { length: count },
  (_, index) => `const entry${start + index} = computeEntry(${start + index}, snapshot);`,
);
const FIX_SUBJECT = 'fix: keep the panel state across a Space switch';

function createRepository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'check-commits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=T',
    '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false',
    '-c', 'commit.template=/dev/null',
    // A global template directory would install the Gerrit hook in every
    // temporary repository, seconds per commit.
    '-c', 'init.templateDir=',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'gc.auto=0',
    ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const write = (path, lines) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), lines.length === 0 ? '' : `${lines.join('\n')}\n`);
  };
  const commit = (subject, ...body) => {
    git('add', '-A');
    git('commit', '-q', '-m', subject, ...body.flatMap((paragraph) => ['-m', paragraph]));
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, write, commit };
}

// A root commit, then a fix that adds one guard line to sidepanel.js. `lines`
// is what the file holds after the fix.
function seedRepository(t, guard = GUARD) {
  const repository = createRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const root = repository.commit('feat: first lines');
  repository.write('sidepanel.js', [...filler(0, 5), guard]);
  const fix = repository.commit(FIX_SUBJECT);
  return { ...repository, root, fix, lines: [...filler(0, 5), guard] };
}

function checkSince(repository, base, extra = {}) {
  return collectCommitChecks({ repoDir: repository.dir, base, head: 'HEAD', ...extra });
}

test('a commit is a fix when its subject says so first', () => {
  assert.equal(isFixSubject('fix: keep the panel state'), true);
  assert.equal(isFixSubject('Fix a dropped row shown at the end'), true);
  assert.equal(isFixSubject('fix(panel): keep the panel state'), true);
  assert.equal(isFixSubject('hotfix: 0.5.23'), true);
  assert.equal(isFixSubject('regression: Add Space broken'), true);
  assert.equal(isFixSubject('feat: hierarchy identity model; Escape fix'), false);
  assert.equal(isFixSubject('test: e2e scenarios pass; fix drag layout'), false);
  assert.equal(isFixSubject('prefix the title with the Tag name'), false);
  assert.equal(isFixSubject(), false);
});

test('parses the raw log into commits with the product files they change', () => {
  const none = '0'.repeat(40);
  const first = '0'.repeat(39) + '1';
  const second = '0'.repeat(39) + '2';
  const log = [
    `\x01${first}\x02\x02feat: first lines`,
    `:000000 100644 ${none} ${first} A\tsidepanel.js`,
    `:000000 100644 ${none} ${second} A\tsrc/shared/state.js`,
    '',
    `\x01${second}\x02${first}\x02fix: a guard`,
    `:100644 100644 ${first} ${second} M\tsidepanel.js`,
    '',
  ].join('\n');
  assert.deepEqual(parseProductLog(log), [
    {
      hash: first,
      parents: [],
      subject: 'feat: first lines',
      files: [
        { path: 'sidepanel.js', status: 'A', oldMode: '000000', newMode: '100644', oldBlob: none, newBlob: first },
        { path: 'src/shared/state.js', status: 'A', oldMode: '000000', newMode: '100644', oldBlob: none, newBlob: second },
      ],
    },
    {
      hash: second,
      parents: [first],
      subject: 'fix: a guard',
      files: [{ path: 'sidepanel.js', status: 'M', oldMode: '100644', newMode: '100644', oldBlob: first, newBlob: second }],
    },
  ]);
});

test('profiles count every line and track the long ones, trimmed', () => {
  const profile = profileLines('const a = 1;\n  const shared = computeValue(snapshot);\r\nconst shared = computeValue(snapshot);\n\n}\n');
  assert.deepEqual([...profile.counts], [
    ['const a = 1;', 1],
    ['  const shared = computeValue(snapshot);', 1],
    ['const shared = computeValue(snapshot);', 1],
    ['}', 1],
  ]);
  assert.deepEqual([...profile.tracked], ['const shared = computeValue(snapshot);']);
});

test('reads the content of each blob asked for', (t) => {
  const repository = createRepository(t);
  repository.write('sidepanel.js', filler(0, 2));
  repository.write('src/shared/state.js', ['export const state = {};']);
  repository.commit('feat: files');
  const [sidepanel, state] = ['sidepanel.js', 'src/shared/state.js']
    .map((path) => repository.git('rev-parse', `HEAD:${path}`));
  const blobs = readBlobs(repository.dir, [sidepanel, state]);
  assert.equal(blobs.get(sidepanel), `${filler(0, 2).join('\n')}\n`);
  assert.equal(blobs.get(state), 'export const state = {};\n');
  assert.deepEqual(readBlobs(repository.dir, []), new Map());
});

test('a commit that deletes a line a fix wrote is reported with the fix and the line', (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const feature = repository.commit('feat: switch Space without a saved panel state');
  const report = checkSince(repository, repository.fix);
  assert.equal(report.commits.length, 1);
  assert.equal(report.commits[0].commit, feature);
  assert.equal(report.commits[0].isFix, false);
  assert.deepEqual(report.commits[0].problems, [{
    rule: 'deleted-fix',
    lines: 1,
    fixes: [{
      commit: repository.fix,
      subject: FIX_SUBJECT,
      lines: [{ path: 'sidepanel.js', line: GUARD }],
    }],
  }]);
  assert.deepEqual(report.violations, [report.commits[0]]);
});

test('naming the fix by its commit hash in the body is enough', (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const feature = repository.commit(
    'feat: switch Space without a saved panel state',
    `Removes the guard ${repository.fix.slice(0, 7)} added: every Space has a panel state now.`,
  );
  const report = checkSince(repository, repository.fix);
  assert.equal(report.commits[0].commit, feature);
  assert.equal(report.commits[0].deletedFixes.length, 1);
  assert.deepEqual(report.commits[0].problems, []);
  assert.equal(report.violations.length, 0);
});

test('naming another commit that touched the line is not naming the fix', (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const removal = repository.commit('feat: drop the guard for now');
  repository.write('sidepanel.js', [...filler(0, 5), GUARD]);
  repository.commit('feat: bring the guard back');
  repository.write('sidepanel.js', filler(0, 5));
  const feature = repository.commit('feat: drop it again', `Drops what ${removal.slice(0, 7)} described.`);
  const report = checkSince(repository, repository.fix);
  const last = report.commits.at(-1);
  assert.equal(last.commit, feature);
  // The line came back, so it is still the fix's line, not the commit that restored it.
  assert.deepEqual(last.problems[0].fixes.map((fix) => fix.commit), [repository.fix]);
});

test('a fix that rewrites the line of another fix names that fix too', (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', [...filler(0, 5), REPLACEMENT]);
  const secondFix = repository.commit('fix: warn when a Space has no snapshot');
  const report = checkSince(repository, repository.fix);
  assert.equal(report.commits[0].commit, secondFix);
  assert.equal(report.commits[0].isFix, true);
  assert.deepEqual(report.commits[0].problems[0].fixes.map((fix) => fix.commit), [repository.fix]);
});

test('a line too short to be attributed, or one a feature commit wrote, is free to delete', (t) => {
  const repository = seedRepository(t, 'if (!ready) return;');
  // Drops the fix's short line and adds a long one.
  repository.write('sidepanel.js', [...filler(0, 5), GUARD]);
  const adds = repository.commit('feat: log the snapshot space');
  // Deletes the line the previous feature commit wrote.
  repository.write('sidepanel.js', filler(0, 5));
  const removes = repository.commit('feat: simplify the switch');
  const report = checkSince(repository, repository.fix);
  assert.deepEqual(report.commits.map((entry) => entry.commit), [adds, removes]);
  assert.equal(report.violations.length, 0, formatCommitChecks(report));
});

test('a line that was brought back is still the fix line when the range starts later', (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const firstDrop = repository.commit('feat: drop the guard');
  repository.write('sidepanel.js', [...filler(0, 5), GUARD]);
  const restore = repository.commit('feat: bring the guard back');
  repository.write('sidepanel.js', filler(0, 5));
  const removal = repository.commit('feat: drop it for good');
  // The range starts after the first drop, so that commit is not what is checked.
  const report = checkSince(repository, firstDrop);
  assert.deepEqual(report.commits.map((entry) => [entry.commit, entry.deletedFixes.length]), [
    [restore, 0],
    [removal, 1],
  ]);
  assert.deepEqual(report.violations.map((entry) => entry.commit), [removal]);
});

test('the size limit counts lines added to product files that already existed', (t) => {
  const repository = seedRepository(t);
  repository.write('src/shared/new-module.js', filler(1000, 500));
  const newFile = repository.commit('feat: a new shared module');
  repository.write('sidepanel.js', [...repository.lines, ...filler(100, 300)]);
  const atLimit = repository.commit('feat: three hundred lines');
  repository.write('sidepanel.js', [...repository.lines, ...filler(400, 301)]);
  const overLimit = repository.commit('feat: three hundred and one lines');
  repository.write('sidepanel.js', [repository.lines.at(-1)]);
  const removal = repository.commit('feat: delete most of the panel');
  repository.write('sidepanel.js', repository.lines.map((line) => `    ${line}`));
  const reindented = repository.commit('style: indent the panel one level');
  const report = checkSince(repository, repository.fix);
  assert.deepEqual(report.commits.map((entry) => [entry.commit, entry.addedToExisting]), [
    [newFile, 0],
    [atLimit, 300],
    [overLimit, 301],
    [removal, 0],
    // Re-indenting is a change to every line, so it counts as adding them.
    [reindented, 6],
  ]);
  assert.deepEqual(report.violations, [report.commits[2]]);
  assert.deepEqual(report.violations[0].problems, [{ rule: 'size', added: 301, limit: 300 }]);
  const stricter = checkSince(repository, repository.fix, { maxAddedLines: 5 });
  assert.deepEqual(stricter.violations.map((entry) => entry.commit), [atLimit, overLimit, reindented]);
});

test('a commit that changes only tests and scripts is not a product commit', (t) => {
  const repository = seedRepository(t);
  repository.write('tests/panel.test.js', filler(0, 400));
  repository.write('scripts/e2e-smoke.mjs', filler(500, 400));
  repository.write('AGENTS.md', ['# rules']);
  repository.commit('test: cover the Space switch');
  const report = checkSince(repository, repository.fix);
  assert.deepEqual(report.commits, []);
});

test('a merge is checked against its first parent', (t) => {
  const repository = seedRepository(t);
  repository.write('background.js', filler(100, 2));
  const main = repository.commit('feat: two lines on main');
  repository.git('checkout', '-q', '-b', 'side', repository.fix);
  repository.write('sidepanel.js', filler(0, 5));
  const branch = repository.commit('feat: branch without the guard');
  repository.git('checkout', '-q', 'main');
  repository.git('merge', '-q', '--no-edit', 'side');
  const merge = repository.git('rev-parse', 'HEAD');
  assert.notEqual(merge, main);
  assert.equal(repository.git('rev-list', '--merges', '-n', '1', 'HEAD'), merge);
  const report = checkSince(repository, repository.root);
  const entry = report.commits.find((item) => item.commit === merge);
  assert.deepEqual(entry.problems.map((problem) => problem.rule), ['deleted-fix']);
  assert.deepEqual(entry.problems[0].fixes.map((fix) => fix.commit), [repository.fix]);
  assert.deepEqual(report.violations.map((item) => item.commit), [branch, merge]);
});

test('parses the command line', () => {
  assert.deepEqual(parseCommitChecksArguments([]), {});
  assert.deepEqual(
    parseCommitChecksArguments(['--base', 'origin/main', '--head', 'HEAD~2', '--max-lines', '50']),
    { base: 'origin/main', head: 'HEAD~2', maxLines: 50 },
  );
  assert.deepEqual(parseCommitChecksArguments(['--help']), { help: true });
  assert.throws(() => parseCommitChecksArguments(['--base']), /--base needs a value/u);
  assert.throws(() => parseCommitChecksArguments(['--max-lines', 'many']), /whole number/u);
  assert.throws(() => parseCommitChecksArguments(['--force']), /unknown argument --force/u);
});

test('the base defaults to origin/main, then main, then the first commit', async (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const feature = repository.commit('feat: drop the guard');
  const run = () => runCommitChecksCli([], {
    cwd: repository.dir,
    writeOutput: () => {},
    setExitCode: () => {},
  });
  repository.git('branch', '-m', 'main', 'trunk');
  const whole = (await run()).report;
  assert.equal(whole.base, null);
  // The root and the commit files are new, and a fix does not delete its own line.
  assert.deepEqual(whole.commits.map((entry) => entry.commit), [repository.root, repository.fix, feature]);
  assert.deepEqual(whole.violations.map((entry) => entry.commit), [feature]);
  repository.git('branch', '-m', 'trunk', 'main');
  assert.deepEqual((await run()).report.commits, []);
  repository.git('update-ref', 'refs/remotes/origin/main', repository.fix);
  const remote = await run();
  assert.equal(remote.report.base, repository.fix);
  assert.equal(remote.passed, false);
  assert.throws(
    () => collectCommitChecks({ repoDir: repository.dir, base: 'no-such-ref' }),
    /No commit "no-such-ref"/u,
  );
});

test('the command line exits with 1 and lists what each commit did wrong', async (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', [...filler(0, 5), ...filler(100, 400)]);
  const feature = repository.commit('feat: a large switch without the guard');
  const exitCodes = [];
  const output = [];
  const options = {
    cwd: repository.dir,
    writeOutput: (text) => output.push(text),
    setExitCode: (code) => exitCodes.push(code),
  };
  const failing = await runCommitChecksCli(['--base', repository.fix], options);
  assert.equal(failing.passed, false);
  assert.deepEqual(exitCodes, [1]);
  assert.equal(output.length, 1);
  assert.equal(output[0], [
    `[check-commits] 1 commit(s) from ${repository.fix.slice(0, 7)} to ${feature.slice(0, 7)}`,
    '[check-commits] failed: 1 commit(s) break the rules',
    `${feature.slice(0, 7)} feat: a large switch without the guard`,
    '  adds 400 lines to existing product files; the limit is 300. Split the commit.',
    '  deletes 1 line(s) that fixes wrote and does not name these fixes:',
    `    ${repository.fix.slice(0, 7)} ${FIX_SUBJECT}: 1 line(s)`,
    `      sidepanel.js: ${GUARD}`,
    '[check-commits] name each fix in the body by its commit hash and say why its code is no longer needed, or split the commit',
    '',
  ].join('\n'));

  repository.git('commit', '-q', '--amend', '-m', 'feat: a large switch without the guard',
    '-m', `Drops the guard of ${repository.fix.slice(0, 7)}.`);
  const amended = repository.git('rev-parse', 'HEAD');
  const passing = await runCommitChecksCli(['--base', repository.fix, '--max-lines', '500'], options);
  assert.equal(passing.passed, true);
  assert.deepEqual(exitCodes, [1]);
  assert.equal(output.length, 2);
  assert.equal(output[1], `[check-commits] 1 commit(s) from ${repository.fix.slice(0, 7)} to ${amended.slice(0, 7)}\n[check-commits] passed: no commit adds more than 500 lines to existing product files, and none deletes fix code without naming the fix\n`);
});

test('the script runs as a command, also through a symlink, and not when imported', async (t) => {
  const repository = seedRepository(t);
  repository.write('sidepanel.js', filler(0, 5));
  const feature = repository.commit('feat: drop the guard');
  // /tmp on macOS is a symlink: the script path and its real path then differ.
  const link = join(repository.dir, 'linked-check.mjs');
  symlinkSync(scriptPath, link);
  const exitCodes = [];
  const output = [];
  const options = {
    cwd: repository.dir,
    writeOutput: (text) => output.push(text),
    writeError: (text) => output.push(text),
    setExitCode: (code) => exitCodes.push(code),
  };
  assert.equal(await runCommitChecksCliIfMain(scriptUrl.href, [process.execPath, fileURLToPath(import.meta.url)], options), null);
  assert.deepEqual(output, []);
  const linked = await runCommitChecksCliIfMain(scriptUrl.href, [process.execPath, link, '--base', repository.fix], options);
  assert.equal(linked.passed, false);
  assert.deepEqual(exitCodes, [1]);
  assert.match(output[0], new RegExp(`^${feature.slice(0, 7)} feat: drop the guard\\n  deletes 1 line`, 'mu'));
  assert.equal(await runCommitChecksCliIfMain(scriptUrl.href, [process.execPath, scriptPath, '--nope'], options), null);
  assert.deepEqual(exitCodes, [1, 1]);
  assert.equal(output[1], '[check-commits] unknown argument --nope\n');
});

test('the usage text is printed for --help without touching the exit code', async () => {
  const output = [];
  const exitCodes = [];
  const result = await runCommitChecksCli(['--help'], {
    writeOutput: (text) => output.push(text),
    setExitCode: (code) => exitCodes.push(code),
  });
  assert.equal(result.passed, true);
  assert.deepEqual(exitCodes, []);
  assert.match(output[0], /^usage: node scripts\/check-commits\.mjs \[--base <rev>\] \[--head <rev>\] \[--max-lines <n>\]/u);
});

test('formats a report with every fix a commit did not name, and three lines of each', () => {
  const base = '1'.repeat(40);
  const head = 'a'.repeat(40);
  const second = '2'.repeat(40);
  const lines = (prefix, path) => Array.from({ length: 5 }, (_, index) => ({ path, line: `${prefix} line number ${index} of the fix` }));
  const entry = {
    commit: head,
    subject: 'feat: rewrite the switch',
    isFix: false,
    addedToExisting: 900,
    deletedFixes: [],
    problems: [
      { rule: 'size', added: 900, limit: 300 },
      {
        rule: 'deleted-fix',
        lines: 10,
        fixes: [
          { commit: base, subject: 'fix: one', lines: lines('first', 'sidepanel.js') },
          { commit: second, subject: 'fix: two', lines: lines('second', 'background.js') },
        ],
      },
    ],
  };
  assert.equal(formatCommitChecks({ base, head, maxAddedLines: 300, commits: [], violations: [] }), [
    '[check-commits] 0 commit(s) from 1111111 to aaaaaaa',
    '[check-commits] passed: no commit adds more than 300 lines to existing product files, and none deletes fix code without naming the fix',
    '',
  ].join('\n'));
  assert.equal(formatCommitChecks({ base: null, head, maxAddedLines: 300, commits: [], violations: [] }).split('\n')[0],
    '[check-commits] 0 commit(s) from the first commit to aaaaaaa');
  assert.equal(formatCommitChecks({ base, head, maxAddedLines: 300, commits: [entry], violations: [entry] }), [
    '[check-commits] 1 commit(s) from 1111111 to aaaaaaa',
    '[check-commits] failed: 1 commit(s) break the rules',
    'aaaaaaa feat: rewrite the switch',
    '  adds 900 lines to existing product files; the limit is 300. Split the commit.',
    '  deletes 10 line(s) that fixes wrote and does not name these fixes:',
    '    1111111 fix: one: 5 line(s)',
    '      sidepanel.js: first line number 0 of the fix',
    '      sidepanel.js: first line number 1 of the fix',
    '      sidepanel.js: first line number 2 of the fix',
    '      and 2 more',
    '    2222222 fix: two: 5 line(s)',
    '      background.js: second line number 0 of the fix',
    '      background.js: second line number 1 of the fix',
    '      background.js: second line number 2 of the fix',
    '      and 2 more',
    '[check-commits] name each fix in the body by its commit hash and say why its code is no longer needed, or split the commit',
    '',
  ].join('\n'));
});
