import assert from 'node:assert/strict';

// A drop is finished when the panel shows the row where Chrome put it. The
// panel used to leave the dropped row at the end of its Tag until its next
// periodic refresh, up to 2.5 seconds later, and the smoke waited for that
// refresh without saying so. Both drags are checked, one inside a Tag and one
// from outside the Chrome group, sample by sample, so a row that is wrong and
// then corrected fails too. Each drop follows a periodic refresh as closely as
// the panel allows, so none can arrive among the samples that count. Extension
// only: the preview page has no lifecycle journal.
export async function runDragOrderScenario({ client, evaluate, waitFor, drag, fixtureUrl }) {
  if (!(await evaluate(client, 'Boolean(chrome?.runtime?.id)'))) return [];
  const fixture = await evaluate(client, `(async () => {
    const current = await chrome.tabs.getCurrent();
    const windowId = current ? current.windowId
      : (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id;
    const created = [];
    for (const key of ['a', 'b', 'c', 'x']) {
      created.push((await chrome.runtime.sendMessage({
        type: 'tabs:create',
        url: ${JSON.stringify(fixtureUrl)} + '?fixture=drag-order-' + key,
        active: false,
        windowId,
      })).tab);
    }
    const startedAt = Date.now();
    while (Date.now() - startedAt < 10000) {
      const loaded = await Promise.all(created.map((tab) => chrome.tabs.get(tab.id).catch(() => null)));
      if (loaded.every((tab) => tab?.status === 'complete')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const grouped = await chrome.runtime.sendMessage({
      type: 'tabs:group',
      tabIds: created.slice(0, 3).map((tab) => tab.id),
      title: 'Drag Order E2E',
      color: 'orange',
      collapsed: false,
    });
    window.__dragOrderChanges = [];
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.spaceTabsState) window.__dragOrderChanges.push(Date.now());
    });
    return { ids: created.map((tab) => tab.id), groupId: grouped.groupId };
  })()`);
  const [a, b, c, x] = fixture.ids;
  const card = `.group-card[data-group-key="group:${fixture.groupId}"]`;
  const row = (tabId) => `.tab-row[data-tab-id="${tabId}"]`;
  await evaluate(client, "document.querySelector('.space[data-space-id=\"default\"]')?.click()");
  await waitFor(client, "document.querySelector('#activeSpaceName')?.textContent === 'Default'");
  const journalSettled = `(async () => !(Object.keys(await chrome.storage.session.get(null)).some((key) =>
    key.startsWith('spaceTabsLifecycleEvent:') || key.startsWith('spaceTabsLifecycleSuppression:'))))()`;
  const panelOrder = `JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${card} .tab-row:not(.dormant)`)})]
    .map((item) => Number(item.dataset.tabId)))`;
  const shows = (expected) => waitFor(client, `(async () => await ${journalSettled} &&
    ${panelOrder} === ${JSON.stringify(JSON.stringify(expected))})()`, 20000);

  await waitFor(client, `${JSON.stringify(fixture.ids)}.every((tabId) => document.querySelector(${JSON.stringify('.tab-row[data-tab-id="')} + tabId + '"]'))`, 20000);
  await shows([a, b, c]);

  const checks = [];
  for (const step of [
    {
      check: 'a row dropped inside its Tag is shown in place as soon as the drop is handled',
      source: a,
      target: c,
      expected: [b, a, c],
    },
    {
      check: 'a row dropped into a Tag from outside the Chrome group is shown in place as soon as the drop is handled',
      source: x,
      target: a,
      expected: [b, x, a, c],
    },
  ]) {
    const since = await evaluate(client, 'Date.now()');
    await waitFor(client, `window.__dragOrderChanges.some((time) => time >= ${since})`, 6000);
    await evaluate(client, `(() => {
      window.__dragOrderSamples = [];
      const startedAt = performance.now();
      window.__dragOrderSampler = setInterval(() => {
        window.__dragOrderSamples.push({
          t: Math.round(performance.now() - startedAt),
          order: [...document.querySelectorAll(${JSON.stringify(`${card} .tab-row:not(.dormant)`)})]
            .map((item) => Number(item.dataset.tabId)),
        });
        if (performance.now() - startedAt >= 1500) clearInterval(window.__dragOrderSampler);
      }, 20);
      return true;
    })()`);
    await drag(client, row(step.source), row(step.target));
    await waitFor(client, 'window.__dragOrderSamples.at(-1)?.t >= 1500', 8000);
    const samples = await evaluate(client, 'window.__dragOrderSamples');
    const counted = samples.filter((sample) => sample.t >= 800);
    const wrong = counted.find((sample) => JSON.stringify(sample.order) !== JSON.stringify(step.expected));
    assert.ok(counted.length > 0, `No sample was taken after the drop: ${JSON.stringify(samples)}`);
    assert.ok(
      !wrong,
      `Eight hundred milliseconds after the drop the panel showed ${JSON.stringify(wrong?.order)}; expected ${JSON.stringify(step.expected)}`,
    );
    checks.push(step.check);
    await shows(step.expected);
  }

  await evaluate(client, `chrome.tabs.remove(${JSON.stringify(fixture.ids)}).catch(() => null)`);
  await waitFor(client, `(async () => await ${journalSettled} && !document.querySelector(${JSON.stringify(row(a))}))()`, 20000);
  return checks;
}
