// The part of text selection that runs inside the remote page. ai-browser-selection.js sends this
// function to the tab, into a world of its own where the scripts of the page cannot see or change
// it. So pageAgent() must not use anything outside itself.
//
// Points come in as pixels of the remote screen, and positions go out as such. The functions answer
// with the state of the selection:
//   { kind: 'none' }     nothing to act on
//   { kind: 'caret', editable }   a text field without selected text
//   { kind: 'control' }  the selection is inside an <input> or <textarea>; see measure()
//   { kind: 'text', editable, copyable, draggable, rtl, start, end, left, right, pageTop }
//       start and end: { x, top, bottom, visible }, the edges of the first and last letter
//       pageTop: where the page begins, below Chrome's toolbar
//       rtl: the text runs from right to left
//
// Text in a frame or in the shadow root of a web component is not supported ('none'), except in
// input fields. The viewer then only drags with the mouse there; it never right-clicks on a phone.
'use strict';

function pageAgent() {
  const TEXT_INPUTS = ['text', 'search', 'url', 'tel', 'email', 'number', 'password'];
  const NOT_TEXT = 'a[href], button, select, summary, label, img, video, audio, canvas, svg, [role=button], [role=link], [role=slider], [draggable=true]';
  let pressedWord = null; // the word of the last long press, as [start, end]

  // ---------- Words ----------

  // The word at a position of the text, as [start, end], or null. Only the surroundings are looked
  // at, because a text can be as long as a book, and more of them if the word goes on.
  function wordAt(text, offset, reach = 300) {
    const from = Math.max(0, offset - reach), to = Math.min(text.length, offset + reach);
    const segments = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text.slice(from, to));
    // A press on the right half of a word's last letter gives the position after it.
    for (const at of [offset - from, offset - from - 1]) {
      const found = at >= 0 && segments.containing(at);
      if (!found?.isWordLike) continue;
      const start = from + found.index, end = start + found.segment.length;
      const isCut = (start === from && from > 0) || (end === to && to < text.length);
      return isCut && reach < 50000 ? wordAt(text, offset, reach * 4) : [start, end];
    }
    return null;
  }

  // ---------- Coordinates ----------

  // How the page lies on the screen. The page fills the bottom of its window, below Chrome's tabs and
  // address bar. Works for any scale, whether from the phone layout or Chrome's own zoom.
  function viewOf(win, { innerWidth, innerHeight, visual }) {
    const zoomed = visual.scale !== 1;
    const width = zoomed ? visual.width : innerWidth, height = zoomed ? visual.height : innerHeight;
    const scale = win.width / width;
    return {
      scale,
      origin: { x: win.left, y: win.top + win.height - height * scale },
      offset: zoomed ? { x: visual.offsetLeft, y: visual.offsetTop } : { x: 0, y: 0 },
      width, height,
    };
  }
  const toPage = (view, p) => ({ x: (p.x - view.origin.x) / view.scale + view.offset.x, y: (p.y - view.origin.y) / view.scale + view.offset.y });
  const toScreen = (view, p) => ({ x: (p.x - view.offset.x) * view.scale + view.origin.x, y: (p.y - view.offset.y) * view.scale + view.origin.y });
  const currentView = (win) => viewOf(win, { innerWidth, innerHeight, visual: visualViewport });

  const clamp = (n, low, high) => Math.min(Math.max(n, low), high);

  // ---------- What is there ----------

  // The innermost element, also inside web components.
  function inner(find) {
    let element = find(document);
    while (element?.shadowRoot) {
      const next = find(element.shadowRoot);
      if (!next || next === element) break;
      element = next;
    }
    return element;
  }
  const elementAt = ({ x, y }) => inner((root) => root.elementFromPoint(x, y));
  const focused = () => inner((root) => root.activeElement);

  const isControl = (el) => !!el && !el.disabled && (el.localName === 'textarea' || (el.localName === 'input' && TEXT_INPUTS.includes(el.type)));
  const control = () => (isControl(focused()) ? focused() : null);
  // Chrome does not tell or change the selection of email and number fields, except to select all.
  const hasPositions = (field) => field.selectionStart !== null;
  const fieldSelection = (field) => (hasPositions(field) ? [field.selectionStart, field.selectionEnd]
    : [0, String(getSelection()) ? field.value.length : 0]);

  // The element that makes a node editable, such as a whole document editor.
  function editorOf(node) {
    let el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
    if (!el?.isContentEditable) return null;
    while (el.parentElement?.isContentEditable) el = el.parentElement;
    return el;
  }

  function positionInField(field, { x, y }) {
    const r = field.getBoundingClientRect();
    const root = field.getRootNode();
    const found = document.caretPositionFromPoint(clamp(x, r.left + 3, r.right - 3), clamp(y, r.top + 3, r.bottom - 3),
      root === document ? {} : { shadowRoots: [root] });
    return found?.offsetNode === field ? found.offset : null;
  }

  function positionInPage({ x, y }) {
    const found = document.caretPositionFromPoint(clamp(x, 1, innerWidth - 1), clamp(y, 1, innerHeight - 1));
    return found && !isControl(found.offsetNode) ? { node: found.offsetNode, offset: found.offset } : null;
  }

  // ---------- Text that the page does not allow to be selected ----------

  // Many sites forbid selecting most text in their phone version (user-select: none), because a long
  // press does something else there; Notion is one. Here a long press always asks for the text.
  // Scripts can select such text, but Chrome neither highlights it nor copies it. So the page has to
  // allow it, for as long as something is selected.
  let allowance = null; // the style sheet that allows it, while it is in use

  // A constructed style sheet changes no element of the page, and no content security policy stops it.
  function allowSelecting() {
    if (allowance) return;
    allowance = new CSSStyleSheet();
    // The :not() is always true. Its three ids are there to outrank the rules of the page.
    const unused = '#ai-browser-viewer'.repeat(3);
    allowance.replaceSync(`*:not(${unused}) { user-select: text !important; }`);
    document.adoptedStyleSheets.push(allowance);
    document.addEventListener('selectionchange', stopAllowing);
  }

  // Also an event listener: a click or the page itself may clear the selection.
  function stopAllowing() {
    if (!allowance || !getSelection().isCollapsed) return;
    document.removeEventListener('selectionchange', stopAllowing);
    const at = document.adoptedStyleSheets.indexOf(allowance);
    if (at >= 0) document.adoptedStyleSheets.splice(at, 1);
    allowance = null;
  }

  // ---------- Changing the selection ----------

  function word(win, x, y) {
    const point = toPage(currentView(win), { x, y });
    const el = elementAt(point);
    pressedWord = null;
    if (isControl(el)) return wordInField(el, point, win);
    const editor = editorOf(el);
    if (!el || el.getRootNode() !== document || (!editor && el.closest(NOT_TEXT))) return { kind: 'none' };
    const isForbidden = () => getComputedStyle(el).userSelect === 'none';
    if (isForbidden()) allowSelecting();
    try {
      // Still, if the page says so in a style attribute with !important. Copy would give nothing then.
      return isForbidden() ? { kind: 'none' } : wordInPage(editor, point, win);
    } finally { stopAllowing(); } // unless a word was found
  }

  function wordInPage(editor, point, win) {
    const at = positionInPage(point);
    const range = at?.node.nodeType === Node.TEXT_NODE ? wordRange(at, point) : null;
    if (!range && !editor) return { kind: 'none' };
    if (editor) { if (!editor.contains(document.activeElement)) editor.focus({ preventScroll: true }); } else control()?.blur();
    if (!range) {
      if (at && editor.contains(at.node)) getSelection().collapse(at.node, at.offset);
      return { kind: 'caret', editable: true };
    }
    pressedWord = [{ node: range.startContainer, offset: range.startOffset }, { node: range.endContainer, offset: range.endOffset }];
    select(...pressedWord);
    return state(win);
  }

  function wordInField(field, point, win) {
    field.focus({ preventScroll: true });
    if (!hasPositions(field)) field.select();
    else {
      const offset = positionInField(field, point) ?? field.value.length;
      // Where the words of a password are is nobody's business.
      pressedWord = field.type === 'password' ? [0, field.value.length] : wordAt(field.value, offset);
      field.setSelectionRange(...(pressedWord || [offset, offset]));
    }
    return state(win);
  }

  // The text right before or after a text node in the same paragraph, or null: a word can be
  // partly bold. Anything that is not plain inline text ends it.
  function besideText(node, isAfter) {
    const sibling = (n) => (isAfter ? n.nextSibling : n.previousSibling);
    const isInline = (el) => getComputedStyle(el).display === 'inline' && el.localName !== 'br' && !el.shadowRoot && !el.matches(NOT_TEXT + ', iframe, input, textarea');
    let at = node;
    for (;;) {
      while (!sibling(at)) {
        at = at.parentElement;
        if (!at || !isInline(at) || at === editorOf(at)) return null;
      }
      at = sibling(at);
      while (at.nodeType === Node.ELEMENT_NODE) {
        if (!isInline(at) || at.isContentEditable !== node.parentElement.isContentEditable) return null;
        const child = isAfter ? at.firstChild : at.lastChild;
        if (!child) break;
        at = child;
      }
      if (at.nodeType === Node.TEXT_NODE && at.data) return at;
    }
  }

  // The browser gives the nearest text, even far from the finger.
  function wordRange({ node, offset }, point) {
    const nodes = [node];
    let text = node.data, at = offset, found = wordAt(text, at);
    for (let i = 0; found && i < 50; i++) { // the word may go on in the next piece of text
      const before = found[0] === 0 ? besideText(nodes[0], false) : null;
      const after = found[1] === text.length ? besideText(nodes.at(-1), true) : null;
      if (!before && !after) break;
      if (before) { nodes.unshift(before); text = before.data + text; at += before.length; }
      if (after) { nodes.push(after); text += after.data; }
      found = wordAt(text, at);
    }
    if (!found) return null;
    const range = document.createRange();
    let from = 0;
    for (const n of nodes) {
      const to = from + n.length;
      if (found[0] >= from && found[0] < to) range.setStart(n, found[0] - from);
      if (found[1] > from && found[1] <= to) range.setEnd(n, found[1] - from);
      from = to;
    }
    const near = [...range.getClientRects()].some((r) => point.x > r.left - 8 && point.x < r.right + 8 && point.y > r.top - 8 && point.y < r.bottom + 8);
    return near ? range : null;
  }

  function select(start, end) { getSelection().setBaseAndExtent(start.node, start.offset, end.node, end.offset); }

  // Moves one edge to a point: 'start', 'end', or 'word' for a finger that has not been lifted since
  // the long press; then the pressed word stays selected, as on Android. The edges never cross.
  function extend(win, edge, x, y) {
    const point = toPage(currentView(win), { x, y });
    const field = getSelection().isCollapsed ? control() : null;
    const at = field ? hasPositions(field) && positionInField(field, point) : positionInPage(point);
    if (at === null || at === false) return state(win);
    const compare = field ? (a, b) => a - b : comparePositions;
    let range;
    if (field) range = fieldSelection(field);
    else {
      if (getSelection().isCollapsed) return state(win);
      const r = getSelection().getRangeAt(0);
      range = [{ node: r.startContainer, offset: r.startOffset }, { node: r.endContainer, offset: r.endOffset }];
      const editor = editorOf(r.commonAncestorContainer);
      if (editor && !editor.contains(at.node)) return state(win);
    }
    let [start, end] = range;
    if (edge === 'word' && pressedWord) {
      [start, end] = pressedWord;
      if (compare(at, start) < 0) start = at; else if (compare(at, end) > 0) end = at;
    } else if (edge === 'start' && compare(at, end) < 0) start = at;
    else if (edge === 'end' && compare(at, start) > 0) end = at;
    if (field) field.setSelectionRange(start, end); else select(start, end);
    return state(win);
  }

  function comparePositions(a, b) {
    const range = document.createRange();
    range.setStart(b.node, b.offset);
    range.collapse(true);
    return range.comparePoint(a.node, a.offset);
  }

  function selectAll(win) {
    const field = control();
    if (field) field.select(); else document.execCommand('selectAll');
    return state(win);
  }

  function clear() {
    const selection = getSelection(), field = control();
    if (!selection.isCollapsed) {
      if (editorOf(selection.focusNode)) selection.collapseToEnd(); else selection.removeAllRanges();
    } else if (field && hasPositions(field)) field.setSelectionRange(field.selectionEnd, field.selectionEnd);
    return { kind: 'none' };
  }

  function text() {
    const field = getSelection().isCollapsed ? control() : null;
    if (!field) return String(getSelection());
    return field.type === 'password' ? '' : field.value.slice(...fieldSelection(field));
  }

  // ---------- Describing the selection ----------

  function state(win) {
    const selection = getSelection();
    if (selection.rangeCount && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      return describe(range, win, { editable: !!editorOf(range.commonAncestorContainer), copyable: true, draggable: true });
    }
    if (control()) return { kind: 'control' };
    return editorOf(document.activeElement) ? { kind: 'caret', editable: true } : { kind: 'none' };
  }

  // The state inside a field. textBox: the element in which Chrome keeps the visible text of the
  // field. Only DevTools can reach it, and only there can the letters be measured.
  function measure(textBox, win) {
    const field = control();
    if (!field) return { kind: 'none' };
    const editable = !field.readOnly;
    const [start, end] = fieldSelection(field);
    if (start === end) return { kind: 'caret', editable };
    const range = document.createRange();
    range.setStart(...locate(textBox, start));
    range.setEnd(...locate(textBox, end));
    return describe(range, win, { editable, copyable: field.type !== 'password', draggable: hasPositions(field) });
  }

  // Turns a position in the value of a field into a position in its text nodes.
  function locate(textBox, offset) {
    const nodes = document.createTreeWalker(textBox, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const length = node.nodeType === Node.TEXT_NODE ? node.length : node.localName === 'br' ? 1 : 0;
      if (node.nodeType === Node.TEXT_NODE && offset <= length) return [node, offset];
      if (length && offset === 0) return [node.parentNode, [...node.parentNode.childNodes].indexOf(node)];
      offset -= length;
    }
    return [textBox, textBox.childNodes.length];
  }

  function describe(range, win, about) {
    const view = currentView(win);
    const first = letterEdge(range, false), last = letterEdge(range, true);
    if (!first || !last) return { kind: 'none' };
    const point = (x, r, node) => {
      const top = toScreen(view, { x, y: r.top }), bottom = toScreen(view, { x, y: r.bottom });
      return { x: top.x, top: top.y, bottom: bottom.y, visible: isVisible(view, node, x, (r.top + r.bottom) / 2) };
    };
    const box = range.getBoundingClientRect();
    return {
      kind: 'text', ...about, rtl: getComputedStyle(first.node.parentElement).direction === 'rtl', pageTop: view.origin.y,
      start: point(caretX(first, false), first.rect, first.node),
      end: point(caretX(last, true), last.rect, last.node),
      left: toScreen(view, { x: box.left, y: 0 }).x,
      right: toScreen(view, { x: box.right, y: 0 }).x,
    };
  }

  // Text can run from right to left, so a word may begin at the right end of its box. A caret there
  // tells. At the end of a line it can be on the next one, and then the usual side is right.
  function caretX({ node, offset, rect }, last) {
    const caret = document.createRange();
    caret.setStart(node, offset);
    caret.collapse(true);
    const { left, top, height } = caret.getBoundingClientRect();
    const isOnBox = height > 0 && Math.abs(top - rect.top) < rect.height / 2 && left > rect.left - 2 && left < rect.right + 2;
    return isOnBox ? left : last ? rect.right : rect.left;
  }

  // The box of the first or the last piece of text in a range. The boxes of the range itself would
  // include whole paragraphs.
  function letterEdge(range, last) {
    const { startContainer, startOffset, endContainer, endOffset } = range;
    const root = range.commonAncestorContainer;
    const nodes = document.createTreeWalker(root.nodeType === Node.TEXT_NODE ? root.parentNode : root, NodeFilter.SHOW_TEXT);
    const next = () => (last ? nodes.previousNode() : nodes.nextNode());
    const container = last ? endContainer : startContainer, offset = last ? endOffset : startOffset;
    const deepest = (n) => { while (n.lastChild) n = n.lastChild; return n; };
    // Begin at the text node of the edge, or else at the first one after it (before it, for the last).
    let node = container;
    if (container.nodeType !== Node.TEXT_NODE) {
      const child = container.childNodes[last ? offset - 1 : offset];
      const isPastEnd = !last && !child && container.hasChildNodes();
      nodes.currentNode = node = isPastEnd ? deepest(container) : child ? (last ? deepest(child) : child) : container;
      if (isPastEnd || node.nodeType !== Node.TEXT_NODE) node = next();
    } else nodes.currentNode = node;
    for (let tries = 0; node && tries < 3000; tries++, node = next()) {
      const piece = document.createRange();
      const from = node === startContainer ? startOffset : 0, to = node === endContainer ? endOffset : node.length;
      if (from < to) {
        piece.setStart(node, from);
        piece.setEnd(node, to);
        const rects = [...piece.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        if (rects.length) return { node, offset: last ? to : from, rect: last ? rects.at(-1) : rects[0] };
      }
      if (node === (last ? startContainer : endContainer)) break;
    }
    return null;
  }

  // Whether a handle belongs there: not if its text has been scrolled out of the page or of a box.
  function isVisible(view, node, x, y) {
    const within = (r) => x >= r.left - 2 && x <= r.right + 2 && y >= r.top && y <= r.bottom;
    const { offset, width, height } = view;
    if (!within({ left: offset.x, right: offset.x + width, top: offset.y, bottom: offset.y + height })) return false;
    let el = node.parentElement;
    for (; el && el !== document.body; el = el.parentElement || el.getRootNode().host) {
      if (getComputedStyle(el).overflow !== 'visible' && !within(el.getBoundingClientRect())) return false;
    }
    return true;
  }

  return { wordAt, viewOf, toPage, toScreen, control, measure, get: state, word, extend, selectAll, clear, text };
}

module.exports = { pageAgent };
