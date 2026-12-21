// Tests for ai-browser-proxy with a fake KasmVNC: a vncconfig script that keeps its parameters in a
// file, and a TCP server that records what reaches it.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PROXY = path.resolve(__dirname, '../../files/ai-browser/ai-browser-proxy');
const FAKE_VNCCONFIG = `#!/usr/bin/env bash
# vncconfig -display :N -set name=value | -get name
dir="$(dirname "$0")"
[ -e "$dir/broken" ] && { echo "unable to open display" >&2; exit 1; }
if [ "$3" = -set ]; then echo "\${4#*=}" > "$dir/param-\${4%%=*}"; else cat "$dir/param-$4"; fi
`;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function start(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-browser-proxy-'));
  const bin = path.join(dir, 'kasm/usr/bin'), www = path.join(dir, 'kasm/usr/share/kasmvnc/www');
  for (const d of [bin, www, path.join(dir, 'state/kasmvnc')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'vncconfig'), FAKE_VNCCONFIG, { mode: 0o755 });
  fs.writeFileSync(path.join(www, 'vnc.html'), 'kasm client');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'private');
  fs.writeFileSync(path.join(dir, 'state/kasmvnc/password'), 'pw\n');
  const params = () => Object.fromEntries(fs.readdirSync(bin).filter((f) => f.startsWith('param-'))
    .map((f) => [f.slice(6), fs.readFileSync(path.join(bin, f), 'utf8').trim()]));

  const requests = [], open = new Set();
  const vnc = net.createServer((s) => {
    open.add(s);
    s.on('error', () => {}).on('close', () => open.delete(s));
    s.once('data', (d) => { requests.push(d.toString('latin1')); s.write('HTTP/1.1 101 Switching Protocols\r\n\r\n'); });
  });
  await new Promise((r) => vnc.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const child = spawn(process.execPath, [PROXY], {
    env: { ...process.env, AI_BROWSER_PORT: port, AI_BROWSER_VNC_PORT: vnc.address().port, AI_BROWSER_DISPLAY: ':0',
      AI_BROWSER_STATE: path.join(dir, 'state'), AI_BROWSER_KASMVNC: path.join(dir, 'kasm'), AI_BROWSER_CDP_PORT: await freePort(), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); vnc.close(); for (const s of open) s.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => child.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); }));
  requests.length = 0;

  const request = (method, url, { body, headers } = {}) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).on('error', reject).end(body);
  });
  const setMode = (mode, headers) => request('POST', '/api/mode', { body: JSON.stringify({ mode }), headers });
  const viewer = (headers = {}, url = '/websockify') => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.closed_ = new Promise((r) => s.on('close', r));
    s.on('error', () => {});
    s.once('data', (d) => resolve({ socket: s, status: Number(String(d).split(' ')[1]) }));
    s.write(`GET ${url} HTTP/1.1\r\n` + Object.entries({ Host: `127.0.0.1:${port}`, Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
  });
  return { child, dir, bin, port, params, requests, request, setMode, viewer, state: path.join(dir, 'state') };
}
const OFF = { AcceptKeyEvents: '0', AcceptPointerEvents: '0', AcceptCutText: '0', SendCutText: '0' };
const ON = { AcceptKeyEvents: '1', AcceptPointerEvents: '1', AcceptCutText: '1', SendCutText: '1' };

test('starts read-only, switches both ways and records it for agents', async (t) => {
  const p = await start(t);
  assert.deepEqual(p.params(), OFF);
  assert.equal(JSON.parse((await p.request('GET', '/api/mode')).text).mode, 'viewonly');
  assert.equal((await p.setMode('interactive')).status, 200);
  assert.deepEqual(p.params(), ON);
  assert.equal(fs.readFileSync(path.join(p.state, 'vnc-mode'), 'utf8'), 'interactive\n');
  assert.ok(!fs.existsSync(path.join(p.state, 'last-done.json')));
  const done = JSON.parse((await p.setMode('viewonly')).text);
  assert.equal(done.mode, 'viewonly');
  assert.ok(Date.parse(done.lastDone.at));
  assert.deepEqual(p.params(), OFF);
});

test('hand back disconnects viewers; take over does not', async (t) => {
  const p = await start(t);
  const { socket, status } = await p.viewer();
  assert.equal(status, 101);
  await p.setMode('interactive');
  assert.ok(!socket.destroyed);
  await p.setMode('viewonly');
  await socket.closed_;
});

test('adds the password and passes on nothing else from the browser', async (t) => {
  const p = await start(t);
  const { socket } = await p.viewer({ Cookie: 'CF_Authorization=x', Authorization: 'Basic ZXZpbA==', 'Sec-WebSocket-Extensions': 'permessage-deflate' });
  const seen = p.requests.at(-1);
  assert.match(seen, new RegExp('Authorization: Basic ' + Buffer.from('viewer:pw').toString('base64')));
  assert.doesNotMatch(seen, /Cookie|ZXZpbA|permessage/);
  socket.destroy();
});

test('refuses other sites', async (t) => {
  const p = await start(t);
  const origin = { Origin: 'https://evil.example' };
  assert.equal((await p.setMode('interactive', origin)).status, 403);
  assert.equal((await p.viewer(origin)).status, 403);
  assert.equal((await p.viewer({}, '/elsewhere')).status, 404);
  assert.deepEqual(p.params(), OFF);
  assert.equal((await p.setMode('interactive', { Origin: `http://127.0.0.1:${p.port}` })).status, 200);
});

test('refuses a site whose name was pointed at this machine', async (t) => {
  const p = await start(t);
  const rebound = { Host: `evil.example:${p.port}`, Origin: `http://evil.example:${p.port}` };
  assert.equal((await p.setMode('interactive', rebound)).status, 403);
  assert.equal((await p.request('GET', '/', { headers: rebound })).status, 403);
  assert.equal((await p.viewer(rebound)).status, 403);
  assert.deepEqual(p.params(), OFF);
  // Through the tunnel the name comes without a port; on this machine it is a loopback name.
  const tunnel = { Host: 'viewer.example', Origin: 'https://viewer.example' };
  assert.equal((await p.setMode('viewonly', tunnel)).status, 200);
  assert.equal((await p.viewer(tunnel)).status, 101);
  assert.equal((await p.request('GET', '/', { headers: { Host: `localhost:${p.port}` } })).status, 200);
});

test('an abandoned takeover ends even if KasmVNC did not answer at first', async (t) => {
  const p = await start(t, { AI_BROWSER_ABANDONED_MS: '300' });
  await p.setMode('interactive');
  fs.writeFileSync(path.join(p.bin, 'broken'), '');
  await sleep(1500);
  assert.equal(fs.readFileSync(path.join(p.state, 'vnc-mode'), 'utf8'), 'interactive\n');
  fs.rmSync(path.join(p.bin, 'broken'));
  await sleep(1500);
  assert.deepEqual(p.params(), OFF);
  assert.equal(fs.readFileSync(path.join(p.state, 'vnc-mode'), 'utf8'), 'viewonly\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.state, 'last-done.json'), 'utf8')).source, 'abandoned');
});

test('stopping the proxy ends a takeover', async (t) => {
  const p = await start(t);
  await p.setMode('interactive');
  p.child.kill();
  await new Promise((r) => p.child.on('exit', r));
  assert.deepEqual(p.params(), OFF);
  assert.equal(fs.readFileSync(path.join(p.state, 'vnc-mode'), 'utf8'), 'viewonly\n');
});

test('survives a path that no file can have', async (t) => {
  const p = await start(t);
  for (const target of ['/%00', 'http://evil.example/', '*', 'x']) {
    assert.equal((await p.request('GET', target)).status, 400, target);
  }
  assert.equal((await p.request('GET', '/healthz')).status, 200);
});

test('rejects bad requests', async (t) => {
  const p = await start(t);
  assert.equal((await p.setMode('root')).status, 400);
  assert.equal((await p.request('POST', '/api/mode', { body: 'null' })).status, 400);
  assert.equal((await p.request('DELETE', '/api/mode')).status, 405);
  assert.equal((await p.request('GET', '/%zz')).status, 400);
});

test('serves both sites and nothing outside them', async (t) => {
  const p = await start(t);
  const page = await p.request('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.equal((await p.request('GET', '/kasm/vnc.html?x=1')).text, 'kasm client');
  for (const url of ['/kasm/../../../../../outside.txt', '/kasm/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/outside.txt', '/../ai-browser-proxy', '/kasm//etc/passwd']) {
    assert.ok([403, 404].includes((await p.request('GET', url)).status), url);
  }
});

test('lets nobody in while read-only cannot be confirmed', async (t) => {
  const p = await start(t);
  await p.setMode('interactive');
  fs.writeFileSync(path.join(p.bin, 'broken'), '');
  const reply = await p.setMode('viewonly');
  assert.equal(reply.status, 500);
  assert.equal(JSON.parse(reply.text).mode, 'viewonly');
  assert.equal((await p.viewer()).status, 503);
  fs.rmSync(path.join(p.bin, 'broken'));
  assert.equal((await p.viewer()).status, 101);
  assert.deepEqual(p.params(), OFF);
});

test('an abandoned takeover ends by itself, a watched one does not', async (t) => {
  const p = await start(t, { AI_BROWSER_ABANDONED_MS: '300' });
  const { socket } = await p.viewer();
  await p.setMode('interactive');
  await sleep(900);
  assert.deepEqual(p.params(), ON);
  socket.destroy();
  await sleep(1500);
  assert.deepEqual(p.params(), OFF);
});

test('only the person in control may change the layout or use the selection and the clipboard', async (t) => {
  const p = await start(t);
  const post = (url, body, headers) => p.request('POST', url, { body: JSON.stringify(body), headers });
  const requests = [['/api/layout', { layout: 'mobile', width: 412 }], ['/api/layout', { layout: 'desktop' }],
    ...['get', 'word', 'extend', 'selectall', 'copy', 'cut', 'clear'].map((action) => ['/api/selection', { action, x: 1, y: 1, edge: 'end' }]),
    ['/api/selection', { action: 'paste', text: 'x' }]];
  const refused = async (label) => {
    for (const [url, body] of requests) {
      const reply = await post(url, body);
      assert.equal(reply.status, 403, label + ' ' + JSON.stringify(body));
      assert.equal(JSON.parse(reply.text).mode, 'viewonly');
    }
  };
  await refused('watching');
  await p.setMode('interactive');
  for (const [url, body] of requests) assert.notEqual((await post(url, body)).status, 403, JSON.stringify(body));
  for (const url of ['/api/layout', '/api/selection']) {
    assert.equal((await post(url, { action: 'get', layout: 'desktop' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await p.request('GET', url)).status, 405);
    assert.equal((await p.request('POST', url, { body: '{' })).status, 400);
    assert.equal((await post(url, { nonsense: true })).status, 400);
  }
  await p.setMode('viewonly');
  await refused('after hand back');
});

test('works without Chrome: watching and taking over do not depend on it', async (t) => {
  const p = await start(t);
  const { socket, status } = await p.viewer({}, '/websockify?layout=mobile&width=412');
  assert.equal(status, 101);
  await sleep(700);
  assert.equal((await p.setMode('interactive')).status, 200);
  assert.equal((await p.request('POST', '/api/selection', { body: '{"action":"get"}' })).status, 502);
  assert.deepEqual(JSON.parse((await p.request('GET', '/api/mode')).text).layout, { layout: 'mobile', scale: 1, stale: false });
  assert.ok(!socket.destroyed);
  // What the viewer asked for is for the proxy; KasmVNC gets the plain path.
  assert.match(p.requests.at(-1), /^GET \/websockify HTTP/);
});

test('a request may be split anywhere, also inside a letter', async (t) => {
  const p = await start(t);
  await p.setMode('interactive');
  // The longest text that may be pasted. A letter that breaks in two would make it too long (400).
  const body = Buffer.from(JSON.stringify({ action: 'paste', text: 'ü' + 'x'.repeat(199999) }));
  const split = body.indexOf('ü') + 1;
  const status = await new Promise((resolve) => {
    const socket = net.connect(p.port, '127.0.0.1');
    socket.once('data', (d) => { resolve(Number(String(d).split(' ')[1])); socket.destroy(); });
    socket.write(`POST /api/selection HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Length: ${body.length}\r\n\r\n`);
    socket.write(body.subarray(0, split));
    setTimeout(() => socket.write(body.subarray(split)), 50);
  });
  assert.equal(status, 502, 'accepted, and then there is no Chrome');
});
