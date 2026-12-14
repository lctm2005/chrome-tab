import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import {
  STATE_LOCK_GUARD_SOURCE,
  describeUnlockedStateWrites,
  startStateLockGuard,
  unlockedStateWritesByProduct,
} from '../scripts/e2e-state-lock-guard.mjs';

// A lock manager that hands out one exclusive lock at a time, like the browser.
function createLocks() {
  let tail = Promise.resolve();
  return {
    request(name, ...rest) {
      const callback = typeof rest[0] === 'function' ? rest[0] : rest[1];
      const run = async () => callback({ name });
      const result = tail.then(run, run);
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

function installGuard({ locks = createLocks() } = {}) {
  const reports = [];
  const written = [];
  const context = createContext({
    location: { pathname: '/sidepanel.html', search: '?layout=workbench' },
    chrome: { storage: { local: { set: async (values) => { written.push(values); } } } },
    navigator: { locks },
    __spaceTabsReportUnlockedWrite: (payload) => reports.push(JSON.parse(payload)),
    Error,
    JSON,
    String,
    Object,
  });
  context.window = context;
  runInContext(STATE_LOCK_GUARD_SOURCE, context);
  // Installing twice, as happens when a script is evaluated twice, changes nothing.
  runInContext(STATE_LOCK_GUARD_SOURCE, context);
  return { context, reports, written };
}

const writeWorkspace = (context) => context.chrome.storage.local.set({ spaceTabsState: { version: 13 } });
const underLock = (context, write, ...args) => context.navigator.locks.request('space-tabs-shared-state', ...args, write);

test('a workspace write made without the shared lock is reported with its page and stack', async () => {
  const { context, reports, written } = installGuard();
  await writeWorkspace(context);
  assert.equal(written.length, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].page, '/sidepanel.html?layout=workbench');
  assert.match(reports[0].stack, /^at Object\.set|at set|at /);
});

test('a workspace write made while the page holds the shared lock is not reported', async () => {
  for (const args of [[], [{ mode: 'exclusive' }]]) {
    const { context, reports, written } = installGuard();
    await underLock(context, async () => {
      await writeWorkspace(context);
      await writeWorkspace(context);
      return 'kept';
    }, ...args);
    assert.equal(written.length, 2);
    assert.deepEqual(reports, []);
  }
});

test('the guard leaves other keys, other locks and shared requests alone', async () => {
  const { context, reports, written } = installGuard();
  await context.chrome.storage.local.set({ spaceTabsSecrets: { ai: {} } });
  await context.navigator.locks.request('another-lock', async () => writeWorkspace(context));
  await context.navigator.locks.request('space-tabs-shared-state', { mode: 'shared' }, async () => writeWorkspace(context));
  assert.equal(written.length, 3);
  assert.equal(reports.length, 2);
});

test('the lock wrapper returns what the callback returns and releases its count when the callback throws', async () => {
  const { context, reports } = installGuard();
  assert.equal(await underLock(context, async () => 7), 7);
  await assert.rejects(underLock(context, async () => { throw new Error('storage failed'); }), /storage failed/);
  await writeWorkspace(context);
  assert.equal(reports.length, 1);
});

test('startStateLockGuard binds to one session and collects what the page reports', async () => {
  const sent = [];
  let listener = null;
  const client = {
    onEvent(candidate) {
      listener = candidate;
    },
    async send(method, params, sessionId) {
      sent.push({ method, params, sessionId });
    },
  };
  const guard = await startStateLockGuard({ client, sessionId: 'page-session' });
  assert.deepEqual(sent.map((entry) => entry.method), ['Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument']);
  assert.ok(sent.every((entry) => entry.sessionId === 'page-session'));
  assert.equal(sent[1].params.source, STATE_LOCK_GUARD_SOURCE);

  const violation = { page: '/sidepanel.html', stack: 'at write (<anonymous>:1:305)' };
  listener({ sessionId: 'page-session', method: 'Runtime.bindingCalled', params: { name: 'anotherBinding', payload: '{}' } });
  listener({ sessionId: 'other-session', method: 'Runtime.bindingCalled', params: { name: '__spaceTabsReportUnlockedWrite', payload: '{}' } });
  listener({ sessionId: 'page-session', method: 'Runtime.consoleAPICalled', params: {} });
  listener({ sessionId: 'page-session', method: 'Runtime.bindingCalled', params: { name: '__spaceTabsReportUnlockedWrite', payload: JSON.stringify(violation) } });
  assert.deepEqual(guard.violations, [violation]);
});

test('reports are told apart by who made the write', () => {
  const fixture = { page: '/sidepanel.html', stack: 'at write (<anonymous>:1:305)' };
  const product = { page: '/sidepanel.html', stack: 'at saveState (chrome-extension://abc/sidepanel.js:700:5)' };
  assert.deepEqual(unlockedStateWritesByProduct([fixture, product]), [product]);
  assert.equal(describeUnlockedStateWrites([fixture]), '  /sidepanel.html: at write (<anonymous>:1:305)');
});
