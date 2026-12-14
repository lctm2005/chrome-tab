// The panel's periodic refresh reads the workspace, refreshes, and writes its
// own copy back under the shared state lock. A write of the workspace key that
// does not hold that lock can land between that read and write, and is then
// silently replaced: the fixture is gone and a later check times out, about
// once in two hundred runs. The product takes the lock for every such write; a
// script evaluated in the panel page has to do the same.
//
// startStateLockGuard runs in the page from its first document, counts the
// lock this page holds, and reports each workspace write made without it. The
// report goes through a DevTools binding, so it outlives page reloads.
export const STATE_LOCK_GUARD_SOURCE = String.raw`(() => {
  if (!chrome?.storage?.local?.set || !navigator?.locks?.request || window.__stateLockGuard) return;
  const LOCK_NAME = 'space-tabs-shared-state';
  const guard = { held: 0 };
  window.__stateLockGuard = guard;
  const request = navigator.locks.request.bind(navigator.locks);
  navigator.locks.request = function (name, ...rest) {
    const callback = typeof rest[0] === 'function' ? rest[0] : rest[1];
    if (name !== LOCK_NAME || typeof callback !== 'function' || rest[0]?.mode === 'shared') {
      return request(name, ...rest);
    }
    const counted = async (...args) => {
      guard.held += 1;
      try {
        return await callback(...args);
      } finally {
        guard.held -= 1;
      }
    };
    return request(name, ...(typeof rest[0] === 'function' ? [counted] : [rest[0], counted]));
  };
  const set = chrome.storage.local.set.bind(chrome.storage.local);
  chrome.storage.local.set = function (values, ...rest) {
    if (values && Object.hasOwn(values, 'spaceTabsState') && guard.held === 0) {
      globalThis.__spaceTabsReportUnlockedWrite?.(JSON.stringify({
        page: location.pathname + location.search,
        stack: String(new Error().stack || '').split('\n').slice(2, 6)
          .map((line) => line.trim()).join(' < '),
      }));
    }
    return set(values, ...rest);
  };
})();`;

const BINDING_NAME = '__spaceTabsReportUnlockedWrite';

// Guards the page of one DevTools session. Returns the live list of reports.
export async function startStateLockGuard({ client, sessionId }) {
  const violations = [];
  client.onEvent((message) => {
    if (message.sessionId !== sessionId || message.method !== 'Runtime.bindingCalled') return;
    if (message.params?.name !== BINDING_NAME) return;
    violations.push(JSON.parse(message.params.payload));
  });
  await client.send('Runtime.addBinding', { name: BINDING_NAME }, sessionId);
  await client.send('Page.addScriptToEvaluateOnNewDocument', { source: STATE_LOCK_GUARD_SOURCE }, sessionId);
  return { violations };
}

export function describeUnlockedStateWrites(violations) {
  return violations.map((violation) => `  ${violation.page}: ${violation.stack}`).join('\n');
}

// Evaluated code is reported as <anonymous>; a stack with an extension URL is
// the product writing the workspace without the lock, which is a product bug.
export function unlockedStateWritesByProduct(violations) {
  return violations.filter((violation) => violation.stack.includes('chrome-extension://'));
}
