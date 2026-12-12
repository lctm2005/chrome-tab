import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const eslint = new ESLint({ cwd: repositoryRoot });

async function lint(source, filePath) {
  const [result] = await eslint.lintText(source, { filePath: fileURLToPath(new URL(filePath, new URL('../', import.meta.url))) });
  return result.messages.filter((message) => message.severity === 2);
}

test('lint reports an identifier that the panel uses without importing it', async () => {
  const messages = await lint(
    "const plan = planTidyGroups([]);\nexport default plan;\n",
    'sidepanel.js',
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].ruleId, 'no-undef');
  assert.match(messages[0].message, /planTidyGroups/u);
});

test('lint accepts imported identifiers and extension globals in runtime modules', async () => {
  const messages = await lint(
    "import { planTidyGroups } from './src/shared/tab-utils.js';\n"
    + 'export const run = () => {\n'
    + '  planTidyGroups([]);\n'
    + '  chrome.storage.local.get(null);\n'
    + '  document.body.append();\n'
    + '  queueMicrotask(() => structuredClone(new URL(location.href)));\n'
    + '};\n',
    'sidepanel.js',
  );

  assert.deepEqual(messages, []);
});

test('lint allows Node globals in scripts and tests', async () => {
  const source = "process.stdout.write(String(Buffer.from('x')));\nexport const scope = globalThis;\n";

  assert.deepEqual(await lint(source, 'scripts/fixture.mjs'), []);
  assert.deepEqual(await lint(source, 'tests/fixture.test.js'), []);
});

test('npm run check lints the repository', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.match(packageJson.scripts.lint, /\beslint\b/u);
  assert.match(packageJson.scripts.check, /(^|&&)\s*eslint\b/u);
});
