// The proxy's connection to the AI browser's Chrome over DevTools (CDP): which tab is showing, and
// messages to it. Used by ai-browser-layout.js and ai-browser-selection.js.
//
// There is one WebSocket, to the browser, with a session for every tab on top. Chrome undoes
// everything a session emulates when its connection ends. So a proxy that stops or crashes cannot
// leave a tab looking like a phone.
'use strict';

const TIMEOUT_MS = 3000;

class Chrome {
  // port: Chrome's DevTools port. The other options replace the network in tests.
  constructor({ port, connect, fetchJson, timeoutMs = TIMEOUT_MS } = {}) {
    this.connect = connect || ((url) => new WebSocket(url));
    this.fetchJson = fetchJson || (async (path) =>
      (await fetch('http://127.0.0.1:' + port + path, { signal: AbortSignal.timeout(timeoutMs) })).json());
    this.timeoutMs = timeoutMs;
    this.onNewPage = null; // async (session): sets up a new tab that has not loaded anything; must send everything at once
    this.majorVersion = '';
    this.attempt = 0; // counts connections, so that one that was given up cannot disturb the next
    this._reset();
  }

  get isOpen() { return this.socket !== null && !this.opening; }

  // Connects and attaches to every tab. Does nothing while connected.
  open() {
    if (this.isOpen) return Promise.resolve();
    if (!this.opening) {
      const { attempt } = this;
      this.opening = this._open(attempt).then(
        () => { this.opening = null; },
        (e) => { if (attempt === this.attempt) this.close(); throw e; },
      );
    }
    return this.opening;
  }

  close() {
    const { socket, pending } = this;
    this._reset();
    for (const { reject } of pending.values()) reject(new Error('the connection to Chrome ended'));
    if (socket) { socket.onclose = socket.onmessage = socket.onerror = null; socket.close(); }
  }

  // Sends one message. session: from activePage(), or null for the browser itself.
  send(session, method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socket) { reject(new Error('no connection to Chrome')); return; }
      const id = ++this.lastId;
      const { pending } = this;
      const done = (settle) => (value) => { clearTimeout(timer); pending.delete(id); settle(value); };
      const timer = setTimeout(() => pending.get(id).reject(new Error(method + ': Chrome did not answer')), this.timeoutMs);
      pending.set(id, { resolve: done(resolve), reject: done(reject), method });
      this.socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    });
  }

  // Waits for an event of a session, or until ms have passed. Returns its parameters, or null.
  waitFor(session, method, ms) {
    return new Promise((resolve) => {
      const finish = (params) => { clearTimeout(timer); this.waiting.delete(entry); resolve(params); };
      const entry = { session, method, finish };
      const timer = setTimeout(() => finish(null), ms);
      this.waiting.add(entry);
    });
  }

  // The tab that is showing, or null:
  //   id, session   the page and the session to reach it with
  //   window        where its window is on the screen
  //   shared        another program, such as an agent, was connected to it when open() ran
  async activePage() {
    const [recent, { targetInfos }] = await Promise.all([
      this.fetchJson('/json/list'), // the tab used last comes first
      this.send(null, 'Target.getTargets', { filter: [{ type: 'tab' }] }),
    ]);
    const showing = new Set(targetInfos.filter((t) => t.embedderData?.tabActive).map((t) => this._pageOf(t.targetId)?.id));
    const pages = recent.filter((t) => t.type === 'page');
    const { id } = pages.find((t) => showing.has(t.id)) || (showing.size ? {} : pages[0] || {});
    const page = [...this.tabs.values()].flatMap((tab) => [...tab.pages.values()]).find((p) => p.id === id);
    if (!page) return null;
    const { bounds } = await this.send(null, 'Browser.getWindowForTarget', { targetId: page.id });
    const { left = 0, top = 0, width, height } = bounds;
    return { id: page.id, session: page.session, window: { left, top, width, height }, shared: this.shared.has(page.id) };
  }

  _reset() {
    this.attempt++;
    this.socket = null;
    this.opening = null;
    this.lastId = 0;
    this.pending = new Map(); // message id -> { resolve, reject }
    this.waiting = new Set(); // see waitFor
    this.tabs = new Map(); // tab target id -> { session, pages: Map(session -> { id, session, hidden }) }
    this.attaching = new Set(); // promises of tabs being set up
    this.shared = new Set(); // ids of pages that others were connected to before
  }

  async _open(attempt) {
    const check = () => { if (attempt !== this.attempt) throw new Error('the connection to Chrome was given up'); };
    const version = await this.fetchJson('/json/version');
    check();
    this.majorVersion = /\/(\d+)/.exec(version.Browser)[1];
    const socket = this.socket = this.connect(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome did not accept the connection')), this.timeoutMs);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
      socket.onerror = () => { clearTimeout(timer); reject(new Error('Chrome refused the connection')); };
    });
    check();
    const lost = () => { if (this.socket === socket) this.close(); };
    socket.onclose = lost;
    socket.onerror = lost;
    socket.onmessage = (e) => this._receive(JSON.parse(e.data));

    // Only before attaching does "attached" mean somebody else.
    const { targetInfos } = await this.send(null, 'Target.getTargets', { filter: [{ type: 'page' }] });
    this.shared = new Set(targetInfos.filter((t) => t.attached).map((t) => t.targetId));
    // A new tab waits until it has been set up. Emulating a phone only after it began to load would
    // mean loading it twice, and a sign-in link from an email works only once.
    await this._attachTo(null, [{ type: 'tab' }]);
    await Promise.all(this.attaching);
    check();
  }

  _attachTo(session, filter) {
    return this.send(session, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, ...(filter ? { filter } : {}) });
  }

  _receive({ id, method, params, sessionId, result, error }) {
    if (id !== undefined) {
      const message = this.pending.get(id);
      if (error) message?.reject(new Error(message.method + ': ' + error.message));
      else message?.resolve(result);
      return;
    }
    if (method === 'Target.attachedToTarget') {
      const task = this._attached(params, sessionId).catch(() => {}).finally(() => this.attaching.delete(task));
      this.attaching.add(task);
    } else if (method === 'Target.detachedFromTarget') {
      for (const [tabId, tab] of this.tabs) {
        tab.pages.delete(params.sessionId);
        if (tab.session === params.sessionId) this.tabs.delete(tabId);
      }
    } else if (method === 'Target.targetInfoChanged') {
      for (const tab of this.tabs.values()) {
        for (const page of tab.pages.values()) if (page.id === params.targetInfo.targetId) page.hidden = !!params.targetInfo.subtype;
      }
    }
    for (const entry of [...this.waiting]) if (entry.method === method && entry.session === sessionId) entry.finish(params);
  }

  // A tab, or a page inside one. Whatever happens here, the tab has to go on loading.
  async _attached({ sessionId: session, targetInfo, waitingForDebugger }, parent) {
    try {
      if (targetInfo.type === 'tab') {
        const tab = { session, pages: new Map() };
        this.tabs.set(targetInfo.targetId, tab);
        await this._attachTo(session); // the page inside has been attached when this returns
        // Chrome carries out what arrives before the tab goes on, but answers only afterwards:
        // waiting for the emulation first would hold the tab until the send times out. A document
        // reads whether it is on a touch screen while it is created, so a tab that opens while a
        // phone watches can still end up with a document without it; the layout confirms a stale
        // tab on the next tick, and never loads a tab that is still on its first load again (a
        // link that works only once stays working). See ai-browser-layout.js.
        if (waitingForDebugger) for (const page of tab.pages.values()) this.onNewPage?.(page.session).catch(() => {});
      } else if (targetInfo.type === 'page') {
        const tab = [...this.tabs.values()].find((t) => t.session === parent);
        // A page with a subtype, such as "prerender", is loaded ahead of time and not showing yet.
        tab?.pages.set(session, { id: targetInfo.targetId, session, hidden: !!targetInfo.subtype });
      }
    } finally {
      if (waitingForDebugger) await this.send(session, 'Runtime.runIfWaitingForDebugger');
    }
  }

  _pageOf(tabId) {
    const pages = [...(this.tabs.get(tabId)?.pages.values() || [])];
    return pages.findLast((p) => !p.hidden) || pages.at(-1);
  }
}

module.exports = { Chrome };
