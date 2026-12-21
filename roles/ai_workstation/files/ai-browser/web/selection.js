// Selected text as on a phone: the two handles under its ends, and the menu with Copy, Cut, Paste
// and Select all. viewer.js passes touches on; everything that happens to the text happens in the
// remote page, through the proxy (ai-browser-selection.js).
//
// The functions at the top only calculate, so tests/ai_browser_selection.test.js can run them in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else Object.assign(root, factory());
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HANDLE = 22;      // px, as in viewer.css
  const GAP = 8;          // px between the text and the menu
  const REFRESH_MS = 1000;

  // ---------- Geometry ----------

  // canvas: where the picture is on the stage { left, top, width }, and how many remote pixels wide
  // it is { pixels }.
  const toRemote = (canvas, p) => {
    const scale = canvas.pixels / canvas.width;
    return { x: (p.x - canvas.left) * scale, y: (p.y - canvas.top) * scale };
  };
  const toStage = (canvas, p) => {
    const scale = canvas.width / canvas.pixels;
    return { x: p.x * scale + canvas.left, y: p.y * scale + canvas.top };
  };

  // selection: as in ai-browser-page-agent.js, in the same pixels as the point.
  function insideSelection({ start, end, left, right, rtl = false, pageTop = 0 }, { x, y }) {
    if (y < Math.max(start.top, pageTop) || y > end.bottom || x < left || x > right) return false;
    const isBefore = (a, b) => (rtl ? a > b : a < b);
    if (end.top < start.bottom) return x >= Math.min(start.x, end.x) && x <= Math.max(start.x, end.x); // one line
    if (y < start.bottom && isBefore(x, start.x)) return false;
    if (y > end.top && isBefore(end.x, x)) return false;
    return true;
  }

  // Above the text if there is room, else below the handles, else in the middle.
  function placeMenu({ start, end }, menu, stage) {
    const above = start.top - GAP - menu.height, below = end.bottom + HANDLE + GAP;
    const top = above >= GAP ? above : below + menu.height <= stage.height - GAP ? below : (stage.height - menu.height) / 2;
    const middle = end.top > start.top ? stage.width / 2 : (start.x + end.x) / 2;
    const left = Math.min(Math.max(middle - menu.width / 2, GAP), stage.width - menu.width - GAP);
    return { left: Math.max(0, left), top: Math.min(top, stage.height - menu.height - GAP) };
  }

  // Runs send(value) for one value at a time. Of those that come meanwhile, only the newest runs:
  // a finger moves faster than the network. The others give null. drop() gives up the waiting one.
  function latestOnly(send) {
    let running = false, next = null;
    const run = async ({ value, resolve, reject }) => {
      running = true;
      try { resolve(await send(value)); } catch (e) { reject(e); }
      running = false;
      if (next) { const call = next; next = null; run(call); }
    };
    const drop = () => { next?.resolve(null); next = null; };
    const add = (value) => new Promise((resolve, reject) => {
      const call = { value, resolve, reject };
      drop();
      if (running) next = call; else run(call);
    });
    return Object.assign(add, { drop });
  }

  // ---------- Handles and menu ----------

  class SelectionOverlay {
    // deps:
    //   stage       the element that holds the picture and the overlay
    //   canvas()    where the picture is (see toRemote), or null while there is none
    //   request(body)  asks the proxy and returns its reply; rejects if it refuses
    //   notice(text)
    constructor(deps) {
      Object.assign(this, deps);
      const find = (id) => document.getElementById(id);
      this.menu = find('selection-menu');
      this.handles = { start: find('handle-start'), end: find('handle-end') };
      this.sheet = find('clipboard-sheet');
      this.press = null;     // the long press that is going on
      this.state = null;     // what the remote page said last, if text or a text field is selected
      this.shown = 0;        // changes whenever the overlay is hidden, so that late replies are dropped
      this.revision = 0;     // changes whenever the selection does, for the same reason
      this.refreshing = false;
      this.refreshAgain = null; // the options of a refresh that has to wait for the one that runs
      this.dragging = null;
      this.lastTap = null;
      this.extend = latestOnly((body) => this.request(body));
      for (const edge of ['start', 'end']) this._setUpHandle(edge);
      // Pressing a button must not take the focus from the box that keeps the phone's keyboard open.
      this.menu.addEventListener('pointerdown', (e) => e.preventDefault());
      this.menu.addEventListener('mousedown', (e) => e.preventDefault());
      this.menu.addEventListener('click', (e) => {
        const action = e.target.closest('button')?.dataset.action;
        if (action) this[action]().catch((error) => this.notice('That did not work: ' + error.message));
      });
      this.sheet.addEventListener('close', () => this._sheetClosed());
      setInterval(() => { if (this.state?.kind === 'text' && !this.refreshing && !this.dragging && !this.press && !document.hidden) this.refresh(); }, REFRESH_MS);
    }

    // Takes a gesture (see gestures.js) if it is about text. Returns false if it is for the mouse;
    // act(gesture) does the same later, when only the remote page could tell.
    handle(gesture, act) {
      const { type } = gesture;
      if (type === 'hold') { this._hold(gesture, act); return true; }
      if (this.press && ['menu', 'dragstart', 'dragmove', 'dragend'].includes(type)) {
        const { press } = this;
        if (type === 'menu' || type === 'dragend') this.press = null;
        if (press.later) press.later.push(gesture); else this._held(press, gesture, act);
        return true;
      }
      if (type === 'tap') return this._tap(gesture);
      if (type === 'scroll' && this.state) this._scrolled();
      return false;
    }

    hide() {
      this.shown++;
      this.state = null;
      this.press = null;
      this.dragging = null;
      this.refreshAgain = null;
      this.extend.drop(); // it would change the next selection
      clearTimeout(this.timer);
      this._render();
    }

    async refresh({ withMenu = false } = {}) {
      // One at a time: a page that hangs must not collect requests.
      if (this.refreshing) { this.refreshAgain = { withMenu: withMenu || !!this.refreshAgain?.withMenu }; return; }
      const { shown, revision } = this;
      let state;
      this.refreshing = true;
      try { state = await this.request({ action: 'get' }); } catch (e) { state = null; } // the next one may work
      this.refreshing = false;
      if (this.refreshAgain) { const again = this.refreshAgain; this.refreshAgain = null; this.refresh(again); return; }
      if (shown !== this.shown || revision !== this.revision || this.dragging || !state) return;
      this._show(state.kind === 'text' ? state : null, withMenu || this.menuOpen);
    }

    // ---------- Gestures ----------

    _hold(gesture, act) {
      this.hide();
      const press = this.press = { point: gesture, text: null, later: [], shown: this.shown };
      this._ask('word', gesture).then((state) => {
        press.text = state.kind !== 'none';
        if (press.text && press.shown === this.shown) { this.state = { ...state, point: gesture }; this._render(); }
      }, () => { press.text = false; }).then(() => {
        const { later } = press;
        press.later = null;
        if (press.shown !== this.shown) return; // something else has begun since
        for (const g of later) this._held(press, g, act);
      });
    }

    _held(press, gesture, act) {
      if (!press.text) {
        // Nothing to select there. What was selected before may still be, so its handles return.
        if (gesture.type === 'menu') { this.refresh(); return; }
        act(gesture);
        // Dragging with the mouse can select text as well, for example inside a frame.
        if (gesture.type === 'dragend') this._refreshSoon();
        return;
      }
      if (press.shown !== this.shown || this.state?.kind !== 'text') {
        if (gesture.type === 'menu' && press.shown === this.shown) this._showMenu();
        return;
      }
      if (gesture.type === 'dragmove') {
        this.dragging = 'word';
        this.revision++;
        this._move('word', gesture);
      } else if (gesture.type === 'dragend') this._moved('word', gesture);
      else if (gesture.type === 'menu') this._showMenu();
    }

    _tap(gesture) {
      const previous = this.lastTap;
      this.lastTap = gesture;
      if (this.state) {
        const canvas = this.canvas();
        if (canvas && this.state.kind === 'text' && insideSelection(this.state, toRemote(canvas, gesture))) {
          this.menuOpen = !this.menuOpen;
          this._render();
          return true;
        }
        this.hide();
        // The click that follows normally clears the selection. Some pages keep it.
        this.timer = setTimeout(() => this.request({ action: 'clear' }).catch(() => {}), 400);
      } else if (previous && previous.x === gesture.x && previous.y === gesture.y) {
        clearTimeout(this.timer); // a double tap selects a word
        this._refreshSoon();
      }
      return false;
    }

    _refreshSoon() {
      const { shown } = this;
      setTimeout(() => { if (shown === this.shown) this.refresh({ withMenu: true }); }, 300);
    }

    // The handles would trail behind the text, so they wait until it stands still.
    _scrolled() {
      if (this.state.kind !== 'text') { this.hide(); return; }
      this.scrolling = true;
      this._render();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.scrolling = false; this.refresh(); }, 250);
    }

    // ---------- Handles ----------

    _setUpHandle(edge) {
      const handle = this.handles[edge];
      let offset = null; // from the finger to the text; the finger is on the handle below it
      let finger = null; // the pointer that drags
      const point = (e) => {
        const stage = this.stage.getBoundingClientRect();
        return { x: e.clientX - stage.left + offset.x, y: e.clientY - stage.top + offset.y };
      };
      handle.addEventListener('pointerdown', (e) => {
        if (this.state?.kind !== 'text' || this.dragging) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        finger = e.pointerId;
        this.revision++;
        offset = { x: 0, y: 0 };
        const at = point(e), { x, top, bottom } = this.state[edge];
        const text = toStage(this.canvas(), { x, y: (top + bottom) / 2 });
        offset = { x: text.x - at.x, y: text.y - at.y };
        this.dragging = edge;
        this._render();
      });
      handle.addEventListener('pointermove', (e) => {
        if (this.dragging !== edge || e.pointerId !== finger) return;
        this._move(edge, point(e));
        this._place(handle, point(e), this._lineHeight(edge) / 2);
      });
      const finish = (e) => {
        if (this.dragging !== edge || e.pointerId !== finger) return;
        finger = null;
        this._moved(edge, e.type === 'pointerup' ? point(e) : null);
      };
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
    }

    async _move(edge, at) {
      const { shown } = this;
      try {
        const state = await this._ask('extend', at, edge);
        if (state && shown === this.shown && state.kind === 'text') { this.state = state; this._render(); }
      } catch (e) { /* the next movement tries again */ }
    }

    async _moved(edge, at) {
      const { shown } = this;
      if (at) await this._move(edge, at);
      if (shown !== this.shown) return;
      this.dragging = null;
      this._showMenu();
    }

    _ask(action, at, edge) {
      const canvas = this.canvas();
      if (!canvas) return Promise.reject(new Error('no picture'));
      const body = { action, ...toRemote(canvas, at), ...(edge ? { edge } : {}) };
      return edge ? this.extend(body) : this.request(body);
    }

    // ---------- Menu ----------

    async copy() {
      const { text } = await this.request({ action: 'copy' });
      if (await this._toClipboard(text)) this.notice('Copied');
      this.menuOpen = false;
      this._render();
    }

    async cut() {
      const { text } = await this.request({ action: 'copy' });
      if (!await this._toClipboard(text)) return; // never take out what is not safe
      const { shown } = this;
      const state = await this.request({ action: 'cut', text });
      this.notice('Cut');
      if (shown === this.shown) this._show(state, false);
    }

    async paste() {
      let text;
      try { text = await navigator.clipboard.readText(); } catch (e) { this._openSheet('paste', ''); return; }
      if (text) await this._insert(text); else this.notice('The clipboard is empty');
    }

    async selectall() {
      const { shown } = this;
      const state = await this.request({ action: 'selectall' });
      if (shown === this.shown) this._show(state, true);
    }

    async _insert(text) {
      await this.request({ action: 'paste', text });
      this.hide();
    }

    async _toClipboard(text) {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* not allowed, or an old browser */ }
      const box = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
      document.body.append(box);
      box.select();
      const copied = document.execCommand('copy');
      box.remove();
      if (!copied) this._openSheet('copy', text);
      return copied;
    }

    // Where the browser keeps this page away from the clipboard, the person copies or pastes by hand.
    _openSheet(purpose, text) {
      const box = this.sheet.querySelector('textarea');
      this.sheet.dataset.purpose = purpose;
      this.sheet.querySelector('p').textContent = purpose === 'copy' ? 'Copy the text from here:' : 'Paste here, then press Insert:';
      box.value = text;
      box.readOnly = purpose === 'copy';
      this.sheet.returnValue = '';
      this.sheet.showModal();
      box.focus();
      if (text) box.select();
    }

    _sheetClosed() {
      const box = this.sheet.querySelector('textarea'), text = box.value;
      box.value = '';
      if (this.sheet.returnValue === 'insert' && text) this._insert(text).catch((e) => this.notice('Could not paste: ' + e.message));
    }

    // ---------- Drawing ----------

    _show(state, withMenu) {
      if (!state || state.kind === 'none') { this.hide(); return; }
      this.revision++;
      this.state = { ...state, point: this.state?.point };
      this.menuOpen = withMenu;
      this._render();
    }

    _showMenu() {
      this.menuOpen = true;
      this._render();
    }

    _lineHeight(edge) {
      const { top, bottom } = this.state[edge], canvas = this.canvas();
      return (bottom - top) * canvas.width / canvas.pixels;
    }

    // The tip of the handle touches the bottom of the line.
    _place(handle, { x, y }, down = 0) { handle.style.transform = `translate(${x}px, ${y + down}px)`; }

    _render() {
      const { state, dragging, scrolling } = this, canvas = this.canvas();
      if (!state) { this.menuOpen = false; this.scrolling = false; }
      const usable = state && canvas && !scrolling;
      for (const edge of ['start', 'end']) {
        const handle = this.handles[edge], at = usable && state.kind === 'text' ? state[edge] : null;
        handle.hidden = !at || !state.draggable || (!at.visible && dragging !== edge);
        if (at && dragging !== edge) this._place(handle, toStage(canvas, { x: at.x, y: at.bottom }));
      }
      this.menu.hidden = !usable || !this.menuOpen || !!dragging;
      if (this.menu.hidden) return;
      const shows = { copy: state.copyable, cut: state.copyable && state.editable, paste: state.editable, selectall: true };
      for (const button of this.menu.children) button.hidden = !shows[button.dataset.action];
      const stage = this.stage.getBoundingClientRect(), menu = this.menu.getBoundingClientRect();
      const { left, top } = placeMenu(this._onStage(canvas), menu, stage);
      this.menu.style.transform = `translate(${left}px, ${top}px)`;
    }

    _onStage(canvas) {
      const { state } = this;
      if (state.kind === 'caret') {
        const { x, y } = state.point || { x: 0, y: 0 };
        return { start: { x, top: y - 16, bottom: y + 16 }, end: { x, top: y - 16, bottom: y + 16 } };
      }
      const convert = ({ x, top, bottom }) => {
        const a = toStage(canvas, { x, y: top });
        return { x: a.x, top: a.y, bottom: toStage(canvas, { x, y: bottom }).y };
      };
      return { start: convert(state.start), end: convert(state.end) };
    }
  }

  return { toRemote, toStage, insideSelection, placeMenu, latestOnly, SelectionOverlay };
});
