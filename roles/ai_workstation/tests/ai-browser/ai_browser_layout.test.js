// Tests for the phone layout of the AI browser (ai-browser-layout.js), with a fake Chrome.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { ViewerLayout, parseLayout } = require('../../files/ai-browser/ai-browser-layout.js');

const PHONE = { layout: 'mobile', width: 412 };
const DESKTOP = { layout: 'desktop', width: 1280 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keeps per tab what is emulated, and whether its document was loaded as on a phone.
function setup({ inControl = false, tabs = {} } = {}) {
  const pages = {};
  const world = { inControl, window: { left: 0, top: 0, width: 540, height: 863 }, active: 'a', opened: 0, pages };
  const page = (id) => (pages[id] ||= { emulated: null, touch: false, ua: '', phoneDocument: false, web: true, edited: false, shared: false, reloads: 0, history: 2, beforeunload: false, ready: 'complete', ...tabs[id] });
  const clear = (p) => Object.assign(p, { emulated: null, touch: false, ua: '' });
  const chrome = {
    isOpen: false, majorVersion: '159', onNewPage: null,
    async open() { await world.slowly?.(); if (!this.isOpen) { this.isOpen = true; world.opened++; } },
    close() { this.isOpen = false; Object.values(pages).forEach(clear); }, // as Chrome does when a connection ends
    async activePage() { return world.active && { id: world.active, session: world.active, window: { ...world.window }, shared: page(world.active).shared }; },
    async waitFor(session, event) {
      const { reloads } = page(session);
      await sleep(world.loadMs ?? 1);
      return event === 'Page.domContentEventFired' && page(session).reloads > reloads ? {} : null;
    },
    async send(session, method, params) {
      const p = page(session);
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: Array.from({ length: p.history }, (_, i) => ({ id: i })) };
      if (method === 'DOMDebugger.getEventListeners') return { listeners: p.beforeunload ? [{ type: 'beforeunload' }] : [] };
      if (method === 'Runtime.evaluate' && params.expression === 'window.onbeforeunload != null') return { result: { value: !!p.beforeunload } };
      if (method === 'Runtime.evaluate' && params.expression === 'window') return { result: { objectId: 'window-id' } };
      if (method === 'Emulation.setDeviceMetricsOverride') p.emulated = params;
      if (method === 'Emulation.clearDeviceMetricsOverride') p.emulated = null;
      if (method === 'Emulation.setTouchEmulationEnabled') p.touch = params.enabled;
      if (method === 'Emulation.setUserAgentOverride') { p.ua = params.userAgent; p.metadata = params.userAgentMetadata; }
      if (method === 'Runtime.evaluate' && params.expression.includes('ontouchstart')) return { result: { value: { web: p.web, phone: p.phoneDocument, inUse: p.edited, ready: p.ready } } };
      if (method === 'Runtime.evaluate' && params.expression.includes('location.replace')) {
        const document = { querySelectorAll: () => [], activeElement: null, queryCommandEnabled: () => p.edited };
        const location = { href: 'https://site.example/page', replace() { p.reloads++; if (!p.staysOpen) p.phoneDocument = p.touch; } };
        vm.runInNewContext(params.expression, { document, location, Date, setTimeout: (f) => f() });
        return { result: { value: 0 } };
      }
      return { result: { value: 'https://site.example/page' } };
    },
  };
  const layout = new ViewerLayout({ chrome, inControl: () => world.inControl, log: () => {}, graceMs: 40, newTabMs: 30 });
  return { layout, world, page, chrome };
}

test('reads what a viewer asks for, and nothing else', () => {
  assert.deepEqual(parseLayout({ layout: 'mobile', width: '412' }), PHONE);
  assert.deepEqual(parseLayout({ layout: 'desktop' }), { layout: 'desktop', width: 0 });
  for (const bad of [{}, { layout: 'x', width: 412 }, { layout: 'mobile' }, { layout: 'mobile', width: 'x' }, { layout: 'mobile', width: 20 }, { layout: 'mobile', width: 99999 }, null]) {
    assert.equal(parseLayout(bad), null, JSON.stringify(bad));
  }
});

test('a phone turns the tab that is showing into a phone', async () => {
  const { layout, page } = setup();
  layout.join(PHONE);
  await layout.settled();
  const a = page('a');
  assert.equal(a.emulated.mobile, true);
  assert.equal(a.emulated.width, 412);
  assert.equal(a.emulated.height, 0, 'Chrome keeps filling the window, whatever its toolbar needs');
  assert.equal(a.emulated.scale, 540 / 412);
  assert.equal(a.emulated.deviceScaleFactor, 540 / 412, 'one page pixel is one screen pixel, so text is sharp');
  assert.equal(a.touch, true);
  assert.match(a.ua, /Android.*Chrome\/159\.0\.0\.0 Mobile/);
  assert.equal(a.metadata.mobile, true);
  assert.equal(layout.state.layout, 'mobile');
  assert.equal(layout.state.scale, 540 / 412);
});

test('follows the tab that is showing and restores the one before', async () => {
  const { layout, page, world } = setup();
  layout.join(PHONE);
  await layout.settled();
  world.active = 'b';
  await layout.tick();
  assert.deepEqual([page('a').emulated, page('a').touch, page('a').ua], [null, false, '']);
  assert.equal(page('b').emulated.width, 412);
});

test('follows the window when the screen changes size, and does nothing when nothing changed', async () => {
  const { layout, page, world } = setup();
  layout.join(PHONE);
  await layout.settled();
  const first = page('a').emulated;
  await layout.tick();
  assert.equal(page('a').emulated, first);
  world.window.width = 1080;
  await layout.tick();
  assert.equal(page('a').emulated.scale, 1080 / 412);
});

test('a new tab is a phone before it loads anything', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  await chrome.onNewPage('new');
  assert.equal(page('new').emulated.width, 412);
  assert.equal(page('new').touch, true);
  layout.join(DESKTOP);
  await layout.settled();
  await chrome.onNewPage('later');
  assert.equal(page('later').emulated, null);
});

test('a desktop viewer ends it at once', async () => {
  const { layout, page } = setup();
  layout.join(PHONE);
  await layout.settled();
  layout.join(DESKTOP);
  await layout.settled();
  assert.equal(page('a').emulated, null);
  assert.equal(page('a').touch, false);
  assert.equal(layout.state.layout, 'desktop');
});

test('ends when the phone leaves, but not for a short reconnect', async () => {
  const { layout, page, chrome } = setup();
  let leave = layout.join(PHONE);
  await layout.settled();
  leave(); leave();
  await sleep(10);
  leave = layout.join(PHONE);
  await sleep(70); await layout.settled();
  assert.equal(page('a').emulated.width, 412);
  leave();
  await sleep(70); await layout.settled();
  assert.equal(page('a').emulated, null);
  assert.equal(chrome.isOpen, false);
  assert.equal(layout.state.layout, 'desktop');
});

test('when the desktop viewer leaves, a phone that is still there gets its layout back', async () => {
  const { layout, page } = setup();
  layout.join(PHONE);
  const leave = layout.join(DESKTOP);
  await layout.settled();
  leave();
  await sleep(70); await layout.settled();
  assert.equal(page('a').emulated.width, 412);
});

test('the toggle switches both ways and loads the page again for the new layout', async () => {
  const { layout, page } = setup({ inControl: true });
  layout.join(PHONE);
  await layout.settled();
  assert.equal(page('a').reloads, 1);
  await layout.set({ layout: 'desktop', width: 0 });
  assert.equal(page('a').emulated, null);
  assert.equal(page('a').reloads, 2);
  assert.equal(page('a').phoneDocument, false);
  assert.equal(layout.state.layout, 'desktop');
  await layout.set(PHONE);
  assert.equal(page('a').emulated.width, 412);
  assert.equal(page('a').phoneDocument, true);
});

test('the toggle needs a viewer', async () => {
  const { layout } = setup();
  await assert.rejects(layout.set(PHONE), /no viewer/);
});

test('connecting always loads the page again for the new layout', async () => {
  for (const [tab, reloads] of [[{}, 1], [{ shared: true }, 1], [{ edited: true }, 1], [{ web: false }, 0], [{ phoneDocument: true }, 0]]) {
    const { layout, page } = setup({ tabs: { a: tab } });
    layout.join(PHONE);
    await layout.settled();
    assert.equal(page('a').reloads, reloads, JSON.stringify(tab));
    assert.equal(layout.state.stale, false, JSON.stringify(tab));
  }
});

test('switching tabs loads the new tab again for the layout', async () => {
  for (const inControl of [false, true]) {
    const { layout, page, world } = setup({ inControl });
    layout.join(PHONE);
    await layout.settled(); await layout.loading;
    world.active = 'b';
    await layout.tick(); await layout.loading;
    assert.equal(page('b').reloads, 0, `inControl=${inControl}: confirmed on the next tick first`);
    await layout.tick(); await layout.loading;
    assert.equal(page('b').reloads, 1, `inControl=${inControl}`);
  }
});

test('a tab that is still on its first load is never loaded again', async () => {
  // Its request already went out for the new layout, and loading it again could spend a link
  // that works only once. It still gets the emulation.
  const { layout, page, world } = setup({ tabs: { b: { history: 1 } } });
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  world.active = 'b';
  await layout.tick(); await layout.tick(); await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 0);
  assert.equal(page('b').emulated.width, 412);
});

test('a settled tab with one history entry is loaded again on switch', async () => {
  // One entry is also a tab that opened long ago and never navigated on. Only a tab first seen
  // moments ago may still be on its first load.
  const { layout, page, world } = setup({ tabs: { b: { history: 1 } } });
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  world.active = 'b';
  await layout.tick();
  layout.firstSeen.set('b', Date.now() - 20000);
  await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 1);
});

test('connecting loads a fresh tab again too', async () => {
  const { layout, page } = setup({ tabs: { a: { history: 1, edited: true } } });
  layout.join(PHONE);
  await layout.settled();
  assert.equal(page('a').reloads, 1);
});

test('a tab that settles into the layout after a switch is not loaded again', async () => {
  // A tab that has just opened probes stale while its new document is still being set up, then
  // probes phone once it has settled. Loading it on the first probe would load it twice.
  const { layout, page, world } = setup({ tabs: { b: { phoneDocument: false } } });
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  world.active = 'b';
  await layout.tick();
  assert.equal(page('b').reloads, 0);
  page('b').phoneDocument = true; // its document has settled as a phone meanwhile
  await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 0);
  assert.equal(layout.state.stale, false);
});

test('connecting loads a page again that has beforeunload handlers', async () => {
  // Notion and many other apps keep such handlers on every page and only sometimes object to
  // leaving. The fake Chrome reports them to anyone who asks, so a check for them fails here.
  const { layout, page } = setup({ tabs: { a: { beforeunload: true } } });
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  assert.equal(page('a').reloads, 1);
  assert.equal(page('a').phoneDocument, true);
  assert.equal(layout.state.stale, false);
  assert.equal(layout.refused, null);
});

test('a slow first load is not repaired while it is still loading', async () => {
  const { layout, page, world } = setup({ tabs: { b: { history: 1, ready: 'loading' } } });
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  world.active = 'b';
  await layout.tick();
  layout.firstSeen.set('b', Date.now() - 20000); // old enough, but the load has not finished
  await layout.tick(); await layout.tick();
  assert.equal(page('b').reloads, 0);
  page('b').ready = 'complete'; // the load finishes: the settled tab loads like any stale one
  await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 1);
});

test('a page that refuses to leave is not loaded again until a new trigger', async () => {
  const { layout, page, world, chrome } = setup({ tabs: { a: { staysOpen: true } } });
  world.loadMs = 50;
  const waitFor = chrome.waitFor;
  chrome.waitFor = async (session, event) => {
    if (event === 'Page.javascriptDialogOpening') { await sleep(2); return { type: 'beforeunload' }; }
    return waitFor(session, event);
  };
  const answers = [], { send } = chrome;
  chrome.send = async (session, method, params) => {
    if (method === 'Page.handleJavaScriptDialog') answers.push(params);
    return send(session, method, params);
  };
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  assert.equal(page('a').reloads, 1);
  assert.deepEqual(answers, [{ accept: false }], 'the page stays, with its unsaved work');
  assert.equal(layout.refused, 'a');
  assert.equal(layout.state.stale, true);
  await layout.tick(); await layout.tick();
  assert.equal(page('a').reloads, 1, 'no tight loop on a refused page');
  await layout.set(PHONE);
  assert.equal(page('a').reloads, 2, 'the toggle retries');
});

test('leaving never loads a page again: it may be waiting for a sign-in code', async () => {
  const { layout, page } = setup();
  const leave = layout.join(PHONE);
  await layout.settled();
  leave();
  await sleep(70); await layout.settled();
  assert.equal(page('a').reloads, 1);
});

test('survives a Chrome that is away and tries again', async () => {
  const { layout, page, chrome } = setup();
  const open = chrome.open;
  chrome.open = async () => { throw new Error('no Chrome'); };
  layout.join(PHONE);
  await layout.settled();
  assert.equal(page('a').emulated, null);
  chrome.open = open;
  await layout.tick();
  assert.equal(page('a').emulated.width, 412);
});

test('a connection that was lost is set up again', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  chrome.close();
  await layout.tick();
  assert.equal(page('a').emulated.width, 412);
});

test('a desktop viewer who comes after the phone has left gets a desktop page again', async () => {
  for (const [tab, reloads] of [[{}, 1], [{ shared: true }, 1], [{ edited: true }, 1]]) {
    const { layout, page } = setup({ tabs: { a: { phoneDocument: true, ...tab } } });
    const leave = layout.join(PHONE);
    await layout.settled();
    leave();
    await sleep(70); await layout.settled();
    assert.equal(page('a').reloads, 0);
    layout.join(DESKTOP);
    await layout.settled();
    assert.equal(page('a').reloads, reloads, JSON.stringify(tab));
  }
});

test('a page that loads slowly holds up neither the toggle nor hand back', async () => {
  const { layout, page, chrome } = setup();
  chrome.waitFor = () => new Promise(() => {});
  layout.join(PHONE);
  await layout.settled();
  await layout.set({ layout: 'desktop', width: 0 });
  assert.equal(page('a').reloads, 2);
});

test('a new tab is sent everything at once, because it answers only after it goes on', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  const { send } = chrome;
  chrome.send = (...args) => { send(...args); return new Promise(() => {}); };
  chrome.onNewPage('new');
  await sleep(5);
  assert.deepEqual([page('new').emulated?.width, page('new').touch, /Android/.test(page('new').ua)], [412, true, true]);
});

test('the tab of an agent is loaded again like any other tab', async () => {
  const { layout, page, world } = setup({ inControl: true, tabs: { b: { shared: true } } });
  const leave = layout.join(PHONE);
  await layout.settled(); await layout.loading;
  world.active = 'b';
  await layout.tick(); await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 1);
  assert.equal(page('b').emulated.width, 412);
  assert.equal(layout.state.stale, false);
  leave();
  await sleep(70); await layout.settled(); await layout.loading;
  world.active = 'c'; page('c').shared = true;
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  assert.equal(page('c').reloads, 1);
});

test('an agent that came after the phone still gets the layout', async () => {
  const { layout, page, world, chrome } = setup({ inControl: true });
  const { activePage } = chrome;
  // Chrome tells who is connected only when a connection is opened.
  let known = {};
  const { open } = chrome;
  chrome.open = async function () { const was = this.isOpen; await open.call(this); if (!was) known = Object.fromEntries(Object.entries(world.pages).map(([id, p]) => [id, p.shared])); };
  chrome.activePage = async () => { const p = await activePage(); return { ...p, shared: !!known[p.id] }; };
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  page('b').shared = true;
  world.active = 'b';
  await layout.tick(); await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 1);
  assert.equal(page('b').emulated.width, 412);
});

test('a new tab that stays in the background does not stay a phone', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  await chrome.onNewPage('behind');
  await layout.tick();
  assert.equal(page('behind').emulated.width, 412, 'it may be about to show');
  await sleep(40);
  await layout.tick();
  assert.deepEqual([page('behind').emulated, page('behind').touch, page('behind').ua], [null, false, '']);
  await chrome.onNewPage('another');
  await layout.set({ layout: 'desktop', width: 0 });
  assert.deepEqual([page('another').emulated, page('another').touch, page('another').ua], [null, false, '']);
});

test('a viewer that connects in the middle of something is not overlooked', async () => {
  const { layout, page, world } = setup();
  layout.join(PHONE);
  await layout.settled();
  let go;
  world.slowly = () => new Promise((r) => { go = r; world.slowly = null; });
  const ticking = layout.tick();
  await sleep(5);
  layout.join(DESKTOP);
  go();
  await ticking; await layout.settled();
  assert.equal(page('a').emulated, null);
  assert.equal(page('a').reloads, 2, 'loaded for the phone, then for the desktop');
});

test('every disconnect gets the whole grace period', async () => {
  const { layout, page } = setup();
  layout.join(PHONE)();
  await sleep(25);
  layout.join(PHONE)();
  await sleep(25); await layout.settled();
  assert.equal(page('a').emulated.width, 412);
  await sleep(40); await layout.settled();
  assert.equal(page('a').emulated, null);
});

test('the toggle has told the page to load before it is done, and gives up on one that hangs', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  layout.deadlineMs = 40;
  const { send } = chrome;
  let slow = 5;
  chrome.send = async (...args) => { if (args[1].startsWith('Page.') || args[1].startsWith('Runtime.')) await sleep(slow); return send(...args); };
  await layout.set({ layout: 'desktop', width: 0 });
  assert.equal(page('a').reloads, 2);
  slow = 30;
  await assert.rejects(layout.set(PHONE), /does not answer/);
  await sleep(200);
  assert.equal(page('a').reloads, 2, 'nothing happens after the deadline, when control may have been handed back');
});

test('a page that was not loaded again after all keeps no script for that', async () => {
  const { layout, chrome } = setup();
  layout.join(PHONE);
  await layout.settled();
  layout.deadlineMs = 60;
  const { send } = chrome;
  const scripts = new Set();
  chrome.send = async (...args) => {
    const [, method, params] = args;
    if (method === 'Page.addScriptToEvaluateOnNewDocument') { await sleep(80); scripts.add('1'); return { identifier: '1' }; }
    if (method === 'Page.removeScriptToEvaluateOnNewDocument') scripts.delete(params.identifier);
    if (method === 'Runtime.evaluate' && params.expression === 'location.href') return { result: { value: 'https://site.example/page#part' } };
    return send(...args);
  };
  await assert.rejects(layout.set({ layout: 'desktop', width: 0 }), /does not answer/);
  await sleep(60);
  assert.equal(scripts.size, 0);
});

test('an automatic reload does not wait for typing to finish', async () => {
  const { layout, page, chrome } = setup();
  const { send } = chrome;
  chrome.send = async (...args) => { if (args[1] === 'Page.enable') page('a').edited = true; return send(...args); };
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  assert.equal(page('a').reloads, 1, 'connecting loads it anyway');
  assert.equal(layout.state.stale, false);
  await layout.set(PHONE);
  assert.equal(page('a').reloads, 1, 'already for this layout, so the toggle loads nothing again');
});

test('a page that declined to leave still counts as loaded for the other layout', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  chrome.waitFor = async () => { await sleep(5); return null; }; // it never loads
  page('a').staysOpen = true;
  await layout.set({ layout: 'desktop', width: 0 });
  assert.equal(layout.state.stale, false, 'not known yet');
  await layout.loading;
  assert.equal(layout.state.stale, true);
});

test('the toggle waits for a page that is still loading', async () => {
  const { layout, page, world } = setup();
  world.loadMs = 30;
  layout.join(PHONE);
  await layout.settled();
  const first = layout.loading;
  assert.ok(first);
  let isLoaded = false;
  first.then(() => { isLoaded = true; });
  const { _load } = layout;
  layout._load = (...args) => { assert.ok(isLoaded, 'one after the other'); return _load.apply(layout, args); };
  await layout.set({ layout: 'desktop', width: 0 });
  assert.equal(page('a').reloads, 2);
});

test('a toggle that fails changes nothing, as the viewer shows', async () => {
  const { layout, page, chrome } = setup();
  layout.join(PHONE);
  await layout.settled(); await layout.loading;
  layout.deadlineMs = 30;
  const { send } = chrome;
  let hangs = true;
  chrome.send = async (...args) => { if (hangs && args[1] === 'Runtime.evaluate') await sleep(60); return send(...args); };
  await assert.rejects(layout.set({ layout: 'desktop', width: 0 }), /does not answer/);
  hangs = false;
  assert.equal(layout.state.layout, 'mobile');
  await sleep(80); await layout.settled();
  assert.equal(page('a').emulated?.width, 412);
});

test('a switch to another tab is not forgotten because a page is still loading', async () => {
  const { layout, page, world } = setup({ inControl: true });
  world.loadMs = 20;
  layout.join(PHONE);
  await layout.settled();
  world.active = 'b';
  await layout.tick();
  assert.equal(page('b').emulated.width, 412);
  await layout.loading;
  await layout.tick();
  assert.equal(page('b').reloads, 0, 'confirmed on the next tick first');
  await layout.tick(); await layout.loading;
  assert.equal(page('b').reloads, 1);
});
