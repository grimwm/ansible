// Tests for text selection in the AI browser viewer: the part that runs inside the remote page
// (ai-browser-page-agent.js), the part in the proxy (ai-browser-selection.js) and the geometry of
// the handles in the viewer page (web/selection.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const AI_BROWSER = '../../files/ai-browser/';
const { pageAgent } = require(AI_BROWSER + 'ai-browser-page-agent.js');
const { RemoteSelection } = require(AI_BROWSER + 'ai-browser-selection.js');
const { toRemote, toStage, insideSelection, placeMenu, latestOnly, SelectionOverlay } = require(AI_BROWSER + 'web/selection.js');

// ---------- Words ----------

const word = (text, offset) => { const r = pageAgent().wordAt(text, offset); return r && text.slice(...r); };

test('finds the word around a position', () => {
  const text = "Don't stop, Zoë: 3.5 px";
  assert.equal(word(text, 0), "Don't");
  assert.equal(word(text, 2), "Don't");
  assert.equal(word(text, 8), 'stop');
  assert.equal(word(text, 13), 'Zoë');
  assert.equal(word(text, 17), '3.5');
});

test('a press on the right half of the last letter still means that word', () => {
  assert.equal(word('one two', 3), 'one');
  assert.equal(word('one two', 4), 'two');
  assert.equal(word('one two', 7), 'two');
});

test('there is no word between words or in nothing', () => {
  assert.equal(word('a   b', 2), null);
  assert.equal(word('', 0), null);
  assert.equal(word('--- !!!', 2), null);
});

test('finds a word deep inside a long text', () => {
  const text = 'lorem ipsum '.repeat(20000) + 'needle' + ' dolor sit'.repeat(20000);
  const started = Date.now();
  assert.equal(word(text, 12 * 20000 + 3), 'needle');
  assert.ok(Date.now() - started < 200);
  assert.equal(word('x'.repeat(5000) + ' y', 2500).length, 5000, 'a word longer than the part that is looked at first');
});

// ---------- Text that the page does not allow to be selected ----------

// Once per test, because it replaces globals. Just enough of a page for a long press: one paragraph, "Use this token", with letters 10 px wide.
// tests/e2e does the same with a real Chrome, but CI has none.
// insists: its rule outranks every style sheet, like one in a style attribute with !important.
function fakePage(t, { userSelect, inLink = false, insists = false }) {
  const listeners = new Set(), sheets = [];
  const el = { nodeType: 1, localName: 'div', isContentEditable: false, closest: () => (inLink ? el : null), parentElement: null };
  const text = { nodeType: 3, data: 'Use this token', length: 14, parentElement: el, parentNode: el };
  el.getRootNode = () => document;
  class Range {
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; if (!this.endContainer) this.setEnd(node, offset); }
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
    collapse() { this.endOffset = this.startOffset; }
    get commonAncestorContainer() { return text; }
    getBoundingClientRect() { const left = this.startOffset * 10, right = this.endOffset * 10; return { left, right, top: 0, bottom: 20, width: right - left, height: 20 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
  }
  let range = null;
  const selection = {
    get isCollapsed() { return !range; }, get rangeCount() { return range ? 1 : 0; }, getRangeAt: () => range,
    setBaseAndExtent(node, from, end, to) { range = new Range(); range.setStart(node, from); range.setEnd(end, to); },
    removeAllRanges() { range = null; },
  };
  const document = {
    body: {}, activeElement: null, adoptedStyleSheets: sheets, createRange: () => new Range(),
    elementFromPoint: () => el, caretPositionFromPoint: (x) => ({ offsetNode: text, offset: Math.round(x / 10) }),
    createTreeWalker: () => ({ currentNode: null, nextNode: () => null, previousNode: () => null }),
    addEventListener: (type, fn) => { assert.equal(type, 'selectionchange'); listeners.add(fn); },
    removeEventListener: (type, fn) => listeners.delete(fn),
  };
  const globals = {
    document, getSelection: () => selection, innerWidth: 400, innerHeight: 600, visualViewport: { scale: 1 },
    getComputedStyle: () => ({ userSelect: !insists && sheets.some((s) => /user-select: text/.test(s.css)) ? 'text' : userSelect, display: 'block', direction: 'ltr', overflow: 'visible' }),
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 }, CSSStyleSheet: class { replaceSync(css) { this.css = css; } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { if (before) Object.defineProperty(globalThis, name, before); else delete globalThis[name]; });
  }
  const press = (x) => pageAgent().word({ left: 0, top: 0, width: 400, height: 600 }, x, 10);
  const pressed = () => (range ? text.data.slice(range.startOffset, range.endOffset) : '');
  return { press, pressed, selection, sheets, listeners, selectionChanges: () => { for (const fn of [...listeners]) fn(); } };
}

test('a page that forbids selecting allows it while something is selected', (t) => {
  const page = fakePage(t, { userSelect: 'none' });
  const ofThePage = { css: 'its own' };
  page.sheets.push(ofThePage);
  assert.equal(page.press(115).kind, 'text');
  assert.equal(page.pressed(), 'token');
  assert.equal(page.sheets.length, 2);
  assert.match(page.sheets[1].css, /user-select: text !important/);
  page.selectionChanges();
  assert.equal(page.sheets.length, 2, 'stays while the word is selected');
  page.selection.removeAllRanges();
  page.selectionChanges();
  assert.deepEqual(page.sheets, [ofThePage], 'only its own style sheet goes');
  assert.equal(page.listeners.size, 0);
});

test('a page that forbids selecting is left alone where there is no word', (t) => {
  const page = fakePage(t, { userSelect: 'none' });
  assert.deepEqual(page.press(350), { kind: 'none' }, 'far beside the text');
  assert.deepEqual([page.sheets.length, page.listeners.size], [0, 0]);
});

test('and on a link', (t) => {
  const page = fakePage(t, { userSelect: 'none', inLink: true });
  assert.deepEqual(page.press(115), { kind: 'none' });
  assert.equal(page.sheets.length, 0);
});

test('no selection is claimed if the page insists: there would be nothing to copy', (t) => {
  const page = fakePage(t, { userSelect: 'none', insists: true });
  assert.deepEqual(page.press(115), { kind: 'none' });
  assert.equal(page.pressed(), '');
  assert.deepEqual([page.sheets.length, page.listeners.size], [0, 0]);
});

test('a page that allows selecting gets no style sheet', (t) => {
  const page = fakePage(t, { userSelect: 'auto' });
  assert.equal(page.press(115).kind, 'text');
  assert.equal(page.pressed(), 'token');
  assert.equal(page.sheets.length, 0);
});

// ---------- Screen and page coordinates ----------

const close = (a, b) => assert.ok(Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01, JSON.stringify([a, b]));
const WINDOW = { left: 0, top: 0, width: 540, height: 863 };

test('a screen point becomes a page point below the toolbar, at the scale of the phone layout', () => {
  const agent = pageAgent(), scale = 540 / 412;
  const view = agent.viewOf(WINDOW, { innerWidth: 412, innerHeight: 776 / scale, visual: { scale: 1 } });
  close(view.origin, { x: 0, y: 87 });
  close(agent.toPage(view, { x: 54, y: 87 + 131 }), { x: 54 / scale, y: 131 / scale });
  close(agent.toScreen(view, agent.toPage(view, { x: 123, y: 456 })), { x: 123, y: 456 });
});

test('a desktop page with a scrollbar maps one to one', () => {
  const agent = pageAgent();
  const view = agent.viewOf({ left: 10, top: 5, width: 1280, height: 742 }, { innerWidth: 1280, innerHeight: 655, visual: { scale: 1, width: 1265, height: 655, offsetLeft: 0, offsetTop: 0 } });
  close(agent.toPage(view, { x: 110, y: 5 + 87 + 40 }), { x: 100, y: 40 });
});

test('a page that Chrome zoomed out or in is measured by its visible part', () => {
  const agent = pageAgent();
  // A page without a viewport tag is 980 wide and shown smaller; here it is also panned.
  const view = agent.viewOf(WINDOW, { innerWidth: 980, innerHeight: 1408, visual: { scale: 412 / 490, width: 490, height: 704, offsetLeft: 100, offsetTop: 50 } });
  close(agent.toPage(view, { x: 0, y: 863 }), { x: 100, y: 754 });
  close(agent.toPage(view, { x: 540, y: 863 }), { x: 590, y: 754 });
});

// ---------- Geometry in the viewer page ----------

test('viewer and remote screen points convert both ways, with bars beside the picture', () => {
  const canvas = { left: 12, top: 30, width: 360, height: 575, pixels: 540 };
  close(toRemote(canvas, { x: 12, y: 30 }), { x: 0, y: 0 });
  close(toRemote(canvas, { x: 372, y: 130 }), { x: 540, y: 150 });
  close(toStage(canvas, toRemote(canvas, { x: 99, y: 222 })), { x: 99, y: 222 });
});

test('knows whether a tap is on the selection', () => {
  const oneLine = { start: { x: 50, top: 100, bottom: 120 }, end: { x: 150, top: 100, bottom: 120 }, left: 50, right: 150 };
  assert.ok(insideSelection(oneLine, { x: 100, y: 110 }));
  for (const p of [{ x: 30, y: 110 }, { x: 170, y: 110 }, { x: 100, y: 80 }, { x: 100, y: 140 }]) assert.ok(!insideSelection(oneLine, p), JSON.stringify(p));
  const lines = { start: { x: 200, top: 100, bottom: 120 }, end: { x: 80, top: 160, bottom: 180 }, left: 10, right: 300 };
  for (const p of [{ x: 250, y: 110 }, { x: 20, y: 140 }, { x: 40, y: 170 }]) assert.ok(insideSelection(lines, p), JSON.stringify(p));
  for (const p of [{ x: 100, y: 110 }, { x: 200, y: 170 }, { x: 320, y: 140 }]) assert.ok(!insideSelection(lines, p), JSON.stringify(p));
});

test('a tap on Chrome itself is never on the selection', () => {
  const scrolled = { start: { x: 50, top: -100, bottom: -80 }, end: { x: 150, top: 200, bottom: 220 }, left: 10, right: 300, pageTop: 87 };
  assert.ok(insideSelection(scrolled, { x: 100, y: 100 }));
  assert.ok(!insideSelection(scrolled, { x: 100, y: 60 }));
});

test('knows the selection in text that runs from right to left', () => {
  const oneLine = { start: { x: 150, top: 100, bottom: 120 }, end: { x: 50, top: 100, bottom: 120 }, left: 50, right: 150, rtl: true };
  assert.ok(insideSelection(oneLine, { x: 100, y: 110 }));
  assert.ok(!insideSelection(oneLine, { x: 160, y: 110 }));
  const lines = { start: { x: 100, top: 100, bottom: 120 }, end: { x: 200, top: 160, bottom: 180 }, left: 10, right: 300, rtl: true };
  for (const p of [{ x: 50, y: 110 }, { x: 250, y: 170 }]) assert.ok(insideSelection(lines, p), JSON.stringify(p));
  for (const p of [{ x: 150, y: 110 }, { x: 150, y: 170 }]) assert.ok(!insideSelection(lines, p), JSON.stringify(p));
});

test('the menu stays on the screen and off the text', () => {
  const stage = { width: 384, height: 600 }, menu = { width: 240, height: 44 };
  const at = (top, x = 190) => ({ start: { x, top, bottom: top + 20 }, end: { x: x + 40, top, bottom: top + 20 } });
  const above = placeMenu(at(300), menu, stage);
  assert.ok(above.top + menu.height <= 300);
  const below = placeMenu(at(10), menu, stage);
  assert.ok(below.top >= 30 + 24, 'below the handles');
  for (const x of [0, 380]) {
    const { left } = placeMenu(at(300, x), menu, stage);
    assert.ok(left >= 0 && left + menu.width <= stage.width, String(left));
  }
  const tall = placeMenu({ start: { x: 10, top: -500, bottom: -480 }, end: { x: 10, top: 900, bottom: 920 } }, menu, stage);
  assert.ok(tall.top >= 0 && tall.top + menu.height <= stage.height);
});

test('while one request runs, only the newest of the others is kept', async () => {
  const ran = [];
  let finish;
  const send = latestOnly((n) => { ran.push(n); return new Promise((r) => { finish = r; }); });
  const first = send(1), skipped = send(2), last = send(3);
  assert.equal(await skipped, null);
  finish('one'); assert.equal(await first, 'one');
  await new Promise((r) => setTimeout(r, 5));
  finish('three'); assert.equal(await last, 'three');
  assert.deepEqual(ran, [1, 3]);
  const running = send(4), waiting = send(5);
  send.drop();
  assert.equal(await waiting, null, 'a waiting one can be dropped');
  finish('four'); assert.equal(await running, 'four');
  assert.deepEqual(ran, [1, 3, 4]);
});

test('a refresh asked for while another runs is not lost, and keeps the wish for the menu', async () => {
  const shown = [], replies = [];
  const overlay = Object.assign(Object.create(SelectionOverlay.prototype), {
    shown: 0, revision: 0, refreshing: false, refreshAgain: null, dragging: null, menuOpen: false,
    request: () => new Promise((resolve) => replies.push(resolve)), _show: (state, withMenu) => shown.push([state.text, withMenu]),
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  overlay.refresh();
  overlay.shown++; // a long press hides the overlay, so the first answer will be too old to use
  overlay.refresh();
  replies[0]({ kind: 'text', text: 'old' }); await settle();
  assert.equal(replies.length, 2);
  overlay.refresh({ withMenu: true });
  overlay.refresh();
  replies[1]({ kind: 'text', text: 'second' }); await settle();
  assert.equal(replies.length, 3, 'those that wait become one');
  replies[2]({ kind: 'text', text: 'new' }); await settle();
  assert.deepEqual(shown, [['new', true]]);
});

// ---------- Requests ----------

function setup(reply = { kind: 'text' }) {
  const sent = [];
  const chrome = {
    async open() {}, async activePage() { return { id: 'a', session: 's', window: WINDOW }; },
    async send(session, method, params) {
      sent.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') return { result: { value: reply } };
      return {};
    },
  };
  return { selection: new RemoteSelection({ chrome }), sent, methods: () => sent.map((s) => s.method), chrome };
}

test('refuses what it does not know', async () => {
  const { selection, sent } = setup();
  for (const bad of [null, [], {}, { action: 'eval' }, { action: 'constructor' }, { action: 'word' }, { action: 'word', x: '1', y: 2 }, { action: 'word', x: NaN, y: 1 },
    { action: 'extend', x: 1, y: 1 }, { action: 'extend', x: 1, y: 1, edge: 'middle' }, { action: 'paste' }, { action: 'paste', text: '' }, { action: 'paste', text: 5 }, { action: 'cut' }]) {
    await assert.rejects(selection.run(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
  assert.equal(sent.length, 0);
});

test('runs apart from the scripts of the page', async () => {
  const { selection, sent } = setup();
  await selection.run({ action: 'word', x: 10, y: 20 });
  const evaluated = sent.find((s) => s.method === 'Runtime.evaluate');
  assert.equal(evaluated.params.contextId, 7);
});

test('text reaches the page as data', async () => {
  const { selection, sent } = setup({ kind: 'caret', editable: true });
  await selection.run({ action: 'paste', text: '");alert(1);//' });
  assert.deepEqual(sent.find((s) => s.method === 'Input.insertText').params, { text: '");alert(1);//' });
  assert.ok(sent.filter((s) => s.method === 'Runtime.evaluate').every((s) => !s.params.expression.includes('alert(1)')));
});

test('does not paste or cut where nothing can be edited', async () => {
  for (const action of ['paste', 'cut']) {
    const { selection, methods } = setup({ kind: 'text', editable: false, copyable: true });
    await assert.rejects(selection.run({ action, text: 'x' }), (e) => e.status === 409);
    assert.ok(!methods().some((m) => m.startsWith('Input.')));
  }
});

test('says so when there is no page', async () => {
  const { selection, chrome } = setup();
  chrome.activePage = async () => null;
  await assert.rejects(selection.run({ action: 'get' }), (e) => e.status === 409);
});

test('gives up on a page that hangs, and sends it nothing afterwards', async () => {
  const { selection, sent, chrome } = setup({ kind: 'caret', editable: true });
  selection.deadlineMs = 40;
  const send = chrome.send;
  chrome.send = async (...args) => { if (args[1] === 'Runtime.evaluate') await new Promise((r) => setTimeout(r, 80)); return send(...args); };
  const started = Date.now();
  await assert.rejects(selection.run({ action: 'paste', text: 'x' }), (e) => e.status === 504);
  assert.ok(Date.now() - started < 75);
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(!sent.some((s) => s.method === 'Input.insertText'));
});

test('measures the text of a field, not its placeholder', async () => {
  const { selection, chrome, sent } = setup({ kind: 'control' });
  const text = (id, value) => ({ nodeName: '#text', backendNodeId: id, nodeValue: value });
  const send = chrome.send;
  let measured;
  chrome.send = async (session, method, params) => {
    if (method === 'Runtime.evaluate' && !params.returnByValue) return { result: { objectId: 'field' } };
    // As Chrome 159 answers for <input placeholder="type here" value="alpha">.
    if (method === 'DOM.describeNode') return { node: { attributes: [], shadowRoots: [{ shadowRootType: 'user-agent', nodeName: '#document-fragment', children: [
      { nodeName: 'DIV', backendNodeId: 14, attributes: ['pseudo', '-webkit-input-placeholder', 'id', 'placeholder'], children: [text(15, 'type here')] },
      { nodeName: 'DIV', backendNodeId: 16, attributes: [], children: [text(17, 'alpha')] }] }] } };
    if (method === 'DOM.resolveNode') { measured = params.backendNodeId; return { object: { objectId: 'box' } }; }
    if (method === 'Runtime.callFunctionOn') return { result: { value: { kind: 'text' } } };
    return send(session, method, params);
  };
  assert.deepEqual(await selection.run({ action: 'get' }), { kind: 'text' });
  assert.equal(measured, 16);
  // A request that took too long must not take the elements away from the next one.
  await selection.run({ action: 'get' });
  const groups = sent.filter((s) => s.method === 'Runtime.releaseObjectGroup').map((s) => s.params.objectGroup);
  assert.equal(new Set(groups).size, 2, 'Chrome may forget the elements again, those of one request at a time');
});

test('cuts only the text that the viewer has put on its clipboard', async () => {
  const { selection, chrome, methods } = setup();
  const send = chrome.send;
  chrome.send = async (session, method, params) => {
    if (method === 'Runtime.evaluate' && params.expression.endsWith('.text()')) { await send(session, method, params); return { result: { value: 'new word' } }; }
    return send(session, method, params);
  };
  const editable = { kind: 'text', editable: true, copyable: true };
  const get = selection._state;
  selection._state = async (...args) => { await get.apply(selection, args); return editable; };
  await assert.rejects(selection.run({ action: 'cut', text: 'old word' }), (e) => e.status === 409);
  assert.ok(!methods().some((m) => m.startsWith('Input.')));
  await selection.run({ action: 'cut', text: 'new word' });
  assert.ok(methods().includes('Input.dispatchKeyEvent'));
});

test('lets go of the key even if the page took too long', async () => {
  const { selection, chrome, sent } = setup({ kind: 'text', editable: true, copyable: true });
  selection.deadlineMs = 40;
  const { send } = chrome;
  chrome.send = async (session, method, params) => {
    const reply = await send(session, method, params);
    if (params?.expression?.endsWith('.text()')) return { result: { value: 'word' } };
    if (params?.type === 'rawKeyDown') await new Promise((r) => setTimeout(r, 70));
    return reply;
  };
  await assert.rejects(selection.run({ action: 'cut', text: 'word' }), (e) => e.status === 504);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent.filter((s) => s.method === 'Input.dispatchKeyEvent').map((s) => s.params.type), ['rawKeyDown', 'keyUp']);
});
