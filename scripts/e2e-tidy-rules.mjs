import assert from 'node:assert/strict';

// group-by-domain and dedupe-urls are opt-in Tidy rules, so no run with default
// settings ever reached their planning code: sidepanel.js called
// planTidyGroups/planDuplicateUrlClosures without importing either from 12f9429
// until this scenario turned both rules on.
export async function runTidyRuleScenarios({ client, evaluate, waitFor, fixtureUrl }) {
  const io = "const extension=Boolean(chrome?.runtime?.id);"
    + "const read=async()=>extension?(await chrome.storage.local.get('spaceTabsState')).spaceTabsState:JSON.parse(localStorage.getItem('spaceTabsState')||'{}').spaceTabsState;"
    + "const write=async(state)=>extension?chrome.storage.local.set({spaceTabsState:state}):localStorage.setItem('spaceTabsState',JSON.stringify({spaceTabsState:state}));"
    + "const runtimeTabs=async()=>extension?chrome.tabs.query({}):JSON.parse(sessionStorage.getItem('spaceTabsPreviewRuntime')).tabs;"
    // The panel's periodic refresh reads the workspace and writes its own copy
    // back under the shared state lock, so a fixture that replaces the workspace
    // outside that lock can be replaced by it.
    + "const replaceWorkspace=async(state)=>extension?navigator.locks.request('space-tabs-shared-state',{mode:'exclusive'},()=>write(state)):write(state);";
  const run = (code) => evaluate(client, "(async()=>{" + io + code + "})()");
  const check = async (code) => {
    try { return await waitFor(client, "(async()=>{" + io + code + "})()", 15000); }
    catch (error) {
      const detail = await run("return {confirm:document.querySelector('#actionDialogConfirm')?.textContent||'',dialogOpen:Boolean(document.querySelector('#actionDialog')?.open),status:document.querySelector('#syncStatus')?.textContent||'',toast:document.querySelector('#workbenchToast')?.textContent||'',runtime:await runtimeTabs()};");
      throw new Error(error.message + ' Diagnostics: ' + JSON.stringify(detail));
    }
  };
  const pageUrl = new URL(fixtureUrl || 'https://example.com/tidy');
  const otherUrl = new URL(pageUrl);
  otherUrl.hostname = 'localhost';
  const urls = {
    first: `${pageUrl.href}?tidy=first`,
    second: `${pageUrl.href}?tidy=second`,
    duplicate: `${pageUrl.href}?tidy=first`,
    other: `${otherUrl.href}?tidy=other`,
  };
  const fixture = await run(
    "const {createDefaultState}=await import('./src/shared/state.js'); const state=createDefaultState();"
    + "state.browserSessionId=(await read())?.browserSessionId||'';"
    + "const urls=" + JSON.stringify(urls) + ";let ids;"
    + "if(extension){ids={};for(const key of Object.keys(urls)) ids[key]=(await chrome.tabs.create({url:urls[key],active:false})).id;"
    + "await chrome.storage.session.remove('spaceTabsWindowState');}"
    + "else{ids={first:301,second:302,duplicate:303,other:304};"
    + "sessionStorage.setItem('spaceTabsPreviewRuntime',JSON.stringify({tabs:Object.entries(ids).map(([key,id],index)=>({id,title:'Tidy '+key,url:urls[key],groupId:-1,windowId:1,index,active:false})),groups:[]}));"
    + "sessionStorage.removeItem('spaceTabsWindowState');}"
    + "state.tabSpaces=Object.fromEntries(Object.values(ids).map(id=>[id,'default']));"
    + "state.tidyRules={enabled:{'dedupe-tags':true,'dedupe-urls':true,'group-by-topic':false,'group-by-domain':true,'rename-tabs':false},texts:{}};"
    + "await replaceWorkspace(state);return ids;"
  );
  await client.send('Page.reload', { ignoreCache: true });
  await waitFor(client, "document.documentElement.dataset.initialized==='true'", 15000);
  await check("return Object.values(" + JSON.stringify(fixture) + ").every(id=>document.querySelector('.tab-row[data-tab-id=\"'+id+'\"]')) && !document.querySelector('#tidyNamesButton').disabled;");
  await run("document.querySelector('#tidyNamesButton').click();");
  // Tidy must reach the preview instead of failing while planning the two rules.
  const preview = await check("return document.querySelector('#actionDialogConfirm')?.textContent==='Apply tidy' ? {body:document.querySelector('#actionDialog').textContent} : null;");
  assert.match(preview.body, /Close duplicate tabs/u);
  await run("document.querySelector('#actionDialogConfirm').click();");
  // Tabs earlier scenarios left in the window join the active Space, so the
  // domain group may hold more than the seeded pair; it must hold one site only.
  const applied = await check(
    "const tabs=await runtimeTabs();const find=id=>tabs.find(tab=>tab.id===id);const first=find(" + fixture.first + ");"
    + "return !find(" + fixture.duplicate + ") && first?.groupId>=0 && first.groupId===find(" + fixture.second + ")?.groupId"
    + " && !document.querySelector('#actionDialog')?.open && !document.querySelector('#tidyNamesButton')?.disabled"
    + " ? {groupId:first.groupId,hosts:tabs.filter(tab=>tab.groupId===first.groupId).map(tab=>new URL(tab.url).hostname),other:find(" + fixture.other + ")?.groupId} : null;"
  );
  assert.ok(applied.hosts.length >= 2);
  assert.ok(applied.hosts.every((host) => host === pageUrl.hostname), JSON.stringify(applied));
  assert.notEqual(applied.other, applied.groupId);
  return ['Tidy group-by-domain rule groups same-site tabs', 'Tidy dedupe-urls rule closes the duplicate copy'];
}
