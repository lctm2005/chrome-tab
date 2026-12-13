import assert from 'node:assert/strict';

// The side panel acts on its own window. A Space whose tabs are open in another
// window opens here like any other: this window switches to it and lists those
// tabs as rows open elsewhere. 0.5.21 sent the panel to the other window
// instead. The background leaves the extension's own pages out of every tab
// list, so a window holding nothing but a Workbench holds no tab at all, and
// the main window always keeps a Default tab: a second Workbench could then
// never open Default. Both shapes are covered, a window without a tab of its
// own and one holding a tab. Extension only: the preview page cannot open
// another window.
export async function runHostedSpaceSwitchScenario({ client, evaluate, waitFor, fixtureUrl }) {
  if (!(await evaluate(client, 'Boolean(chrome?.runtime?.id)'))) return [];
  const spaceId = 'hosted-switch-space';
  const spaceName = 'Hosted Switch E2E';
  const panelUrl = await evaluate(client, 'chrome.runtime.getURL("sidepanel.html")');
  const hosted = await evaluate(client, `(async () => {
    const current = await chrome.tabs.getCurrent();
    const mainWindowId = current ? current.windowId
      : (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    const host = await chrome.windows.create({ url: 'about:blank', focused: false });
    const tab = await chrome.tabs.create({
      url: ${JSON.stringify(`${fixtureUrl}?hosted-switch=1`)},
      windowId: host.id,
      active: true,
    });
    // Seat the tab in a Space of its own with a binding, so the created event
    // and the panel's adoption leave its ownership alone.
    await navigator.locks.request('space-tabs-shared-state', { mode: 'exclusive' }, async () => {
      const state = (await chrome.storage.local.get('spaceTabsState')).spaceTabsState;
      state.spaces.push({
        id: ${JSON.stringify(spaceId)},
        name: ${JSON.stringify(spaceName)},
        icon: 'H',
        color: 'green',
      });
      state.tabSpaces[tab.id] = ${JSON.stringify(spaceId)};
      state.tabLifecycle[tab.id] = {
        tabId: tab.id,
        snapshotTabId: 'tab:hosted-switch',
        snapshotGroupId: 'group:hosted-switch',
        spaceId: ${JSON.stringify(spaceId)},
        url: tab.url,
        title: tab.title,
        panelTitle: '',
        windowId: host.id,
        groupId: -1,
        index: tab.index,
        pinned: false,
        trackingMode: 'live',
        sessionId: state.browserSessionId,
      };
      await chrome.storage.local.set({ spaceTabsState: state });
    });
    return {
      mainWindowId,
      before: (await chrome.tabs.query({ windowId: mainWindowId })).map((item) => item.id).sort(),
      hostId: host.id,
      tabId: tab.id,
    };
  })()`);

  const checks = [];
  for (const shape of [
    { check: 'a window holding no tab of its own switches to a Space hosted by another window', ownTab: false },
    { check: 'a window holding a tab of its own switches to a Space hosted by another window', ownTab: true },
  ]) {
    const targetsBefore = new Set(
      (await client.send('Target.getTargets', {}, '')).targetInfos.map((target) => target.targetId),
    );
    const windowId = await evaluate(client, `(async () => {
      const panel = await chrome.windows.create({
        url: ${JSON.stringify(panelUrl)},
        focused: false,
        type: 'normal',
      });
      ${shape.ownTab ? "await chrome.tabs.create({ url: 'about:blank', windowId: panel.id, active: false });" : ''}
      return panel.id;
    })()`);
    let targetId = '';
    for (const deadline = Date.now() + 10000; !targetId && Date.now() < deadline;) {
      targetId = (await client.send('Target.getTargets', {}, '')).targetInfos
        .find((target) => target.type === 'page' &&
          target.url === panelUrl &&
          !targetsBefore.has(target.targetId))?.targetId || '';
      if (!targetId) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(targetId, 'The switching window never opened its panel');
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true }, '');
    await client.send('Runtime.enable', {}, sessionId);
    const runIn = async (code) => {
      const result = await client.send('Runtime.evaluate', {
        expression: code,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text || 'Runtime.evaluate failed');
      }
      return result.result.value;
    };
    const checkIn = async (code, timeoutMs = 15000) => {
      for (const started = Date.now(); Date.now() - started < timeoutMs;) {
        const value = await runIn(code);
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    };
    assert.ok(await checkIn(`document.documentElement.dataset.initialized === 'true' &&
      [...document.querySelectorAll('.space')].some((item) => item.title === ${JSON.stringify(spaceName)})`),
    'The switching window never listed the Space hosted elsewhere');
    if (shape.ownTab) {
      assert.ok(await checkIn(`(async () => (await chrome.tabs.query({ windowId: ${JSON.stringify(windowId)} }))
        .filter((tab) => !tab.url.startsWith(chrome.runtime.getURL(''))).length === 1)()`),
      'The switching window never held a tab of its own');
    }
    // The status line is cleared by the next refresh, so record it as it appears.
    await runIn("window.__switchStatuses=[];new MutationObserver(()=>{const text=document.querySelector('#syncStatus')?.textContent||'';if(text)window.__switchStatuses.push(text);}).observe(document.querySelector('#syncStatus'),{childList:true,characterData:true,subtree:true});true");
    await runIn(`[...document.querySelectorAll('.space')]
      .find((item) => item.title === ${JSON.stringify(spaceName)})?.click(); true`);
    const switched = await checkIn(`(async () => {
      const stored = await chrome.storage.session.get('spaceTabsWindowState');
      return document.querySelector('#activeSpaceName')?.textContent === ${JSON.stringify(spaceName)} &&
        stored.spaceTabsWindowState?.activeSpaceIds?.[${JSON.stringify(String(windowId))}] ===
          ${JSON.stringify(spaceId)};
    })()`);
    if (!switched) {
      throw new Error('The window did not switch to the Space hosted elsewhere: ' + JSON.stringify({
        shape: shape.check,
        space: await runIn("document.querySelector('#activeSpaceName')?.textContent || ''"),
        statuses: await runIn('window.__switchStatuses'),
      }));
    }
    const statuses = await runIn('window.__switchStatuses');
    assert.equal(statuses.some((text) => text.includes('Switched to that window')), false,
      JSON.stringify(statuses));
    // The Space's tab stays where it is and is listed here as open elsewhere.
    const rowSelector = `.tab-row[data-foreign-window-tab-id="${hosted.tabId}"]` +
      `[data-foreign-window-id="${hosted.hostId}"]`;
    const row = await checkIn(`(() => {
      const row = document.querySelector(${JSON.stringify(rowSelector)});
      return row && row.querySelector('button[title="Show in other window"]')
        ? { title: row.querySelector('.tab-main-button')?.title || '' }
        : null;
    })()`);
    assert.ok(row, 'The switched window never listed the hosted tab as open elsewhere');
    assert.ok(row.title.includes('Open in another window'), row.title);
    const after = await evaluate(client, `(async () => {
      const [main, hostedTab] = await Promise.all([
        chrome.tabs.query({ windowId: ${JSON.stringify(hosted.mainWindowId)} }),
        chrome.tabs.get(${JSON.stringify(hosted.tabId)}).catch(() => null),
      ]);
      return {
        mainIds: main.map((item) => item.id).sort(),
        hostedWindowId: hostedTab?.windowId,
      };
    })()`);
    assert.deepEqual(after.mainIds, hosted.before);
    assert.equal(after.hostedWindowId, hosted.hostId);
    await evaluate(client, `chrome.windows.remove(${JSON.stringify(windowId)}).catch(() => null)`);
    checks.push(shape.check);
  }

  await evaluate(client, `(async () => {
    await chrome.windows.remove(${JSON.stringify(hosted.hostId)}).catch(() => null);
    const current = await chrome.tabs.getCurrent();
    if (current) await chrome.windows.update(current.windowId, { focused: true });
    return true;
  })()`);
  await waitFor(client, `(async () =>
    !(await chrome.storage.local.get('spaceTabsState')).spaceTabsState?.tabLifecycle?.[
      ${JSON.stringify(String(hosted.tabId))}])()`, 10000).catch(() => null);
  await evaluate(client, `(async () => {
    await navigator.locks.request('space-tabs-shared-state', { mode: 'exclusive' }, async () => {
      const state = (await chrome.storage.local.get('spaceTabsState')).spaceTabsState;
      state.spaces = (state.spaces || []).filter((space) => space.id !== ${JSON.stringify(spaceId)});
      delete state.tabSpaces[${JSON.stringify(hosted.tabId)}];
      delete state.tabLifecycle[${JSON.stringify(hosted.tabId)}];
      delete (state.spaceSnapshots || {})[${JSON.stringify(spaceId)}];
      await chrome.storage.local.set({ spaceTabsState: state });
    });
    return true;
  })()`);
  await client.send('Page.bringToFront');
  await waitFor(client, "!document.querySelector('.space[data-space-id=" + JSON.stringify(spaceId) + "]')", 10000);
  return checks;
}
