// Text selection and the clipboard for a viewer on a phone, in the tab that is showing. Loaded by
// ai-browser-proxy, which lets only the person in control use it.
//
// The viewer page names an action and a point on the screen. Nothing else it sends reaches the remote
// page: there is no way to run a script or a DevTools command of one's own.
'use strict';
const { pageAgent } = require('./ai-browser-page-agent.js');

const AGENT = `(globalThis.aiBrowserAgent ||= (${pageAgent})())`;
const MAX_PASTE = 200000; // characters

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const POINT = ['x', 'y'];
const ACTIONS = {
  get: {}, selectall: {}, clear: {}, copy: {},
  cut: { expects: true },
  word: { numbers: POINT },
  extend: { numbers: POINT, edges: ['start', 'end', 'word'] },
  paste: { text: true },
};

function check(request) {
  const rule = Object.hasOwn(ACTIONS, request?.action) ? ACTIONS[request.action] : null;
  if (!rule) throw new RequestError(400, 'unknown action');
  if (rule.numbers && !rule.numbers.every((name) => Number.isFinite(request[name]))) throw new RequestError(400, 'x and y must be numbers');
  if (rule.edges && !rule.edges.includes(request.edge)) throw new RequestError(400, 'edge must be ' + rule.edges.join(', '));
  if (rule.expects && (typeof request.text !== 'string' || !request.text)) throw new RequestError(400, 'cut needs the text that was copied');
  if (rule.text && (typeof request.text !== 'string' || !request.text || request.text.length > MAX_PASTE)) throw new RequestError(400, 'no text, or too much');
}

class RemoteSelection {
  // deadlineMs: a hand back waits for a running action, so none may take long.
  constructor({ chrome, deadlineMs = 3000 }) { Object.assign(this, { chrome, deadlineMs, runs: 0 }); }

  // Runs one action. Returns the state of the selection (see ai-browser-page-agent.js), or { text }
  // for copy. Throws a RequestError with an HTTP status if the request makes no sense.
  async run(request) {
    check(request);
    const deadline = Date.now() + this.deadlineMs;
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new RequestError(504, 'the page does not answer')), this.deadlineMs); });
    try { return await Promise.race([this._run(request, deadline), late]); } finally { clearTimeout(timer); }
  }

  async _run(request, deadline) {
    await this.chrome.open();
    const showing = await this.chrome.activePage();
    if (!showing) throw new RequestError(409, 'no page is showing');
    // objects: the name under which Chrome keeps elements for this run until it lets go.
    const page = { ...showing, deadline, objects: 'ai-browser-viewer-' + (++this.runs) };
    const { frameTree } = await this._send(page, 'Page.getFrameTree');
    page.world = (await this._send(page, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'ai-browser-viewer' })).executionContextId;
    return this[request.action](page, request);
  }

  // Control may have been handed back once the deadline has passed. What a hanging page was sent
  // before that still arrives when it wakes up, like the keys typed into it.
  _checkTime(page) { if (Date.now() > page.deadline) throw new RequestError(504, 'the page does not answer'); }

  async _send(page, method, params) {
    this._checkTime(page);
    return this.chrome.send(page.session, method, params);
  }

  get(page) { return this._state(page, 'get'); }
  word(page, { x, y }) { return this._state(page, 'word', x, y); }
  extend(page, { edge, x, y }) { return this._state(page, 'extend', edge, x, y); }
  selectall(page) { return this._state(page, 'selectAll'); }
  async clear(page) { return (await this._evaluate(page, AGENT + '.clear()', true)).value; }

  async copy(page) {
    const state = await this.get(page);
    if (state.kind !== 'text' || !state.copyable) throw new RequestError(409, 'there is no text to copy');
    return { text: (await this._evaluate(page, AGENT + '.text()', true)).value };
  }

  // text: what the viewer has on its clipboard now. Nothing else may be cut, or it would be lost.
  // This is the real command, so that the page learns of it and its Undo works.
  async cut(page, { text }) {
    const state = await this.get(page);
    if (state.kind !== 'text' || !state.editable || !state.copyable) throw new RequestError(409, 'there is no text to cut');
    if ((await this._evaluate(page, AGENT + '.text()', true)).value !== text) throw new RequestError(409, 'the selection has changed');
    const key = { key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88, modifiers: 2 };
    this._checkTime(page);
    // Whatever happens, the key must not stay down.
    const press = (event) => this.chrome.send(page.session, 'Input.dispatchKeyEvent', { ...key, ...event });
    try { await press({ type: 'rawKeyDown', commands: ['cut'] }); } finally { await press({ type: 'keyUp' }); }
    return this.get(page);
  }

  async paste(page, { text }) {
    const state = await this.get(page);
    if (!state.editable) throw new RequestError(409, 'no text field is selected');
    await this._send(page, 'Input.insertText', { text });
    return this.get(page);
  }

  async _state(page, name, ...args) {
    const call = [page.window, ...args].map((a) => JSON.stringify(a)).join(', ');
    const { value } = await this._evaluate(page, `${AGENT}.${name}(${call})`, true);
    if (value?.kind !== 'control') return value || { kind: 'none' };
    try { return await this._measureField(page); } finally {
      this.chrome.send(page.session, 'Runtime.releaseObjectGroup', { objectGroup: page.objects }).catch(() => {});
    }
  }

  // Finds the element with the visible text of the focused field, which scripts cannot reach.
  async _measureField(page) {
    const field = await this._evaluate(page, AGENT + '.control()', false);
    if (!field.objectId) return { kind: 'none' };
    const { node } = await this._send(page, 'DOM.describeNode', { objectId: field.objectId, depth: -1, pierce: true });
    const root = node.shadowRoots?.find((r) => r.shadowRootType === 'user-agent');
    const textBox = root && findTextBox(root);
    if (!textBox) return { kind: 'caret', editable: !(node.attributes || []).includes('readonly') };
    const { object } = await this._send(page, 'DOM.resolveNode', { backendNodeId: textBox.backendNodeId, executionContextId: page.world, objectGroup: page.objects });
    const { result, exceptionDetails } = await this._send(page, 'Runtime.callFunctionOn', {
      functionDeclaration: `function (win) { return ${AGENT}.measure(this, win); }`,
      objectId: object.objectId, arguments: [{ value: page.window }], returnByValue: true,
    });
    if (exceptionDetails) throw new Error('measuring failed: ' + exceptionDetails.exception?.description);
    return result.value;
  }

  // A page that hangs runs this when it wakes up. It does nothing if the deadline has passed by then.
  async _evaluate(page, expression, returnByValue) {
    const { result, exceptionDetails } = await this._send(page, 'Runtime.evaluate', {
      expression: `Date.now() > ${page.deadline} ? null : ${expression}`, contextId: page.world, returnByValue, objectGroup: page.objects,
    });
    if (exceptionDetails) throw new Error('the page agent failed: ' + exceptionDetails.exception?.description);
    return result;
  }
}

// The innermost <div> that holds text. An <input> also has one for its placeholder.
function findTextBox(node) {
  if ((node.attributes || []).includes('-webkit-input-placeholder') || (node.attributes || []).includes('placeholder')) return null;
  const children = node.children || [];
  if (node.nodeName === 'DIV' && children.some((c) => c.nodeName === '#text' || c.nodeName === 'BR')) return node;
  for (const child of children) {
    const found = findTextBox(child);
    if (found) return found;
  }
  return null;
}

module.exports = { RemoteSelection, RequestError, MAX_PASTE };
