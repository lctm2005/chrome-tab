// assertCompleteAutoGroupPlan rejects any plan that echoes a placeholder
// group, so the topic prompt must not present "Ungrouped" as an ungrouped
// tab's current group. Merge 9701ac8 kept the rejection and dropped that half
// of the fix: in every Space holding an ungrouped tab, Tidy then answered
// "AI returned the placeholder group" instead of opening a preview.
// The mock answers a grouping request by echoing each tab's current group,
// so it reproduces what a provider sees. Extension only: the preview page has
// no AI vault and no mock endpoint, so it returns no checks there. Tidy asks
// for optional host access inside its click, which Chrome accepts from a real
// input event only, so the scenario needs the runner's CDP click helper.
export async function runTidyTopicScenario({ client, evaluate, waitFor, click, fixtureUrl, aiFixture }) {
  if (!aiFixture || !click) return [];
  const io = "const read=async()=>(await chrome.storage.local.get('spaceTabsState')).spaceTabsState;"
    + "const write=async(state)=>chrome.storage.local.set({spaceTabsState:state});"
    + "const vault=async()=>(await import(chrome.runtime.getURL('src/shared/ai-vault.js'))).createAIAuthVault();"
    // The panel's periodic refresh reads the workspace and writes its own copy
    // back under the shared state lock, so a fixture that replaces the workspace
    // outside that lock can be replaced by it.
    + "const replaceWorkspace=async(state)=>navigator.locks.request('space-tabs-shared-state',{mode:'exclusive'},()=>write(state));";
  const run = (code) => evaluate(client, "(async()=>{" + io + code + "})()");
  const check = async (code) => {
    try { return await waitFor(client, "(async()=>{" + io + code + "})()", 15000); }
    catch (error) {
      const detail = await run("return {dialogOpen:Boolean(document.querySelector('#actionDialog')?.open),title:document.querySelector('#actionDialogTitle')?.textContent||'',status:document.querySelector('#syncStatus')?.textContent||'',toast:document.querySelector('#workbenchToast')?.textContent||''};");
      throw new Error(error.message + ' Diagnostics: ' + JSON.stringify(detail));
    }
  };

  await run("if(document.querySelector('#settingsView')?.hidden)document.querySelector('#settingsButton').click();");
  await waitFor(client, "!document.querySelector('#settingsView')?.hidden && document.querySelector('#providerInput')?.options.length>1", 10000);
  await evaluate(client, "(() => {"
    + "const provider=document.querySelector('#providerInput');provider.value='openai-compatible';provider.dispatchEvent(new Event('change',{bubbles:true}));"
    + "document.querySelector('#baseUrlInput').value=" + JSON.stringify(aiFixture.baseUrl) + ";"
    + "const model=document.querySelector('#modelInput');model.value='topic-e2e-model';model.dispatchEvent(new Event('input',{bubbles:true}));"
    + "document.querySelector('#apiKeyInput').value='topic-e2e-key';"
    + "document.querySelector('#saveSettingsButton').click();"
    + "})()");
  await check("return (await (await vault()).get()).spaceTabsSecrets?.ai?.apiKey==='topic-e2e-key' && !document.querySelector('#saveSettingsButton')?.disabled;");

  // Topic grouping is an opt-in rule. The ungrouped tab is created after the
  // rules are stored so the background's created event joins that state.
  const tabId = await run(
    "const state=await read();"
    + "state.tidyRules={enabled:{'dedupe-tags':false,'dedupe-urls':false,'group-by-topic':true,'group-by-domain':false,'rename-tabs':false},texts:{}};"
    + "await replaceWorkspace(state);"
    + "const tab=await chrome.tabs.create({url:" + JSON.stringify(fixtureUrl) + ",active:false});return tab.id;"
  );
  await client.send('Page.reload', { ignoreCache: true });
  await waitFor(client, "document.documentElement.dataset.initialized==='true'", 15000);
  await check(
    "return (await read()).tabSpaces?.[" + JSON.stringify(String(tabId)) + "]==='default'"
    + " && document.querySelector('.tab-row[data-tab-id=\"" + tabId + "\"]:not(.dormant)')"
    + " && !document.querySelector('#tidyNamesButton')?.disabled;"
  );
  await click(client, '#tidyNamesButton');
  // A rejected plan is the regression; surface it instead of waiting for a preview that never opens.
  await check(
    "if(document.querySelector('#actionDialog')?.open && document.querySelector('#actionDialogTitle')?.textContent==='Tidy Preview')return true;"
    + "const toast=document.querySelector('#workbenchToast')?.textContent||'';"
    + "if(/placeholder group/.test(toast))throw new Error('Tidy rejected the grouping plan: '+toast);"
    + "return null;"
  );
  await run("document.querySelector('#actionDialogCancel').click();");
  await check("return !document.querySelector('#actionDialog')?.open && !document.querySelector('#tidyNamesButton')?.disabled;");
  return ['Tidy topic grouping previews a plan for a Space holding an ungrouped tab'];
}
