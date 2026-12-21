// Tests for the DevTools connection of the AI browser viewer (ai-browser-chrome.js), with a fake Chrome.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Chrome } = require('../../files/ai-browser/ai-browser-chrome.js');

// Answers DevTools messages like a Chrome with these tabs: [{ id, active, attached }].
function fakeChrome(tabs, { recent = tabs.map((t) => t.id), failing = [], silentUntilResumed = [], noTabInfo = false } = {}) {
  const sent = [], held = [];
  let socket;
  const emit = (message) => socket.onmessage?.({ data: JSON.stringify(message) });
  const attachTab = (tab, waitingForDebugger) => emit({ method: 'Target.attachedToTarget', params: {
    sessionId: 'tab-' + tab.id, targetInfo: { targetId: 't' + tab.id, type: 'tab' }, waitingForDebugger } });
  const answers = {
    'Target.getTargets': ({ filter }) => ({ targetInfos: tabs.map((t) => filter[0].type === 'tab'
      ? { targetId: 't' + t.id, type: 'tab', ...(noTabInfo ? {} : { embedderData: { tabActive: !!t.active } }) }
      : { targetId: t.id, type: 'page', attached: !!t.attached }) }),
    'Target.setAutoAttach': (params, session) => {
      if (!session) for (const t of tabs) attachTab(t, false);
      else {
        const id = session.slice(4);
        emit({ method: 'Target.attachedToTarget', sessionId: session, params: {
          sessionId: 'page-' + id, targetInfo: { targetId: id, type: 'page' }, waitingForDebugger: false } }); // only the tab around it waits
      }
      return {};
    },
    'Browser.getWindowForTarget': () => ({ bounds: { left: 0, top: 0, width: 540, height: 863 } }),
  };
  const connect = () => {
    socket = { close() { this.closed = true; }, send(text) {
      const { id, method, params, sessionId } = JSON.parse(text);
      sent.push([sessionId || '', method]);
      if (method === 'Runtime.runIfWaitingForDebugger') { silentUntilResumed = []; held.splice(0).forEach((answer) => answer()); }
      const answer = () => {
        if (failing.includes(method)) emit({ id, sessionId, error: { message: 'refused' } });
        else emit({ id, sessionId, result: answers[method] ? answers[method](params, sessionId) : {} });
      };
      if (silentUntilResumed.includes(sessionId)) held.push(answer); else queueMicrotask(answer);
    } };
    queueMicrotask(() => socket.onopen());
    return socket;
  };
  const fetchJson = async (path) => path === '/json/version'
    ? { Browser: 'Chrome/159.0.8154.58', webSocketDebuggerUrl: 'ws://fake' }
    : recent.map((id) => ({ id, type: 'page' }));
  return { sent, connect, fetchJson, openTab: (id) => attachTab({ id }, true), drop: () => socket.onclose({}) };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('finds the tab that is showing, not the one that was touched last', async () => {
  const chrome = new Chrome(fakeChrome([{ id: 'a' }, { id: 'b', active: true, attached: true }], { recent: ['a', 'b'] }));
  await chrome.open();
  const page = await chrome.activePage();
  assert.equal(page.id, 'b');
  assert.equal(page.session, 'page-b');
  assert.deepEqual(page.window, { left: 0, top: 0, width: 540, height: 863 });
  assert.equal(page.shared, true, 'another program was using it before');
  assert.equal(chrome.majorVersion, '159');
});

test('with several windows, the one used last counts', async () => {
  const chrome = new Chrome(fakeChrome([{ id: 'a', active: true }, { id: 'b', active: true }], { recent: ['b', 'a'] }));
  await chrome.open();
  assert.equal((await chrome.activePage()).id, 'b');
});

test('falls back to the most recent tab if Chrome does not say which one is showing', async () => {
  const chrome = new Chrome(fakeChrome([{ id: 'a' }, { id: 'b' }], { recent: ['b', 'a'], noTabInfo: true }));
  await chrome.open();
  assert.equal((await chrome.activePage()).id, 'b');
});

test('a new tab is set up before it goes on, though it answers only afterwards', async () => {
  for (const fails of [false, true]) {
    const fake = fakeChrome([{ id: 'a', active: true }], { failing: fails ? ['Emulation.setDeviceMetricsOverride'] : [], silentUntilResumed: ['page-new'] });
    const chrome = new Chrome(fake);
    let answered = false;
    chrome.onNewPage = async (session) => { await chrome.send(session, 'Emulation.setDeviceMetricsOverride'); answered = true; };
    await chrome.open();
    fake.openTab('new');
    await settle();
    const order = fake.sent.map((m) => m.join(' '));
    const setUp = order.indexOf('page-new Emulation.setDeviceMetricsOverride'), goesOn = order.indexOf('tab-new Runtime.runIfWaitingForDebugger');
    assert.ok(setUp > 0 && goesOn > setUp, order.join());
    assert.equal(answered, !fails);
  }
});

test('a lost connection fails what was waiting and can be opened again', async () => {
  const fake = fakeChrome([{ id: 'a', active: true }]);
  const chrome = new Chrome(fake);
  await chrome.open();
  const waiting = chrome.send(null, 'Never.answered');
  fake.drop();
  await assert.rejects(waiting, /connection/);
  assert.equal(chrome.isOpen, false);
  await chrome.open();
  assert.equal((await chrome.activePage()).id, 'a');
});

test('an answer that never comes is an error', async () => {
  const fake = fakeChrome([{ id: 'a', active: true }]);
  const chrome = new Chrome({ ...fake, timeoutMs: 30 });
  await chrome.open();
  chrome.socket.send = () => {};
  await assert.rejects(chrome.send(null, 'Page.enable'), /Page\.enable.*did not answer/);
});

test('a connection that is closed while it is being opened leaves nothing behind', async () => {
  const fake = fakeChrome([{ id: 'a', active: true }]);
  const sockets = [];
  let release;
  let held = new Promise((r) => { release = r; });
  const chrome = new Chrome({
    connect: () => { const s = fake.connect(); sockets.push(s); return s; },
    fetchJson: async (path) => { if (path === '/json/version' && held) { const wait = held; held = null; await wait; } return fake.fetchJson(path); },
  });
  const first = chrome.open();
  chrome.close();
  await chrome.open();
  release();
  await assert.rejects(first);
  await settle();
  assert.equal(sockets.filter((s) => !s.closed).length, 1);
  assert.equal(chrome.isOpen, true, 'the failure of the old one does not close the new one');
  assert.equal((await chrome.activePage()).id, 'a');
});
