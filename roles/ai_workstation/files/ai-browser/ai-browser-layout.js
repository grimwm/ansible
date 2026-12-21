// Shows the AI browser as a phone while someone watches from a phone, and as a desktop otherwise.
// Loaded by ai-browser-proxy.
//
// A narrow window is not enough: many sites ask what the device is. This uses the device emulation
// of Chrome's DevTools, for the tab that is showing only: the width, density and touch screen of a
// phone and the user agent of Chrome on Android. It ends when a desktop viewer connects, when the
// phone leaves, and by itself when the proxy stops (see ai-browser-chrome.js).
'use strict';

const TICK_MS = 400; // how often to look for another tab or window size
const DEADLINE_MS = 4000; // for the toggle; a hand back waits for it
const PATIENCE_MS = 1000; // how long the toggle lets a page finish loading before it replaces it
const FRESH_MS = 10000; // a tab first seen less than this long ago may still be on its first load

// Also tells how the page was loaded: a document has ontouchstart exactly if it was created for a
// touch screen. ready tells whether its first load has finished.
const PROBE = `({ web: /^(https?|file):$/.test(location.protocol), phone: 'ontouchstart' in window, ready: document.readyState })`;

// What a viewer asks for, from the address of its connection or a request: { layout, width }, where
// width is the page width a phone should have. Returns null if it makes no sense.
function parseLayout(wanted) {
  const layout = wanted?.layout, width = Number(wanted?.width || 0);
  if (layout === 'desktop') return { layout, width: 0 };
  if (layout !== 'mobile' || !Number.isInteger(width) || width < 240 || width > 2000) return null;
  return { layout, width };
}

class ViewerLayout {
  // deps:
  //   chrome       a Chrome (ai-browser-chrome.js)
  //   inControl()  whether someone has taken over
  //   log(message)
  //   graceMs      how long a viewer may be away before its layout ends; hand back and a weak
  //                network disconnect it for a moment
  //   newTabMs     how long a new tab may take to show
  constructor({ chrome, inControl, log, graceMs = 5000, newTabMs = 1000 }) {
    Object.assign(this, { chrome, inControl, log, graceMs, newTabMs, deadlineMs: DEADLINE_MS });
    this.viewers = []; // what each connected viewer wants; the one that connected last decides
    this.wanted = null;
    this.graceTimer = null;
    this.applied = null; // { id, width, scale }: the tab that is showing and is a phone
    this.emulated = new Map(); // session -> since when it is a phone: that tab, and new ones
    this.shown = null; // the session of the tab that showed last
    this.lastPage = null;
    this.arrived = false; // a viewer connected and the layout it wants has not been applied yet
    this.loading = null; // a promise while the page is being loaded again
    this.stale = false; // the page was loaded for the other layout
    this.pending = null; // a tab that probed stale once and is confirmed on the next tick
    this.refused = null; // a tab that refused to leave (beforeunload): retried on a new trigger only
    this.firstSeen = new Map(); // tab id -> when it was first the showing tab
    this.queue = Promise.resolve();
    this.trouble = '';
    chrome.onNewPage = (session) => this._setUpNewPage(session);
  }

  // For the viewer page. scale: screen pixels per pixel of the remote page.
  get state() {
    return { layout: this.wanted?.layout || 'desktop', scale: this.applied?.scale || 1, stale: this.stale && !this.loading };
  }

  get hasViewer() { return this.viewers.length > 0; }

  // A viewer connected. Returns the function to call when it disconnects.
  join(wanted) {
    const viewer = { ...wanted };
    this.viewers.push(viewer);
    this.arrived = true;
    clearTimeout(this.graceTimer);
    this._choose();
    return () => {
      if (!this.viewers.includes(viewer)) return;
      this.viewers = this.viewers.filter((v) => v !== viewer);
      clearTimeout(this.graceTimer);
      this.graceTimer = setTimeout(() => this._choose(), this.graceMs).unref();
    };
  }

  // The toggle: changes what the last viewer wants, and loads the page again if it was loaded for the
  // other layout. If that fails, the viewer keeps showing the layout from before, so that stays.
  async set(wanted) {
    const viewer = this.viewers.at(-1);
    if (!viewer) throw new Error('no viewer is connected');
    const before = { ...viewer };
    Object.assign(viewer, wanted);
    this.wanted = viewer;
    const deadline = Date.now() + this.deadlineMs;
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('the page does not answer')), this.deadlineMs); });
    try {
      await Promise.race([this._run(() => this._sync({ deadline })), late]);
    } catch (e) {
      Object.assign(viewer, before);
      this._tryToSync();
      throw e;
    } finally { clearTimeout(timer); }
  }

  // Follows the tab that is showing. To be called regularly.
  tick() {
    if (this.wanted?.layout !== 'mobile' && !this.arrived) return Promise.resolve();
    this.ticking ||= this._tryToSync().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  settled() { return this.queue; }

  _run(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  // Chrome may be starting or gone. Watching works without it, so this only notes it, once.
  _tryToSync() {
    return this._run(() => this._sync()).then(() => { this.trouble = ''; }, (e) => {
      if (e.message !== this.trouble) this.log('layout: ' + e.message);
      this.trouble = e.message;
    });
  }

  _choose() {
    const next = this.viewers.at(-1) || null;
    if (next === this.wanted && !this.arrived) return;
    this.wanted = next;
    this._tryToSync();
  }

  // deadline: the toggle was used, and the page has to be told to load before that time.
  async _sync({ deadline = 0 } = {}) {
    const { wanted } = this;
    const arrived = this.arrived;
    this.arrived = false; // a viewer that connects from here on is for the next time
    if (!wanted) { this._disconnect(); return; }
    try {
      await this._apply(wanted, arrived, deadline);
    } catch (e) {
      this.arrived ||= arrived;
      throw e;
    }
  }

  // Ends the emulation of every tab.
  _disconnect() {
    this.chrome.close();
    this.applied = null;
    this.emulated.clear();
    this.lastPage = null;
    this.stale = false;
    this.pending = null;
    this.refused = null;
    this.firstSeen.clear();
  }

  async _apply(wanted, arrived, deadline) {
    const { chrome } = this;
    const mobile = wanted.layout === 'mobile';
    // Connecting anew tells whether an agent has started to use a page since the last time.
    const changes = arrived && (!chrome.isOpen || mobile !== !!this.applied);
    if (changes || !chrome.isOpen) {
      const { lastPage } = this;
      this._disconnect();
      if (!arrived) this.lastPage = lastPage; // the connection was lost
    }
    await chrome.open();
    let page = await chrome.activePage();
    await this._restore(mobile ? page?.session : null, mobile);
    if (!page) { this.applied = null; this.arrived ||= arrived; return; }
    if (!this.firstSeen.has(page.id)) {
      this.firstSeen.set(page.id, Date.now());
      if (this.firstSeen.size > 500) this.firstSeen.delete(this.firstSeen.keys().next().value);
    }
    await this._show(page, wanted);
    if (this.loading) { // what the page says now is about to change
      if (!deadline) return;
      await Promise.race([this.loading, new Promise((r) => { setTimeout(r, PATIENCE_MS); })]);
    }
    const switched = this.lastPage !== null && this.lastPage !== page.id;
    this.lastPage = page.id;

    const { result } = await chrome.send(page.session, 'Runtime.evaluate', { expression: PROBE, returnByValue: true });
    const { web, phone, ready } = result.value || {};
    this.stale = !!web && phone !== mobile;
    if (!this.stale) { this.pending = null; return; }
    // Sites choose their layout while loading. William's rule: the tab that is showing always
    // loads for the connecting device's layout (phone -> mobile, desktop -> desktop), including
    // pages with filled-in form fields and tabs another program is connected to. The toggle and
    // a new connection load it again at once. Anything else first confirms on the next tick that
    // the tab is still stale: a tab that has just been switched to or navigated may probe stale
    // while its new document is still being set up, and loading it then would load it twice.
    // A page that refused to leave (see beforeunload in _load) is retried on the next
    // connection, tab switch or toggle instead of in a tight loop, while a failed sync keeps its
    // arrival flag and is retried anyway.
    if (deadline || arrived) {
      this.pending = null;
      this.refused = null;
      await this._load(page.session, deadline, page.id);
      return;
    }
    if (switched) {
      this.refused = null;
      this.pending = page.id;
      return;
    }
    if (this.refused === page.id) return;
    if (this.pending === page.id) {
      // A tab that may still be on its first load is never loaded again: its request already
      // went out for the new layout, and loading it again could spend a link that works only
      // once. First load means one history entry, seen recently, and not finished loading; a
      // tab first seen longer ago has settled, so a single history entry there is just a tab
      // that never navigated on, and it loads like any other stale one.
      const { entries } = await chrome.send(page.session, 'Page.getNavigationHistory');
      const fresh = (entries || []).length <= 1
        && (Date.now() - this.firstSeen.get(page.id) < FRESH_MS || ready !== 'complete');
      if (!fresh) await this._load(page.session, deadline, page.id);
    } else this.pending = page.id;
  }

  // Gives the tab that is showing the layout.
  async _show(page, { layout, width }) {
    if (layout !== 'mobile') { this.applied = null; return; }
    const scale = page.window.width / width, { applied } = this;
    if (applied?.id === page.id && applied.scale === scale && applied.width === width) return;
    await this._emulate(page.session, width, scale);
    this.applied = { id: page.id, width, scale };
    this.shown = page.session;
  }

  // Sends all three at once; see onNewPage in ai-browser-chrome.js.
  _emulate(session, width, scale) {
    const send = (method, params) => this.chrome.send(session, method, params);
    if (!this.emulated.has(session)) this.emulated.set(session, Date.now());
    return Promise.all([
      send('Emulation.setDeviceMetricsOverride', {
        // Height 0: as high as the window leaves room for. Chrome keeps that up to date, also when
        // the phone's keyboard makes the window shorter.
        width, height: 0, mobile: true, scale, deviceScaleFactor: scale,
      }),
      send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }),
      send('Emulation.setUserAgentOverride', {
        // What Chrome on Android really sends: it no longer names the phone or the Android version.
        userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${this.chrome.majorVersion}.0.0.0 Mobile Safari/537.36`,
        platform: 'Linux armv81',
        userAgentMetadata: { platform: 'Android', platformVersion: '15.0.0', architecture: '', model: 'Pixel 9', mobile: true },
      }),
    ]);
  }

  // Turns the tabs back that are phones, except one. A new tab gets a moment to show first.
  async _restore(except, waitForNewTabs) {
    const sessions = [...this.emulated].filter(([session, since]) => session !== except
      && !(waitForNewTabs && Date.now() - since < this.newTabMs && session !== this.shown)).map(([session]) => session);
    for (const session of sessions) this.emulated.delete(session);
    // A tab may have been closed, so failing is normal.
    await Promise.allSettled(sessions.flatMap((session) => [
      this.chrome.send(session, 'Emulation.clearDeviceMetricsOverride'),
      this.chrome.send(session, 'Emulation.setTouchEmulationEnabled', { enabled: false }),
      this.chrome.send(session, 'Emulation.setUserAgentOverride', { userAgent: '' }),
    ]));
  }

  // Not part of the queue: the new tab waits for this, and the queue could be waiting for the tab.
  async _setUpNewPage(session) {
    const { wanted, applied } = this;
    if (wanted?.layout === 'mobile') await this._emulate(session, wanted.width, applied?.scale || 1);
  }

  // Loads the page again with a GET. DevTools' reload, and location.reload(), would silently send a
  // form a second time if the page is the answer to one. location.replace() with a "#" would only
  // scroll, so that part is put back as the new document starts.
  // Returns when the page has been told to; this.loading is the rest. The page stays stale until it
  // has loaded: it may refuse to leave.
  async _load(session, deadline, pageId) {
    const { chrome } = this;
    const until = deadline || Date.now() + DEADLINE_MS;
    const send = (method, params) => {
      if (Date.now() > until) throw new Error('the page does not answer');
      return chrome.send(session, method, params);
    };
    await send('Page.enable');
    const { result } = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    const url = String(result.value || ''), base = url.split('#')[0];
    let script = null;
    if (url !== base) {
      const source = `if (top === self && location.href === ${JSON.stringify(base)}) history.replaceState(null, '', ${JSON.stringify(url)});`;
      script = (await send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier;
    }
    const loaded = chrome.waitFor(session, 'Page.domContentEventFired', 5000);
    // A page with unsaved work may ask "Leave site?". If nobody asked for the load, the answer is to
    // stay, and _apply tries again on the next connection, tab switch or toggle. With the toggle,
    // the person answers on the screen. There is no way to tell beforehand whether a page will ask:
    // apps such as Notion keep beforeunload handlers on every page and only sometimes object, so
    // looking for handlers would leave them in the wrong layout for good.
    const asked = deadline ? new Promise(() => {}) : chrome.waitFor(session, 'Page.javascriptDialogOpening', 5000);
    const finish = async () => {
      const dialog = await Promise.race([loaded.then((event) => { if (event) this.stale = false; }), asked]);
      if (dialog?.type === 'beforeunload') {
        await chrome.send(session, 'Page.handleJavaScriptDialog', { accept: false });
        this.refused = pageId;
      }
      if (script) await chrome.send(session, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: script });
    };
    // A page that hangs reads this when it wakes up, which may be too late.
    const mayLoad = `Date.now() < ${until}`;
    try {
      await send('Runtime.evaluate', { expression: `setTimeout(() => { if (${mayLoad}) location.replace(location.href.split("#")[0]); }, 0), 0` });
    } catch (e) {
      if (script) chrome.send(session, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: script }).catch(() => {});
      throw e;
    }
    const loading = finish().catch((e) => this.log('loading again: ' + e.message)).finally(() => { if (this.loading === loading) this.loading = null; });
    this.loading = loading;
  }
}

module.exports = { ViewerLayout, parseLayout, TICK_MS };
