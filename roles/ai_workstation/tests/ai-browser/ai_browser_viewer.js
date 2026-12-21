// End-to-end check of the AI browser viewer, on a phone and a desktop screen. Not part of
// `make test-ai-browser`: it needs KasmVNC, Chrome and Playwright. Run it against a separate test stack, as
// described in roles/ai_workstation/files/ai-browser/README.md:
//
//   PLAYWRIGHT=/path/to/node_modules/playwright-core node roles/ai_workstation/tests/ai-browser/ai_browser_viewer.js [screenshot folder]
//
// A second browser plays the person watching. Every check looks at what reached the remote page, read
// over Chrome DevTools, not at what the viewer page claims.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');

const PORT = process.env.AI_BROWSER_PORT, CDP = process.env.AI_BROWSER_CDP_PORT;
if (!PORT || !CDP || PORT === '6080' || CDP === '9222') {
  console.error('Set the AI_BROWSER_* variables of a separate test stack. This never runs on the live one.');
  process.exit(2);
}
const SHOTS = process.argv[2];
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const VIEWER = `http://127.0.0.1:${PORT}/`;
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : '  [' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + ']'}`);
}

// The remote page counts everything a person could do to it.
const TEST_PAGE = `<!doctype html><title>Viewer test</title><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px sans-serif;margin:12px} input,button{font-size:16px;padding:8px;margin:4px 0} p{margin:14px 0}
/* The rule of Notion's phone version, word for word: hardly any text on it may be selected. */
html.notion-mobile:not(.notion-front-page) div:not([contenteditable]){user-select:none}
html:not(.notion-mobile) #notion{display:none} #notion div{margin:10px 0}</style>
<div id="notion"><div id="token">Use this token to authenticate API requests</div><div id="secret">Keep it secret from others</div>
<div><a id="more-link" href="#learn">Learn more</a> &nbsp; <span id="push" role="button">Rotate</span></div><div id="note" contenteditable>Notes about it</div>
<svg id="picture" width="80" height="30"><rect width="80" height="30" fill="teal"/></svg><div id="blank" style="height:60px"></div></div>
<input id="field" placeholder="type here"><br><button id="button">Press me</button>
<p id="text">Selectable words in the first paragraph of this page.</p><p><a id="link" href="#linked">A link with words</a> <span id="split">one hel<strong>lo</strong> two</span></p>
<textarea id="area" rows="2" cols="30"></textarea><div id="editor" contenteditable style="border:1px solid;padding:6px">Editable words here</div><p id="hebrew" dir="rtl" style="margin:6px 0">שלום עולם טוב</p><div id="box" style="height:120px;overflow:auto;border:1px solid"><div style="height:2000px">A scrolling box</div></div><iframe id="inner" style="width:300px;height:50px" srcdoc="<body style='margin:4px;font:16px sans-serif'>Framed words here"></iframe><div id="more"></div>
<script>
  more.innerHTML = Array.from({length: 150}, (_, i) => '<p>Paragraph ' + i + ' with enough words to look like a real page.</p>').join('');
  window.seen = [];
  for (const t of ['mousedown','mouseup','click','dblclick','contextmenu','keydown','wheel','paste'])
    addEventListener(t, (e) => seen.push({ t, button: e.button, key: e.key, target: e.target.id }), { capture: true, passive: true });
</script>`;

async function main() {
  // An earlier run may have stopped half-way, in control.
  await fetch(`${VIEWER}api/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mode":"viewonly"}' });
  // The server behind the proxy must not let anyone in without the password.
  if (process.env.AI_BROWSER_VNC_PORT) {
    const direct = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: process.env.AI_BROWSER_VNC_PORT, path: '/websockify', headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==', 'Sec-WebSocket-Protocol': 'binary' } });
      req.on('response', (res) => { res.destroy(); resolve(res.statusCode); }).on('upgrade', (res, socket) => { socket.destroy(); resolve(101); }).on('error', reject);
    });
    check('KasmVNC refuses a direct connection without the password', direct === 401, direct);
  }

  const local = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true });
  await checkLayoutWithoutAgents(local);

  const remoteBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
  const remoteContext = remoteBrowser.contexts()[0];
  const remote = remoteContext.pages()[0] || await remoteContext.newPage();
  await remoteContext.grantPermissions(['clipboard-read', 'clipboard-write']);
  const pageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-test-')), 'page.html'); // os.tmpdir() is $TMPDIR
  fs.writeFileSync(pageFile, TEST_PAGE);
  await remote.goto('file://' + pageFile); // a file, because about:blank has no clipboard
  await remote.bringToFront();

  const seen = (type) => remote.evaluate((t) => window.seen.filter((e) => !t || e.t === t), type);
  const reset = () => remote.evaluate(() => {
    window.seen = []; getSelection().removeAllRanges(); scrollTo(0, 0); document.getElementById('box').scrollTop = 0;
    document.getElementById('field').value = ''; document.getElementById('area').value = 'first line here\nsecond line there';
    document.getElementById('editor').textContent = 'Editable words here'; document.activeElement.blur();
  });
  const value = () => remote.evaluate(() => document.getElementById('field').value);
  const selection = () => remote.evaluate(() => String(getSelection()));
  // What a site can ask about the device.
  const device = () => remote.evaluate(() => [innerWidth, devicePixelRatio.toFixed(2), matchMedia('(pointer: coarse)').matches ? 'coarse' : 'fine',
    navigator.maxTouchPoints, navigator.userAgentData.mobile ? 'mobile' : 'desktop', /Android.*Mobile/.test(navigator.userAgent) ? 'Android' : /Linux x86_64/.test(navigator.userAgent) ? 'Linux' : navigator.userAgent].join(' '));
  const scrollY = () => remote.evaluate(() => scrollY);
  const remoteClipboard = () => remote.evaluate(() => navigator.clipboard.readText()).catch((e) => 'error ' + e.message);

  async function open(options) {
    const context = await local.newContext(options);
    const page = await context.newPage();
    page.on('pageerror', (e) => check('no script errors', false, e.message));
    await load(page);
    return page;
  }
  async function load(page) {
    await page.goto(VIEWER);
    await connected(page);
  }
  async function connected(page) {
    await page.waitForSelector('body[data-connection="connected"]', { timeout: 20000 });
    await sleep(1800); // the remote screen takes this viewer's size
  }
  const mode = (page) => page.evaluate(async () => (await (await fetch('api/mode')).json()).mode);
  const switchTo = async (page, want) => {
    await page.click('#switch');
    await page.waitForSelector(`body[data-mode="${want}"]`, { timeout: 10000 });
    if (want === 'viewonly') { await sleep(300); await connected(page); }
  };

  // Where a point of the remote page is in the viewer page. what: a selector, or a function that runs
  // in the remote page and returns a rectangle, or its source from letters().
  async function locate(page, what, fx = 0.5, fy = 0.5) {
    const b = await remote.evaluate(typeof what === 'string' && !what.startsWith('(') ? `document.querySelector('${what}').getBoundingClientRect().toJSON()` : what);
    const size = await remote.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const c = await page.evaluate(() => {
      const f = document.getElementById('screen'), c = f.contentDocument.querySelector('#noVNC_container canvas');
      const fr = f.getBoundingClientRect(), cr = c.getBoundingClientRect();
      return { x: fr.x + cr.x, y: fr.y + cr.y, scale: cr.width / c.width, w: c.width, h: c.height };
    });
    // Screen pixels per page pixel. The page fills the window, below Chrome's toolbar.
    const zoom = c.w / size.w;
    const r = { x: (b.x + b.width * fx) * zoom, y: c.h - size.h * zoom + (b.y + b.height * fy) * zoom };
    return { x: c.x + r.x * c.scale, y: c.y + r.y * c.scale, remoteX: Math.round(r.x), remoteY: Math.round(r.y), scale: c.scale, w: c.w, h: c.h, zoom };
  }

  // Talks to the server directly, as a modified viewer page could: click, scroll, type "x", set the clipboard.
  const rawInput = (page, x, y) => page.evaluate(([x, y]) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${location.host}/websockify`, 'binary');
    ws.binaryType = 'arraybuffer';
    ws.onerror = () => reject(new Error('no connection'));
    const u16 = (n) => [(n >> 8) & 255, n & 255], send = (...b) => ws.send(new Uint8Array(b));
    const pointer = (mask, dy = 0) => send(5, ...u16(mask), ...u16(x), ...u16(y), 0, 0, ...u16(dy));
    let started = false;
    ws.onmessage = () => {
      if (started) return; started = true;
      ws.send(new TextEncoder().encode('RFB 003.008\n')); send(1); send(1);
      setTimeout(async () => {
        pointer(0); pointer(1); pointer(0);
        for (const down of [1, 0]) send(4, down, 0, 0, 0, 0, 0, 0x78);
        pointer(0, 300);
        setTimeout(() => { ws.close(); resolve(); }, 600);
      }, 500);
    };
  }), [x, y]);

  // Sends input and clipboard text through KasmVNC's own client, going around the cover on top of it.
  const clientInput = (page, text) => page.evaluate(async (text) => {
    const w = document.getElementById('screen').contentWindow, c = w.document.querySelector('#noVNC_container canvas');
    const at = { bubbles: true, cancelable: true, view: w, clientX: 60, clientY: 200 };
    for (const t of ['mousemove', 'mousedown']) c.dispatchEvent(new w.MouseEvent(t, at));
    w.dispatchEvent(new w.MouseEvent('mouseup', at));
    c.dispatchEvent(new w.WheelEvent('wheel', { ...at, deltaY: 300 }));
    for (const t of ['keydown', 'keyup']) c.dispatchEvent(new w.KeyboardEvent(t, { key: 'x', code: 'KeyX', keyCode: 88, bubbles: true, cancelable: true }));
    w.postMessage({ action: 'clipboardsnd', value: text }, location.origin);
    await new Promise((r) => setTimeout(r, 900));
  }, text);

  async function checkReadOnly(page, label) {
    await reset();
    await remote.evaluate(() => navigator.clipboard.writeText('untouched'));
    const p = await locate(page, '#button');
    if (page.touchscreen && page.isPhone) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
    await page.keyboard.type('abc');
    await clientInput(page, 'from the viewer');
    await rawInput(page, p.remoteX, p.remoteY);
    check(`${label}: mode is viewonly`, await mode(page) === 'viewonly');
    check(`${label}: no click, key or scroll reached the page`, (await seen()).length === 0 && await scrollY() === 0, await seen());
    check(`${label}: remote clipboard unchanged`, await remoteClipboard() === 'untouched', await remoteClipboard());
    await remote.evaluate(() => { const t = document.getElementById('text').firstChild; getSelection().setBaseAndExtent(t, 0, t, 10); });
    const before = await device();
    const statuses = await page.evaluate(async ([x, y]) => {
      const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
      const all = [await post('api/layout', { layout: 'mobile', width: 412 }), await post('api/layout', { layout: 'desktop' })];
      for (const action of ['get', 'word', 'extend', 'selectall', 'copy', 'cut', 'paste', 'clear']) all.push(await post('api/selection', { action, x, y, edge: 'end', text: 'intruder' }));
      return all;
    }, [p.remoteX, p.remoteY]);
    check(`${label}: the server refuses all layout, selection and clipboard requests`, statuses.length === 10 && statuses.every((s) => s === 403), statuses);
    check(`${label}: and nothing changed in the remote page`, await selection() === 'Selectable' && await device() === before && await remoteClipboard() === 'untouched', [await selection(), await device()]);
  }

  // ---------- Phone ----------

  const phone = { viewport: { width: 384, height: 673 }, deviceScaleFactor: 2.8125, isMobile: true, hasTouch: true, userAgent: ANDROID };
  let page = await open(phone);
  page.isPhone = true;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const swipe = async (x, y, dy, { steps = 20, rest = 0 } = {}) => {
    await touch('touchStart', x, y);
    for (let i = 1; i <= steps; i++) { await touch('touchMove', x, y + dy * i / steps); await sleep(16); }
    await sleep(rest);
    await touch('touchEnd');
  };
  const shot = (name) => SHOTS && page.screenshot({ path: path.join(SHOTS, name + '.png') });

  let at = await locate(page, '#button');
  check('phone: remote screen is portrait and fills the frame', at.h > at.w && Math.abs(at.w * at.scale - 384) < 3, { w: at.w, h: at.h, scale: at.scale });
  check('phone: the viewer page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot('mobile-read-only');
  await checkReadOnly(page, 'phone, watching');
  const height = await page.evaluate(() => document.getElementById('stage').clientHeight);
  await page.touchscreen.tap(at.x, at.y);
  check('phone, watching: a tap explains itself', /Take over/.test(await page.textContent('#notice')));
  check('phone, watching: and the remote screen keeps its size meanwhile', await page.evaluate(() => document.getElementById('stage').clientHeight) === height);

  await switchTo(page, 'interactive');
  check('phone: take over switches the server', await mode(page) === 'interactive');
  await reset();
  await rawInput(page, at.remoteX, at.remoteY);
  await clientInput(page, 'copied on the phone');
  const types = new Set((await seen()).map((e) => e.t));
  check('control experiment: the same raw input arrives while in control', ['click', 'keydown', 'wheel'].every((t) => types.has(t)), [...types]);
  check('control experiment: clipboard arrives while in control', await remoteClipboard() === 'copied on the phone', await remoteClipboard());

  await reset(); await sleep(400);
  at = await locate(page, '#button');
  await page.touchscreen.tap(at.x, at.y); await sleep(500);
  let events = await seen();
  check('phone: a tap is exactly one left click on the button', events.map((e) => e.t + e.button + e.target).join() === 'mousedown0button,mouseup0button,click0button', events);
  await shot('mobile-control');

  await reset(); await sleep(600);
  const words = await locate(page, '#text', 0.3, 0.3);
  await page.touchscreen.tap(words.x, words.y); await sleep(80); await page.touchscreen.tap(words.x + 5, words.y + 3); await sleep(500);
  check('phone: a double tap selects one word', /^\w+\s?$/.test(await selection()), await selection());

  await reset(); await sleep(600);
  await swipe(190, 450, -200, { rest: 200 }); await sleep(700);
  const slow = await scrollY(), expected = (200 - 10) / at.scale / at.zoom; // the first 10 px decide that it is a swipe
  events = await seen();
  check('phone: a slow swipe scrolls as far as the finger moved', Math.abs(slow - expected) <= expected * 0.06, { scrolled: slow, finger: Math.round(expected) });
  check('phone: a swipe never clicks or selects', !events.some((e) => e.t !== 'wheel') && await selection() === '', [...new Set(events.map((e) => e.t))]);

  await swipe(190, 250, 60, { rest: 200 }); await sleep(700);
  check('phone: swiping down scrolls back up', await scrollY() < slow, await scrollY());

  await reset(); await sleep(400);
  await swipe(190, 450, -200, { steps: 8 });
  const released = await scrollY(); await sleep(2500);
  const coasted = await scrollY(); await sleep(400);
  check('phone: a flick keeps coasting, then stops', coasted > released + 100 && await scrollY() === coasted, { released, coasted });

  await reset(); await sleep(600);
  const box = await locate(page, '#box', 0.5, 0.8);
  await swipe(box.x, box.y, -60, { rest: 200 }); await sleep(600);
  const boxY = await remote.evaluate(() => document.getElementById('box').scrollTop);
  check('phone: a swipe scrolls what is under the finger', Math.abs(boxY - 50 / at.scale / at.zoom) <= 12 && await scrollY() === 0, { box: boxY, page: await scrollY() });

  // A long press never gives Chrome's desktop menu, whatever is under the finger.
  await reset(); await sleep(600);
  await longPress(await locate(page, '#link'));
  check('phone: a long press on a link does not click, right-click or select', (await seen()).length === 0 && await selection() === '', (await seen()).map((e) => e.t));
  check('phone: and shows no handles', !await handleShows('start') && !await page.isVisible('#selection-menu'));
  await checkSelection();
  await checkUnselectableText();
  await checkNoDesktopMenu();
  await checkLayout();

  // Typing. The keyboard itself is the phone's; what matters is that its text arrives.
  await reset(); await sleep(600);
  at = await locate(page, '#field', 0.3);
  await page.touchscreen.tap(at.x, at.y); await sleep(300);
  check('phone: the keyboard button is there while in control', await page.isVisible('#keyboard'));
  await page.tap('#keyboard');
  const keyboardFocused = () => page.evaluate(() => document.activeElement.id === 'screen' && document.getElementById('screen').contentDocument.activeElement.id === 'noVNC_keyboardinput');
  check('phone: it focuses the box that raises the keyboard', await keyboardFocused());
  await cdp.send('Input.insertText', { text: 'Hi ' });
  for (const t of ['w', 'wo', 'wor', 'worl']) { await cdp.send('Input.imeSetComposition', { text: t, selectionStart: t.length, selectionEnd: t.length }); await sleep(60); }
  await cdp.send('Input.insertText', { text: 'world' }); await sleep(600);
  check('phone: plain and composed text arrive', await value() === 'Hi world', await value());
  await page.keyboard.press('Backspace'); await sleep(400);
  check('phone: backspace works', await value() === 'Hi worl', await value());
  await page.touchscreen.tap(at.x, at.y); await sleep(300);
  check('phone: tapping the page keeps the keyboard open', await keyboardFocused());
  await page.evaluate(() => {
    const w = document.getElementById('screen').contentWindow, data = new w.DataTransfer();
    data.setData('text/plain', ' pasted');
    const box = w.document.getElementById('noVNC_keyboardinput');
    box.dispatchEvent(new w.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await sleep(1200);
  check('phone: paste arrives', (await value()).includes(' pasted'), await value());

  // Opening the keyboard makes the page shorter; the remote screen has to follow.
  const tall = (await locate(page, '#field')).h;
  await page.setViewportSize({ width: 384, height: 380 }); await sleep(1800);
  check('phone: the remote screen shrinks above the keyboard', (await locate(page, '#field')).h < tall - 200);
  await page.setViewportSize(phone.viewport); await sleep(1800);

  // Hand back while a drag holds the button down.
  await reset(); await sleep(600);
  const hold = await locate(page, '#text', 0.02, 0.25);
  await rawHold(page, hold.remoteX, hold.remoteY);
  check('phone: button is held down before hand back', (await seen('mousedown')).length === 1 && (await seen('mouseup')).length === 0);
  await switchTo(page, 'viewonly');
  check('hand back releases a held button', (await seen('mouseup')).length === 1, (await seen()).map((e) => e.t));
  await checkReadOnly(page, 'phone, after hand back');
  await load(page);
  await checkReadOnly(page, 'phone, after reload');
  const tab = await page.context().newPage();
  tab.isPhone = true;
  await load(tab);
  await checkReadOnly(tab, 'phone, in a new tab');
  await page.context().close();
  await sleep(6500);
  check('layout: ends when the phone has gone', /fine 0 desktop Linux$/.test(await device()), await device());

  // ---------- Desktop ----------

  page = await open({ viewport: { width: 1280, height: 800 } });
  at = await locate(page, '#button');
  check('desktop: remote screen fits the window one to one', at.w === 1280 && Math.abs(at.scale - 1) < 0.01 && at.h > 700, { w: at.w, h: at.h });
  check('desktop: the remote page is a desktop page', await device() === '1280 1.00 fine 0 desktop Linux' && !await page.isVisible('#layout'), await device());
  await shot('desktop-read-only');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('copied while watching'));
  await checkReadOnly(page, 'desktop, watching');
  await switchTo(page, 'interactive');
  await connected(page);
  check('desktop: no keyboard button', !await page.isVisible('#keyboard'));
  await reset(); await sleep(300);
  at = await locate(page, '#button');
  await page.mouse.click(at.x, at.y); await sleep(400);
  check('desktop: click', (await seen('click')).map((e) => e.target).join() === 'button');
  at = await locate(page, '#field');
  await page.mouse.click(at.x, at.y); await page.keyboard.type('Hello, World 1!'); await sleep(700);
  check('desktop: typing', await value() === 'Hello, World 1!', await value());
  await remote.evaluate(() => { document.getElementById('field').value = ''; });
  await page.keyboard.press('Control+v'); await sleep(900);
  check('desktop: text copied while watching can be pasted after taking over', await value() === 'copied while watching', await value());
  await page.mouse.move(600, 600);
  for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, 100); await sleep(150); }
  await sleep(600);
  // Chrome on X11 uses the first wheel step after the pointer enters a window as its starting point.
  check('desktop: mouse wheel', [400, 500].includes(await scrollY()), await scrollY());
  await reset(); await sleep(500);
  const a = await locate(page, '#text', 0.0, 0.5);
  await page.mouse.move(a.x + 2, a.y); await page.mouse.down(); await page.mouse.move(a.x + 150, a.y, { steps: 8 }); await page.mouse.up(); await sleep(400);
  check('desktop: drag selects text', (await selection()).length > 5, await selection());
  await reset(); await sleep(300);
  at = await locate(page, '#text', 0.2, 0.5);
  await page.mouse.click(at.x, at.y, { button: 'right' }); await sleep(500);
  events = await seen();
  check('desktop: a right click still opens the context menu', events.some((e) => e.t === 'mousedown' && e.button === 2) && events.filter((e) => e.t === 'contextmenu').length === 1, events.map((e) => e.t));
  await page.keyboard.press('Escape'); await sleep(400);
  await shot('desktop-control');

  // A second viewer sees the switch, and hand back reaches everyone.
  const other = await (await local.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await load(other);
  check('a second viewer is told that someone is in control', await other.getAttribute('body', 'data-mode') === 'interactive');
  await switchTo(page, 'viewonly');
  await other.waitForSelector('body[data-mode="viewonly"]', { timeout: 8000 });
  await connected(other);
  await checkReadOnly(other, 'desktop, second viewer after hand back');

  await local.close();
  await remoteBrowser.close();
  console.log(failed ? `${failed} checks failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);

  // ---------- Text selection on the phone ----------

  async function longPress(at, moves = []) {
    await touch('touchStart', at.x, at.y); await sleep(750);
    for (const to of moves) { await touch('touchMove', to.x, to.y); await sleep(40); }
    if (moves.length) await sleep(250);
    await touch('touchEnd'); await sleep(500);
  }
  // Drags the round part of a handle, which is below the text, so that its tip goes to a point.
  async function dragHandle(edge, to, steps = 10) {
    const tip = await handleTip(edge), grip = { x: tip.x + (edge === 'start' ? -10 : 10), y: tip.y + 12 };
    await touch('touchStart', grip.x, grip.y); await sleep(80);
    for (let i = 1; i <= steps; i++) { await touch('touchMove', grip.x + (to.x - tip.x) * i / steps, grip.y + (to.y - tip.y) * i / steps); await sleep(30); }
    await sleep(250);
  }
  // The tip of a handle, in pixels of the viewer page.
  function handleTip(edge) {
    return page.evaluate((id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x, y: r.y }; }, 'handle-' + edge);
  }
  // A handle itself has no size, only its drawing.
  function handleShows(edge) { return page.evaluate((id) => !document.getElementById(id).hidden, 'handle-' + edge); }
  async function clickMenu(action) { await page.tap(`#selection-menu [data-action="${action}"]`); await sleep(700); }
  async function menu() { return page.evaluate(() => (document.getElementById('selection-menu').hidden ? [] : [...document.querySelectorAll('#selection-menu button')].filter((b) => !b.hidden).map((b) => b.dataset.action))); }
  // The box of some letters of an element's text, for locate().
  function letters(id, from, to) { return `(() => { const r = document.createRange(), t = document.getElementById('${id}').firstChild; r.setStart(t, ${from}); r.setEnd(t, ${to}); return r.getBoundingClientRect().toJSON(); })()`; }

  // The viewer looks for changes of the selection once a second. Until then its handles stay, and
  // they can lie on the text that the next test presses.
  async function startOver() {
    await reset();
    await page.waitForFunction(() => ['handle-start', 'handle-end', 'selection-menu'].every((id) => document.getElementById(id).hidden));
    await sleep(500);
  }

  async function checkSelection() {
    const own = () => page.evaluate(() => navigator.clipboard.readText());
    const setOwn = (text) => page.evaluate((t) => navigator.clipboard.writeText(t), text);
    const near = (a, b, by = 2.5) => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

    await startOver();
    await longPress(await locate(page, letters('text', 13, 14)));
    events = await seen();
    check('selection: a long press selects the word, and lifting keeps it', await selection() === 'words', await selection());
    check('selection: without a click or a context menu', events.length === 0, events.map((e) => e.t));
    check('selection: both handles show', await handleShows('start') && await handleShows('end'));
    const first = await locate(page, letters('text', 11, 16), 0, 1), last = await locate(page, letters('text', 11, 16), 1, 1);
    const tips = [await handleTip('start'), await handleTip('end')];
    check('selection: the handles touch the ends of the word', near(tips[0], first) && near(tips[1], last), { tips, first: [first.x, first.y], last: [last.x, last.y] });
    check('selection: the menu offers what is possible', (await menu()).join() === 'copy,selectall', await menu());
    await shot('selection-word');

    const firstWords = await locate(page, letters('text', 11, 19), 1, 1);
    await dragHandle('end', firstWords);
    check('selection: dragging the end handle selects more, while dragging', await selection() === 'words in', await selection());
    check('selection: the menu is out of the way while dragging', (await menu()).length === 0);
    await shot('selection-dragging');
    await touch('touchEnd'); await sleep(500);
    check('selection: the handle snaps to the text and the menu returns', near(await handleTip('end'), firstWords) && (await menu()).length === 2, await handleTip('end'));
    await dragHandle('end', await locate(page, letters('text', 11, 14), 1, 1)); await touch('touchEnd'); await sleep(400);
    check('selection: and less again', await selection() === 'wor', await selection());
    await dragHandle('start', await locate(page, letters('text', 0, 1), 0, 1)); await touch('touchEnd'); await sleep(400);
    check('selection: dragging the start handle', await selection() === 'Selectable wor', await selection());
    await dragHandle('start', await locate(page, letters('text', 20, 21), 0, 1)); await touch('touchEnd'); await sleep(400);
    check('selection: the handles do not cross', await selection() !== '' && 'Selectable wor'.endsWith(await selection()), await selection());

    await dragHandle('start', await locate(page, letters('text', 11, 12), 0, 1)); await touch('touchEnd'); await sleep(400);
    const inside = await locate(page, letters('text', 12, 13));
    await page.touchscreen.tap(inside.x, inside.y); await sleep(400);
    check('selection: a tap on the selection puts the menu away', (await menu()).length === 0 && await selection() !== '' && (await seen('click')).length === 0);
    await page.touchscreen.tap(inside.x, inside.y); await sleep(400);
    check('selection: and the next one brings it back', (await menu()).length === 2);

    await swipe(190, 450, -60, { rest: 200 }); await sleep(1000);
    const moved = await locate(page, letters('text', 13, 14), 1, 1);
    check('selection: the handles follow when the page scrolls', await scrollY() > 10 && near(await handleTip('end'), moved), [await scrollY(), await handleTip('end'), moved.y]);
    await swipe(190, 500, -330, { rest: 200 }); await sleep(1000);
    check('selection: no handle outside the page', !await handleShows('end') && await selection() !== '');
    await remote.evaluate(() => scrollTo(0, 0)); await sleep(1500);

    await setOwn('');
    const wanted = await selection();
    await clickMenu('copy');
    check('selection: Copy puts the text on the clipboard of the phone', wanted !== '' && await own() === wanted, await own());
    check('selection: and keeps it selected', await selection() === wanted);

    const empty = await locate(page, '#more', 0.5, 0);
    await page.touchscreen.tap(empty.x, empty.y - 8); await sleep(900);
    check('selection: a tap outside clears everything', await selection() === '' && !await handleShows('start') && (await menu()).length === 0, await selection());

    await longPress(await locate(page, letters('text', 13, 14)));
    await clickMenu('selectall');
    check('selection: Select all selects the page', /Selectable[^]*Paragraph 149/.test(await selection()), (await selection()).length);
    await remote.evaluate(() => getSelection().removeAllRanges()); await sleep(1500);
    check('selection: the handles go when the page clears the selection', !await handleShows('start') && (await menu()).length === 0);

    // Press, hold and move on, without lifting.
    await startOver();
    const start = await locate(page, letters('text', 13, 14)), target = await locate(page, letters('text', 24, 25));
    await longPress(start, [1, 2, 3, 4, 5, 6].map((i) => ({ x: start.x + (target.x - start.x) * i / 6, y: start.y + (target.y - start.y) * i / 6 })));
    check('phone: long press then move selects text', /^words in the/.test(await selection()) && await handleShows('end'), await selection());
    await shot('mobile-long-press-drag');

    // A word that is partly bold.
    await startOver();
    await longPress(await locate(page, letters('split', 5, 6)));
    check('selection: a long press takes the whole word, also if part of it is bold', await selection() === 'hello', await selection());

    // Right to left: the word begins at its right end.
    await startOver();
    await longPress(await locate(page, letters('hebrew', 6, 7)));
    const rtl = [await locate(page, letters('hebrew', 5, 9), 1, 1), await locate(page, letters('hebrew', 5, 9), 0, 1)];
    check('selection: the handles of right-to-left text are at the right ends', await selection() === 'עולם' && near(await handleTip('start'), rtl[0]) && near(await handleTip('end'), rtl[1]), [await selection(), await handleTip('start'), await handleTip('end'), rtl.map((p) => p.x)]);
    await dragHandle('end', await locate(page, letters('hebrew', 12, 13), 0, 1)); await touch('touchEnd'); await sleep(400);
    check('selection: and dragging them works', await selection() === 'עולם טוב', await selection());

    // Text in a frame is left to the mouse.
    await startOver();
    const framed = await locate(page, '#inner', 0.06, 0.35);
    await longPress(framed, [1, 2, 3, 4, 5].map((i) => ({ x: framed.x + i * 20, y: framed.y })));
    const inFrame = await remote.evaluate(() => String(document.getElementById('inner').contentWindow.getSelection()));
    check('selection: in a frame, a long press and a move select with the mouse', inFrame.length > 3 && !await handleShows('end'), inFrame);
    await remote.evaluate(() => document.getElementById('inner').contentWindow.getSelection().removeAllRanges());

    // Fields
    await startOver();
    await remote.evaluate(() => { document.getElementById('field').value = 'alpha beta'; });
    const field = () => remote.evaluate(() => { const f = document.getElementById('field'); return { value: f.value, selected: f.value.slice(f.selectionStart, f.selectionEnd) }; });
    const fieldBox = await locate(page, '#field', 0.12);
    await longPress(fieldBox);
    check('selection: a word in a text field', (await field()).selected === 'alpha', await field());
    check('selection: the menu for a text field', (await menu()).join() === 'copy,cut,paste,selectall', await menu());
    await shot('selection-field');
    const tip = await handleTip('end');
    await dragHandle('end', { x: tip.x + 60, y: tip.y }); await touch('touchEnd'); await sleep(400);
    check('selection: dragging a handle in a text field', (await field()).selected.length > 6, await field());
    await dragHandle('end', tip); await touch('touchEnd'); await sleep(400);
    check('selection: and back', (await field()).selected === 'alpha', await field());
    await clickMenu('cut');
    check('selection: Cut takes the text out and puts it on the clipboard of the phone', (await field()).value === ' beta' && await own() === 'alpha', [await field(), await own()]);
    await setOwn('pasted "text" ');
    await longPress(await locate(page, '#field', 0.12));
    await clickMenu('paste');
    check('selection: Paste replaces the selected word', (await field()).value === ' pasted "text" ', await field());
    await longPress(await locate(page, '#field', 0.12));
    await clickMenu('selectall');
    check('selection: Select all in a text field', (await field()).selected === (await field()).value && (await field()).value !== '', await field());
    await remote.evaluate(() => { const f = document.getElementById('field'); f.value = ''; f.blur(); }); await sleep(300);
    await page.touchscreen.tap(20, 60); await sleep(700);
    await longPress(fieldBox);
    check('selection: an empty text field offers Paste', (await menu()).join() === 'paste,selectall', await menu());
    await page.context().clearPermissions();
    await page.evaluate(() => { navigator.clipboard.readText = async () => { throw new DOMException('denied', 'NotAllowedError'); }; });
    await clickMenu('paste');
    check('selection: without access to the clipboard, a box to paste into opens', await page.isVisible('#clipboard-sheet textarea'));
    await page.fill('#clipboard-sheet textarea', 'by hand'); await shot('selection-paste-sheet');
    await page.tap('#clipboard-sheet [value="insert"]'); await sleep(700);
    check('selection: and its text arrives', (await field()).value === 'by hand', await field());
    await page.evaluate(() => { delete navigator.clipboard.readText; });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

    const area = () => remote.evaluate(() => { const f = document.getElementById('area'); return f.value.slice(f.selectionStart, f.selectionEnd); });
    await longPress(await locate(page, '#area', 0.08, 0.72));
    check('selection: a word in the second line of a text area', await area() === 'second', await area());
    const areaBox = await locate(page, '#area', 0, 0.5), areaTip = await handleTip('start');
    check('selection: its handle is at the second line', areaTip.y > areaBox.y, [areaTip.y, areaBox.y]);

    await page.touchscreen.tap(20, 60); await sleep(700); // the handles hang over the editor
    await longPress(await locate(page, letters('editor', 10, 11)));
    check('selection: a word in an editor', await selection() === 'words' && (await menu()).join() === 'copy,cut,paste,selectall', [await selection(), await menu()]);
    await setOwn('new');
    await clickMenu('paste');
    check('selection: Paste into an editor', await remote.evaluate(() => document.getElementById('editor').textContent) === 'Editable new here');
    await remote.evaluate(() => { const f = document.getElementById('field'); f.type = 'password'; f.value = 'secret'; });
    await longPress(fieldBox);
    check('selection: a password cannot be copied', !(await menu()).includes('copy') && (await page.evaluate(async () => (await fetch('api/selection', { method: 'POST', body: '{"action":"copy"}' })).status)) === 409, await menu());
    await remote.evaluate(() => { document.getElementById('field').type = 'text'; });
    await page.touchscreen.tap(20, 60); await sleep(700);
  }

  // Text that the page does not allow to be selected, as on Notion's phone version. It once gave the
  // right-click menu of desktop Chrome instead of a selection.
  async function checkUnselectableText() {
    const own = () => page.evaluate(() => navigator.clipboard.readText());
    // Both are the page's own business again once nothing is selected.
    const asBefore = () => remote.evaluate(() => getComputedStyle(document.getElementById('token')).userSelect === 'none' && document.adoptedStyleSheets.length === 0);
    const begin = async () => { await remote.evaluate(() => document.documentElement.classList.add('notion-mobile')); await startOver(); };

    await begin();
    check('unselectable text: the page forbids selecting', await asBefore());
    await longPress(await locate(page, letters('token', 10, 11)));
    events = await seen();
    check('unselectable text: a long press selects the word', await selection() === 'token', await selection());
    check('unselectable text: without a click or a context menu', events.length === 0, events.map((e) => e.t + e.button));
    check('unselectable text: handles and menu show', await handleShows('start') && await handleShows('end') && (await menu()).join() === 'copy,selectall', await menu());
    await shot('selection-unselectable-text');
    await page.evaluate(() => navigator.clipboard.writeText(''));
    if ((await menu()).includes('copy')) await clickMenu('copy');
    check('unselectable text: Copy puts it on the clipboard of the phone', await own() === 'token', await own());
    if (await handleShows('end')) {
      await dragHandle('end', await locate(page, letters('token', 18, 30), 1, 1)); await touch('touchEnd'); await sleep(400);
      check('unselectable text: dragging the end handle selects more', await selection() === 'token to authenticate', await selection());
      await dragHandle('end', await locate(page, letters('secret', 0, 4), 1, 1)); await touch('touchEnd'); await sleep(400);
      check('unselectable text: also into the next paragraph', /^token to authenticate API requests\s+Keep$/.test(await selection()), await selection());
      await dragHandle('start', await locate(page, letters('token', 0, 1), 0, 1)); await touch('touchEnd'); await sleep(400);
      check('unselectable text: dragging the start handle', /^Use this token [^]*Keep$/.test(await selection()), await selection());
    } else check('unselectable text: there are handles to drag', false);
    const blank = await locate(page, '#blank');
    await page.touchscreen.tap(blank.x, blank.y); await sleep(900);
    check('unselectable text: a tap elsewhere clears the selection', await selection() === '' && !await handleShows('start'), await selection());
    check('unselectable text: and the rule of the page applies again', await asBefore());

    await begin();
    const from = await locate(page, letters('token', 10, 11)), to = await locate(page, letters('token', 35, 36));
    await longPress(from, [1, 2, 3, 4, 5].map((i) => ({ x: from.x + (to.x - from.x) * i / 5, y: from.y + (to.y - from.y) * i / 5 })));
    check('unselectable text: long press then move extends the selection', /^token to authenticate API/.test(await selection()), await selection());
    const nothing = await locate(page, '#blank');
    await longPress(nothing);
    check('unselectable text: a long press on nothing keeps the selection and its handles', /^token/.test(await selection()) && await handleShows('start'), await selection());
    await remote.evaluate(() => getSelection().removeAllRanges()); await sleep(300);
    check('unselectable text: the rule also returns when the page clears the selection', await asBefore());

    await begin();
    await longPress(await locate(page, letters('note', 1, 2)));
    check('unselectable text: an editor on such a page offers everything', await selection() === 'Notes' && (await menu()).join() === 'copy,cut,paste,selectall', [await selection(), await menu()]);
    await remote.evaluate(() => { document.activeElement.blur(); document.documentElement.classList.remove('notion-mobile'); });
    await startOver();
  }

  // Whatever the finger is on, and whatever goes wrong, a long press is never a right click.
  async function checkNoDesktopMenu() {
    await remote.evaluate(() => {
      document.documentElement.classList.add('notion-mobile');
      for (const t of ['mousedown', 'contextmenu']) document.getElementById('inner').contentWindow.addEventListener(t, (e) => seen.push({ t, button: e.button, target: 'in the frame' }), true);
    });
    const pressIsHarmless = async (what, at) => {
      await longPress(at); await sleep(300);
      events = await seen();
      check(`no desktop menu: long press on ${what}`, events.length === 0 && (await menu()).length === 0, [events.map((e) => e.t + e.button), await menu()]);
    };
    for (const [what, where] of [['a link', '#more-link'], ['a button', '#push'], ['a picture', '#picture'], ['empty space', '#blank'], ['a frame', '#inner']]) {
      await startOver();
      if (what === 'a frame') { await remote.evaluate(() => document.documentElement.classList.remove('notion-mobile')); await sleep(300); }
      await pressIsHarmless(what, where === '#inner' ? await locate(page, where, 0.06, 0.35) : await locate(page, where));
    }
    await startOver();
    await page.route('**/api/selection', (route) => route.fulfill({ status: 504, contentType: 'application/json', body: '{"error":"the page does not answer"}' }));
    await pressIsHarmless('text while the page does not answer', await locate(page, letters('text', 13, 14)));
    await page.unroute('**/api/selection');
    // Something like a notice or a turned phone hides the overlay while the finger is still down.
    await startOver();
    const at = await locate(page, letters('text', 13, 14));
    await touch('touchStart', at.x, at.y); await sleep(750);
    await page.evaluate(() => dispatchEvent(new Event('resize'))); await sleep(100);
    await touch('touchEnd'); await sleep(600);
    events = await seen();
    check('no desktop menu: an interrupted long press', events.length === 0, events.map((e) => e.t + e.button));
    // An open menu would swallow all input, and the checks above would see nothing for that reason.
    await startOver();
    const button = await locate(page, '#button');
    await page.touchscreen.tap(button.x, button.y); await sleep(500);
    check('no desktop menu: control experiment, a tap still arrives', (await seen('click')).length === 1, (await seen()).map((e) => e.t));
    await startOver();
  }

  // ---------- Phone layout ----------

  async function checkLayout() {
    const PHONE_DEVICE = '412 1.31 coarse 5 mobile Android';
    check('layout: the remote page sees a phone', await device() === PHONE_DEVICE, await device());
    check('layout: loaded again by itself even with an agent connected', await remote.evaluate(() => 'ontouchstart' in window));
    check('layout: the button reads Mobile, never Reload', await page.textContent('#layout-text') === 'Mobile', await page.textContent('#layout-text'));
    await page.tap('#layout'); await sleep(1500);
    check('layout: the button switches to the desktop', /^540 1\.00 fine 0 desktop Linux$/.test(await device()) && await remote.evaluate(() => !('ontouchstart' in window)) && await page.textContent('#layout-text') === 'Desktop', await device());
    await shot('layout-desktop');
    await reset(); await sleep(400);
    await longPress(await locate(page, letters('text', 13, 14)));
    const end = await locate(page, letters('text', 11, 16), 1, 1), tip = await handleTip('end');
    check('layout: selecting works on the desktop layout too', await selection() === 'words' && Math.abs(tip.x - end.x) < 2.5 && Math.abs(tip.y - end.y) < 2.5, [await selection(), tip, end.x, end.y]);
    await page.reload(); await connected(page);
    check('layout: the choice outlives a reload of the viewer', /desktop/.test(await device()), await device());
    await page.tap('#layout'); await sleep(1500);
    check('layout: and back to the phone', await device() === PHONE_DEVICE && await page.textContent('#layout-text') === 'Mobile', await device());
    await shot('layout-mobile');

    await remote.evaluate(() => { window.isSame = true; });
    const second = await remoteContext.newPage();
    const deviceOf = (p) => p.evaluate(() => innerWidth + (navigator.userAgentData?.mobile ? ' mobile' : ' desktop') + navigator.maxTouchPoints);
    await second.goto('file://' + pageFile); await sleep(1200);
    check('layout: a new tab is a phone, from its first document', /^412 .*5$/.test(await deviceOf(second)) && await second.evaluate(() => 'ontouchstart' in window), await deviceOf(second));
    check('layout: the tab behind it is not any more', /^540 .*0$/.test(await deviceOf(remote)), await deviceOf(remote));
    // A page that was not made for phones: Chrome lays it out 980 px wide and shows it smaller.
    const plainFile = path.join(path.dirname(pageFile), 'plain.html');
    fs.writeFileSync(plainFile, '<!doctype html><title>Plain</title><p style="font:40px sans-serif">Large words on a page without a viewport tag</p>');
    await second.goto('file://' + plainFile); await sleep(1000);
    const wide = await second.evaluate(() => {
      const r = document.createRange(), t = document.querySelector('p').firstChild; r.setStart(t, 6); r.setEnd(t, 11);
      const b = r.getBoundingClientRect(), v = visualViewport;
      return { width: innerWidth, x: (b.x + b.width / 2 - v.offsetLeft) / v.width, right: (b.right - v.offsetLeft) / v.width, y: (b.y + b.height / 2 - v.offsetTop) / v.height, bottom: (b.bottom - v.offsetTop) / v.height };
    });
    const screenBox = await locate(page, '#field'), tall = 776 / 863; // the share of the window below the toolbar
    const place = (x, y) => ({ x: x * screenBox.w * screenBox.scale, y: (screenBox.h - screenBox.h * tall * (1 - y)) * screenBox.scale });
    await longPress(place(wide.x, wide.y));
    const wideTip = await handleTip('end'), wideEnd = place(wide.right, wide.bottom);
    check('selection: works on a page that is shown smaller', await second.evaluate(() => String(getSelection())) === 'words' && Math.hypot(wideTip.x - wideEnd.x, wideTip.y - wideEnd.y) < 5, { wide, wideTip, wideEnd });
    await shot('selection-page-without-viewport');

    await remote.bringToFront(); await sleep(1200);
    check('layout: it follows back to the first tab', await device() === PHONE_DEVICE && /^540 .*0$/.test(await deviceOf(second)), [await device(), await deviceOf(second)]);
    check('layout: switching to the tab of an agent does not load it again', await remote.evaluate(() => window.isSame === true));
    await second.close(); await sleep(800);
    check('layout: closing another tab changes nothing', await device() === PHONE_DEVICE);

    await page.setViewportSize({ width: 673, height: 384 }); await sleep(4500); await connected(page);
    const landscape = await device();
    check('layout: turning the phone gives a wider page at the same size of text', /^7[12]\d 1\.31 coarse/.test(landscape), landscape);
    await page.setViewportSize(phone.viewport); await sleep(4500); await connected(page);
    check('layout: and turning it back', await device() === PHONE_DEVICE, await device());
    await reset();
  }

  // Presses the button over a raw connection and leaves it down.
  async function rawHold(page, x, y) {
    await page.evaluate(([x, y]) => new Promise((resolve) => {
      const ws = window.heldConnection = new WebSocket(`ws://${location.host}/websockify`, 'binary');
      const u16 = (n) => [(n >> 8) & 255, n & 255];
      let started = false;
      ws.onmessage = () => {
        if (started) return; started = true;
        ws.send(new TextEncoder().encode('RFB 003.008\n')); ws.send(new Uint8Array([1])); ws.send(new Uint8Array([1]));
        setTimeout(() => { for (const m of [0, 1]) ws.send(new Uint8Array([5, 0, m, ...u16(x), ...u16(y), 0, 0, 0, 0])); setTimeout(resolve, 500); }, 500);
      };
    }), [x, y]);
  }
}

// The phone layout while no agent is connected to Chrome, which is when pages may be loaded again by
// themselves. Reads the remote page over short connections of its own.
async function checkLayoutWithoutAgents(local) {
  const requests = [];
  const site = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') requests.push(`${req.method} ${req.url} ${/Android/.test(req.headers['user-agent']) ? 'phone' : 'desktop'}`);
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>site</title><form method="post" action="/order#part"><input id="name" name="name"><select id="size"><option>S<option>M</select><button id="order">Order</button></form><div id="note" contenteditable></div><a id="new" target="_blank" href="/new-tab">New tab</a>');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const address = `http://127.0.0.1:${site.address().port}`;
  const devtools = async (path, options) => (await fetch(`http://127.0.0.1:${CDP}${path}`, options)).json();
  const evaluate = async (tab, expression) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const reply = new Promise((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(e.data)); });
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, userGesture: true } }));
    const { result } = await reply;
    ws.close();
    return result.result.value;
  };
  const isPhone = (tab) => evaluate(tab, "[innerWidth < 500, navigator.maxTouchPoints, navigator.userAgentData.mobile, /Android/.test(navigator.userAgent), matchMedia('(pointer: coarse)').matches, 'ontouchstart' in window].join()");
  const YES = 'true,5,true,true,true,true';
  const openTab = async (url) => { const tab = await devtools('/json/new?' + encodeURIComponent(url), { method: 'PUT' }); await sleep(1000); return tab; };
  const closeTab = async (tab) => { await fetch(`http://127.0.0.1:${CDP}/json/close/${tab.id}`); await sleep(400); };
  const connectPhone = async () => {
    const page = await (await local.newContext({ viewport: { width: 384, height: 673 }, deviceScaleFactor: 2.8125, isMobile: true, hasTouch: true, userAgent: ANDROID })).newPage();
    await page.goto(VIEWER);
    await page.waitForSelector('body[data-connection="connected"]', { timeout: 20000 });
    await sleep(3000);
    return page;
  };
  const gone = async (page) => { await page.context().close(); await sleep(6500); };

  let tab = await openTab(address + '/page');
  let page = await connectPhone();
  check('phone connects: the site gets a visit from a phone', requests.join() === 'GET /page desktop,GET /page phone', requests);
  check('phone connects: every sign says phone', await isPhone(tab) === YES, await isPhone(tab));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layout-read-only.png') });
  requests.length = 0;
  await evaluate(tab, "document.getElementById('new').click()"); await sleep(1500);
  check('a link that opens a new tab is loaded once, as a phone', requests.join() === 'GET /new-tab phone', requests);
  await closeTab((await devtools('/json/list')).find((t) => t.url.endsWith('/new-tab')));
  requests.length = 0;
  await gone(page);
  check('phone leaves: a desktop again, without loading the page', /^(true|false),0,false,false,false/.test(await isPhone(tab)) && requests.length === 0, [await isPhone(tab), requests]);
  await closeTab(tab);

  tab = await openTab(address + '/form');
  await evaluate(tab, "document.getElementById('order').click()"); await sleep(800);
  requests.length = 0;
  page = await connectPhone();
  check('a form is never sent again', requests.join() === 'GET /order phone' && await evaluate(tab, 'location.hash') === '#part', requests);
  await gone(page);
  await closeTab(tab);

  tab = await openTab(address + '/filled');
  await evaluate(tab, "document.getElementById('name').value = 'half a form'");
  requests.length = 0;
  page = await connectPhone();
  check('a page with a filled-in form is loaded again, as a phone', requests.join() === 'GET /filled phone', requests);
  check('a filled-in form loads as a phone document', await evaluate(tab, "'ontouchstart' in window") === true && (await isPhone(tab)).startsWith('true,5,true'), await isPhone(tab));
  check('the layout button reads Mobile, never Reload', await page.textContent('#layout-text') === 'Mobile', await page.textContent('#layout-text'));
  check('a view-only connect still gets the phone layout', (await isPhone(tab)).startsWith('true,5,true'), await isPhone(tab));
  const forbidden = await page.evaluate(async () => {
    const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    return [await post('api/layout', { layout: 'mobile', width: 412 }), await post('api/layout', { layout: 'desktop' }), await post('api/selection', { action: 'word', x: 10, y: 10 })];
  });
  check('view-only still cannot send layout or selection input', forbidden.every((s) => s === 403), forbidden);
  await gone(page);
  requests.length = 0;
  const desktopViewer = await (await local.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await desktopViewer.goto(VIEWER);
  await desktopViewer.waitForSelector('body[data-connection="connected"]', { timeout: 20000 });
  await sleep(3000);
  check('a desktop connecting afterwards loads the desktop layout', requests.join() === 'GET /filled desktop' && await isPhone(tab) === 'false,0,false,false,false,false', [requests, await isPhone(tab)]);
  await desktopViewer.context().close();
  await sleep(6500);
  // A phone viewer stays connected through the proxy restart below.
  page = await connectPhone();

  // A proxy that dies cannot leave the tab a phone.
  const proxy = execFileSync('pgrep', ['-f', `ai-browser-proxy --port=${PORT}$`]).toString().trim().split('\n');
  for (const pid of proxy) process.kill(Number(pid), 'SIGKILL');
  await sleep(1000);
  check('the proxy is killed: a desktop again', /^(true|false),0,false,false,false/.test(await isPhone(tab)), await isPhone(tab));
  execFileSync(path.resolve(__dirname, '../../files/ai-browser/ai-browser-start'), { stdio: 'ignore' });
  await page.waitForSelector('body[data-connection="connected"]', { timeout: 30000 }); await sleep(2500);
  check('the proxy is back: the phone reconnects and it is a phone again', (await isPhone(tab)).startsWith('true,5,true'), await isPhone(tab));
  await gone(page);
  await closeTab(tab);

  // Work that is not text in a form field.
  for (const [what, edit] of [
    ['a choice in a list', "document.getElementById('size').selectedIndex = 1"],
    ['text in an editor that has lost the focus', "document.getElementById('note').focus(); document.execCommand('insertText', false, 'typed'); document.activeElement.blur()"],
  ]) {
    tab = await openTab(address + '/work');
    await evaluate(tab, edit);
    requests.length = 0;
    page = await connectPhone();
    check(`a page with ${what} is loaded again, as a phone`, requests.join() === 'GET /work phone', requests);
    await gone(page);
    await closeTab(tab);
  }

  // Notion and many other apps keep beforeunload handlers on every page, which do not object to leaving.
  // userGesture in evaluate() counts as using the page, without which Chrome never asks "Leave site?".
  tab = await openTab(address + '/app');
  await evaluate(tab, "window.onbeforeunload = () => {}; window.addEventListener('beforeunload', () => {}); 0");
  check('beforeunload handlers: the page starts as a desktop document', await evaluate(tab, "'ontouchstart' in window") === false);
  requests.length = 0;
  page = await connectPhone();
  check('beforeunload handlers: the phone is in Read only', await page.getAttribute('body', 'data-mode') === 'viewonly');
  check('beforeunload handlers: the page is loaded again, as a phone', requests.join() === 'GET /app phone', requests);
  check('beforeunload handlers: it is a phone document', await evaluate(tab, "'ontouchstart' in window") === true && await isPhone(tab) === YES, await isPhone(tab));
  check('beforeunload handlers: the button reads Mobile', await page.textContent('#layout-text') === 'Mobile', await page.textContent('#layout-text'));
  await gone(page);
  await closeTab(tab);

  // A page that does object keeps its unsaved work, and the dialog does not stay open.
  tab = await openTab(address + '/unsaved');
  await evaluate(tab, "window.addEventListener('beforeunload', (e) => { window.asked = (window.asked || 0) + 1; e.preventDefault(); }); window.unsaved = 'work'; 0");
  requests.length = 0;
  page = await connectPhone();
  check('unsaved work: the page is asked once, stays, and goes on', await evaluate(tab, '[window.unsaved, window.asked].join()') === 'work,1' && requests.length === 0, requests);
  await gone(page);
  await closeTab(tab);
  site.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
