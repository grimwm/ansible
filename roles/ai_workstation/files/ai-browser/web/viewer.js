// The AI browser viewer page: KasmVNC's web client in a frame, with a bar to take over and hand back.
//
// Nothing here is a security boundary. The KasmVNC server decides whether input counts (see
// ai-browser-control.js); this page only shows that state and makes a phone feel like a phone.
// The frame is same-origin, so this file reaches into it to add touch gestures and the phone
// keyboard, through DOM events only: KasmVNC's own code is bundled and offers nothing else.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const body = document.body, frame = $('screen'), switchButton = $('switch'), keyboardButton = $('keyboard'), layoutButton = $('layout');
  // A phone or tablet. A laptop with a touch screen has a keyboard and a mouse pointer of its own.
  const isPhone = matchMedia('(pointer: coarse)').matches;

  let mode = 'viewonly';
  let switching = false; // the mode or the layout

  // ---------- Phone layout ----------

  // The remote page is shown as on a phone while a phone watches (ai-browser-layout.js). A choice
  // made with the button lasts as long as this tab.
  let layout = !isPhone ? 'desktop' : sessionStorage.getItem('layout') === 'desktop' ? 'desktop' : 'mobile';
  let layoutGen = 0; // every completed local layout change; a poll that started before one is discarded
  let connectedWidth = 0;

  // How wide the remote page is: as wide as this one, but at least as wide as on a common Android
  // phone. More text fits than on a small phone, and sites are made for this width.
  const phoneWidth = () => {
    const enlarge = Math.max(1, 412 / Math.min(screen.width, screen.height));
    return Math.min(2000, Math.max(240, Math.round($('stage').clientWidth * enlarge)));
  };
  const layoutWish = () => (layout === 'mobile' ? { layout, width: phoneWidth() } : { layout });

  // ---------- KasmVNC client settings ----------

  const clientUrl = () => 'kasm/vnc.html?' + new URLSearchParams({
    path: 'websockify?' + new URLSearchParams(layoutWish()),
    resize: 'remote',            // the remote screen takes the size of this frame
    video_quality: 4,            // "Extreme": sharp text
    enable_webp: true,
    reconnect: false,            // this page reconnects, see below
    idle_disconnect: 1000000,    // minutes; watching without touching is normal here
    enable_webrtc: false,        // UDP cannot pass the tunnel
    // The server blocks the clipboard while watching. The client must not try either: it never
    // sends the same text twice, so text blocked while watching would be missing after taking over.
    // A phone only sends text when someone pastes, which is impossible while watching.
    clipboard_up: isPhone || mode === 'interactive',
    clipboard_down: true,
    clipboard_seamless: !isPhone, // reads the clipboard by itself; phones would ask every time
  });

  // ---------- Mode ----------

  let noticeTimer = null;

  function notice(text, sticky) {
    clearTimeout(noticeTimer);
    $('notice').textContent = text;
    if (text && !sticky) noticeTimer = setTimeout(() => notice(''), 4000);
  }

  function render() {
    const inControl = mode === 'interactive';
    body.dataset.mode = mode;
    $('status-text').textContent = inControl ? 'In control' : 'Read only';
    switchButton.textContent = switching ? 'Switching…' : inControl ? 'Hand back' : 'Take over';
    switchButton.disabled = switching;
    keyboardButton.hidden = !(inControl && isPhone);
    layoutButton.hidden = !isPhone;
    layoutButton.disabled = switching;
    layoutButton.dataset.shows = layout;
    $('layout-text').textContent = layout === 'mobile' ? 'Mobile' : 'Desktop';
    layoutButton.setAttribute('aria-label', layout === 'mobile' ? 'Mobile layout. Switch to desktop' : 'Desktop layout. Switch to mobile');
  }

  function showMode(next) {
    if (next !== 'interactive' && next !== 'viewonly') return;
    const changed = next !== mode;
    if (changed && next === 'viewonly') { stopInput(); overlay.hide(); }
    mode = next;
    render();
    if (changed && !isPhone) connect(); // with the clipboard settings for this mode
  }

  async function call(url, body) {
    const res = await fetch(url, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(15000),
      ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    // Cloudflare Access redirects to its sign-in page when the session has ended.
    if (res.type === 'opaqueredirect') { location.reload(); throw new Error('signing in again'); }
    const reply = await res.json();
    if (!res.ok) { showMode(reply.mode); throw new Error(reply.error || 'HTTP ' + res.status); }
    return reply;
  }

  // Returns the mode and the layout the server reports.
  async function callMode(body) {
    const reply = await call('api/mode', body);
    return { mode: reply.mode, layout: reply.layout?.layout };
  }

  // Another viewer may have switched the shared layout. The button shows the layout in use, and
  // the scroll scale follows it, so once connected this viewer follows the server. The stored
  // choice follows too, so a reload of this page reconnects with the layout in use.
  function adoptLayout(shared) {
    if (!isPhone || body.dataset.connection !== 'connected') return;
    if (shared !== 'mobile' && shared !== 'desktop') return;
    if (layout === shared) return;
    layout = shared;
    sessionStorage.setItem('layout', layout);
    render();
  }

  switchButton.addEventListener('click', async () => {
    const next = mode === 'interactive' ? 'viewonly' : 'interactive';
    if (next === 'viewonly') stopInput(); // let go of a held button while the server still listens
    switching = true;
    notice('');
    render();
    try {
      showMode((await callMode({ mode: next })).mode);
    } catch (e) {
      notice((next === 'interactive' ? 'Could not take over: ' : 'Could not hand back: ') + e.message, true);
    }
    switching = false;
    render();
  });

  layoutButton.addEventListener('click', async () => {
    if (mode !== 'interactive') { notice('Press “Take over” to switch the layout.'); return; }
    const before = layout;
    layout = layout === 'mobile' ? 'desktop' : 'mobile';
    layoutGen++;
    overlay.hide();
    switching = true;
    notice('');
    render();
    try {
      adoptLayout((await call('api/layout', layoutWish())).layout?.layout);
      sessionStorage.setItem('layout', layout);
    } catch (e) {
      layout = before;
      notice('Could not switch the layout: ' + e.message, true);
    }
    switching = false;
    render();
  });

  // The mode can change elsewhere: another tab, an agent, or the server ending an abandoned takeover.
  async function pollMode() {
    const gen = layoutGen;
    if (switching || document.hidden) return;
    try {
      const { mode: current, layout: shared } = await callMode();
      // A layout change of this viewer may have finished while the poll was away: its own
      // adoption already handled the truth, so the older answer is discarded.
      if (gen !== layoutGen || switching) return;
      adoptLayout(shared);
      showMode(current);
    } catch (e) { /* the connection state already shows on screen */ }
  }
  setInterval(pollMode, 3000);

  $('shield').addEventListener('click', () => notice('Press “Take over” to use the browser.'));

  // ---------- Connection ----------

  let retryTimer = null;
  let retryMs = 500;
  let hiddenAt = 0;

  function setConnection(state) {
    body.dataset.connection = state;
    $('overlay').textContent = state === 'retrying' ? 'Reconnecting…' : 'Connecting…';
  }

  function connect() {
    clearTimeout(retryTimer);
    stopInput();
    overlay.hide();
    connectedWidth = phoneWidth();
    if (body.dataset.connection === 'connected') setConnection('connecting');
    // replace() keeps reconnects out of the Back button's history.
    frame.contentWindow.location.replace(new URL(clientUrl(), location.href));
    retryTimer = setTimeout(retry, 15000); // cleared once connected
  }

  function retry() {
    setConnection('retrying');
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 8000);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
    if (e.data?.action !== 'connection_state') return;
    if (e.data.value === 'connected') { clearTimeout(retryTimer); retryMs = 500; setConnection('connected'); pollMode(); }
    if (e.data.value === 'disconnected') retry();
  });

  // A phone suspends the page in the background and its connection dies without a word. After a
  // longer pause, reconnect rather than show a frozen picture.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); stopInput(); return; }
    pollMode();
    if (Date.now() - hiddenAt > 20000 || body.dataset.connection !== 'connected') { retryMs = 500; connect(); }
    // Another viewer may have resized the remote screen meanwhile; ask for this size again.
    else frame.contentWindow.dispatchEvent(new Event('resize'));
  });
  window.addEventListener('online', () => {
    if (body.dataset.connection !== 'connected') { retryMs = 500; connect(); }
  });

  // The proxy learns the width of the phone from the connection, so turning the phone means a new one.
  // The keyboard changes only the height.
  let turnTimer = null;
  window.addEventListener('resize', () => {
    overlay.hide();
    clearTimeout(turnTimer);
    turnTimer = setTimeout(() => { if (isPhone && phoneWidth() !== connectedWidth) connect(); }, 300);
  });

  // ---------- Text selection ----------

  const remoteCanvas = () => frame.contentDocument?.querySelector('#noVNC_container canvas');
  const overlay = new SelectionOverlay({
    stage: $('stage'),
    canvas: () => {
      const canvas = remoteCanvas();
      if (!canvas) return null;
      const { left, top, width } = canvas.getBoundingClientRect(); // the frame fills the stage
      return { left, top, width, pixels: canvas.width };
    },
    request: (body) => call('api/selection', body),
    notice,
  });

  // ---------- Input inside the frame ----------

  let input = null; // what the current frame document needs to stop input; see setUpInput

  function stopInput() {
    input?.gestures.cancel();
    input?.keyboard.blur();
  }

  function setUpInput() {
    const win = frame.contentWindow, doc = win.document;
    const keyboard = doc.getElementById('noVNC_keyboardinput');
    if (!keyboard) throw new Error('not the KasmVNC client');
    const canvas = remoteCanvas;

    const style = doc.createElement('style');
    // KasmVNC announces the number of the monitor after connecting. There is only one.
    style.textContent = '#noVNC_notification_overlay { display: none !important; } html, body { overscroll-behavior: none; } #noVNC_container, #noVNC_container canvas, #noVNC_mouse_capture_elem { touch-action: pinch-zoom; }' +
      // On touch screens KasmVNC paints a mouse pointer where the last tap was. Phones have none.
      (isPhone ? ' body > canvas { display: none; }' : '');
    doc.head.append(style);

    const mouse = (target, type, x, y, button) => target.dispatchEvent(new win.MouseEvent(type, {
      bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, button, buttons: type === 'mousedown' ? (button === 2 ? 2 : 1) : 0,
    }));
    // KasmVNC captures the mouse between mousedown and mouseup by listening on its window, so
    // everything after mousedown goes there. Sent to the canvas, the capture would never end.
    const press = (x, y, button) => { mouse(canvas(), 'mousemove', x, y, 0); mouse(canvas(), 'mousedown', x, y, button); };
    const release = (x, y, button) => mouse(win, 'mouseup', x, y, button);

    const rest = { x: 0, y: 0 }; // the protocol carries whole pixels; keep what rounding leaves
    const scroll = ({ x, y, dx, dy }) => {
      const c = canvas();
      // Remote pixels per pixel here. In the phone layout, Chrome scrolls by the larger pixels of the page.
      const scale = (layout === 'mobile' ? phoneWidth() : c.width) / c.getBoundingClientRect().width || 1;
      rest.x += dx * scale; rest.y += dy * scale;
      const deltaX = Math.trunc(rest.x), deltaY = Math.trunc(rest.y);
      rest.x -= deltaX; rest.y -= deltaY;
      if (deltaX || deltaY) c.dispatchEvent(new win.WheelEvent('wheel', { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y, deltaX, deltaY }));
    };

    const act = (g) => {
      switch (g.type) {
        case 'tap': press(g.x, g.y, 0); release(g.x, g.y, 0); break;
        case 'scroll': scroll(g); break;
        case 'menu':
          // A right click opens the menu of desktop Chrome (Back, Print, Inspect), which no phone has.
          // This is the only place that could send one for a finger, so it holds whatever was pressed
          // and whatever went wrong before. A laptop with a touch screen still gets its menu.
          if (!isPhone) { press(g.x, g.y, 2); release(g.x, g.y, 2); }
          break;
        case 'dragstart': press(g.x, g.y, 0); break;
        case 'dragmove': mouse(win, 'mousemove', g.x, g.y, 0); break;
        case 'dragend': release(g.x, g.y, 0); break;
      }
    };
    const gestures = new GestureRecognizer((g) => {
      if (!canvas()) return;
      if (g.type === 'hold') navigator.vibrate?.(15);
      if (!isPhone || mode !== 'interactive' || !overlay.handle(g, act)) act(g);
    });

    // Capturing on the window runs before KasmVNC's touch handlers and hides every touch from them.
    const touch = (type, handler) => win.addEventListener(type, (e) => {
      e.stopImmediatePropagation();
      handler(e);
    }, { capture: true, passive: false });
    touch('touchstart', (e) => {
      // Two fingers belong to the browser, which zooms the picture.
      if (e.touches.length > 1) { gestures.cancel(); return; }
      const { clientX, clientY } = e.touches[0];
      // KasmVNC scrolls whatever is under the remote pointer. Move it there now and not with the
      // first scroll: Chrome merges the two and the first step of the swipe would be lost.
      if (canvas()) mouse(canvas(), 'mousemove', clientX, clientY, 0);
      gestures.start(clientX, clientY);
    });
    touch('touchmove', (e) => {
      if (e.touches.length === 1) gestures.move(e.touches[0].clientX, e.touches[0].clientY);
    });
    touch('touchend', (e) => {
      e.preventDefault(); // no second, browser-made click
      if (e.touches.length === 0) gestures.end();
    });
    touch('touchcancel', () => gestures.cancel());

    setUpKeyboard(win, keyboard, canvas);
    input = { gestures, keyboard };
  }

  // ---------- Phone keyboard ----------

  // KasmVNC types whatever arrives in its hidden text box. This adds what phone keyboards need.
  function setUpKeyboard(win, box, canvas) {
    const key = (type, name, keyCode, ctrlKey) => box.dispatchEvent(new win.KeyboardEvent(type, {
      key: name, code: name.length === 1 ? 'Key' + name.toUpperCase() : name, keyCode, ctrlKey: !!ctrlKey, bubbles: true, cancelable: true,
    }));
    const stroke = (name, keyCode, ctrl) => { key('keydown', name, keyCode, ctrl); key('keyup', name, keyCode, ctrl); };

    // Tapping the page gives the focus to the canvas, which would close the keyboard at every tap.
    const keepFocus = () => {
      const c = canvas();
      if (!c || c.dataset.keepsKeyboard) return;
      c.dataset.keepsKeyboard = 'yes';
      c.focus = (options) => {
        if (win.document.activeElement !== box) win.HTMLElement.prototype.focus.call(c, options);
      };
    };
    box.addEventListener('focus', keepFocus);

    // Some phone keyboards report these only as edits of the text box, which KasmVNC ignores.
    box.addEventListener('beforeinput', (e) => {
      if (e.isComposing) return;
      if (e.inputType === 'deleteContentBackward') { e.preventDefault(); stroke('Backspace', 8); }
      if (e.inputType === 'insertLineBreak') { e.preventDefault(); stroke('Enter', 13); }
    });

    // Paste from the phone: hand the text to the remote clipboard, then press Ctrl+V there.
    box.addEventListener('paste', (e) => {
      const text = e.clipboardData.getData('text/plain');
      e.preventDefault();
      if (!text) return;
      win.postMessage({ action: 'clipboardsnd', value: text }, location.origin);
      setTimeout(() => {
        key('keydown', 'Control', 17, true);
        stroke('v', 86, true);
        key('keyup', 'Control', 17, false);
      }, 150);
    });
  }

  // Dismissing the keyboard with the phone's own Back or ▾ key leaves the text box focused, so focus
  // alone does not say whether the keyboard is showing. The page is shorter while it is.
  let tallest = window.innerHeight;
  window.addEventListener('resize', () => { tallest = Math.max(tallest, window.innerHeight); });
  screen.orientation?.addEventListener('change', () => { tallest = 0; });
  const keyboardShowing = () => window.innerHeight < tallest - 120;

  // Pressing the button must not take the focus from the text box first.
  keyboardButton.addEventListener('mousedown', (e) => e.preventDefault());
  keyboardButton.addEventListener('click', () => {
    if (!input) return;
    const focused = frame.contentDocument.activeElement === input.keyboard && document.activeElement === frame;
    input.keyboard.blur();
    if (focused && keyboardShowing()) return;
    frame.contentWindow.focus();
    input.keyboard.focus({ preventScroll: true });
  });

  // ---------- Start ----------

  frame.addEventListener('load', () => {
    input = null;
    try {
      if (frame.contentWindow.location.href !== 'about:blank') setUpInput();
    } catch (e) {
      retry(); // an error page: the proxy or the network is down
    }
  });
  window.addEventListener('pagehide', stopInput);
  render();
  pollMode().finally(connect); // the client's clipboard settings depend on the mode
})();
