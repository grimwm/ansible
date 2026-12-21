// Tests for the read-only / in-control switch of the AI browser viewer (ai-browser-control.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ViewerControl, NotInControl, INPUT_PARAMS } = require('../../files/ai-browser/ai-browser-control.js');

function setup(overrides = {}) {
  const params = {};
  const log = [];
  const deps = {
    setParam: async (name, value) => { params[name] = value; log.push(name + '=' + value); },
    getParam: async (name) => params[name],
    dropViewers: () => log.push('drop'),
    releasePointer: async () => { log.push('release'); },
    save: (mode, endedBy) => log.push('save ' + mode + (endedBy ? ' ' + endedBy : '')),
    log: () => {},
    ...overrides,
  };
  return { control: new ViewerControl(deps), params, log };
}
const allSet = (params, value) => INPUT_PARAMS.every((p) => params[p] === value);

test('blocks viewers until the server is confirmed read-only', async () => {
  const { control, params } = setup();
  assert.equal(control.mode, 'viewonly');
  assert.equal(await control.admitViewer(), true);
  assert.ok(allSet(params, '0'), 'a viewer is only let in after every input parameter is off');
});

test('covers pointer, keyboard and clipboard in both directions', () => {
  assert.deepEqual([...INPUT_PARAMS].sort(), ['AcceptCutText', 'AcceptKeyEvents', 'AcceptPointerEvents', 'SendCutText']);
});

test('take over switches input on, hand back switches it off again', async () => {
  const { control, params, log } = setup();
  await control.lock();
  await control.setMode('interactive');
  assert.equal(control.mode, 'interactive');
  assert.ok(allSet(params, '1'));
  log.length = 0;
  await control.setMode('viewonly', 'viewer-button');
  assert.equal(control.mode, 'viewonly');
  assert.ok(allSet(params, '0'));
  // Dropping viewers releases held keys; the pointer must be released while it is still accepted.
  assert.ok(log.indexOf('drop') < log.indexOf('release'));
  assert.ok(log.indexOf('release') < log.indexOf('AcceptPointerEvents=0'));
  assert.ok(log.includes('save viewonly viewer-button'));
});

test('a take over that only half works ends read-only', async () => {
  let fail = true;
  const params = {};
  const { control } = setup({
    setParam: async (name, value) => { if (!(fail && name === 'AcceptKeyEvents' && value === '1')) params[name] = value; },
    getParam: async (name) => params[name],
  });
  await control.lock();
  await assert.rejects(control.setMode('interactive'), /AcceptKeyEvents/);
  assert.equal(control.mode, 'viewonly');
  assert.ok(allSet(params, '0'));
  fail = false;
  await control.setMode('interactive');
  assert.equal(control.mode, 'interactive');
});

test('if read-only cannot be confirmed, nobody is let in until it can', async () => {
  const params = {};
  let stuck = false;
  const { control } = setup({
    setParam: async (name, value) => { if (!(stuck && value === '0')) params[name] = value; },
    getParam: async (name) => params[name],
  });
  await control.setMode('interactive');
  stuck = true;
  await assert.rejects(control.setMode('viewonly'));
  assert.equal(control.mode, 'viewonly');
  assert.equal(await control.admitViewer(), false);
  stuck = false;
  assert.equal(await control.admitViewer(), true);
  assert.ok(allSet(params, '0'));
});

test('a failed pointer release does not stop the hand back', async () => {
  const { control, params } = setup({ releasePointer: async () => { throw new Error('no connection'); } });
  await control.setMode('interactive');
  await control.setMode('viewonly');
  assert.ok(allSet(params, '0'));
});

test('viewers wait while a switch is running, and switches run one at a time', async () => {
  const order = [];
  const { control } = setup({ releasePointer: () => new Promise((r) => setTimeout(() => { order.push('released'); r(); }, 20)) });
  await control.setMode('interactive');
  const back = control.setMode('viewonly').then(() => order.push('back'));
  const viewer = control.admitViewer().then((ok) => order.push('viewer ' + ok));
  const again = control.setMode('interactive').then(() => order.push('again'));
  await Promise.all([back, viewer, again]);
  assert.deepEqual(order, ['released', 'back', 'viewer true', 'again']);
});

test('a viewer admitted just before a hand back is connected in time to be dropped', async () => {
  const { control, log } = setup();
  await control.lock();
  log.length = 0;
  const entered = control.setMode('interactive');
  const admitted = control.admitViewer(() => log.push('connected'));
  await Promise.all([entered, admitted, control.setMode('viewonly')]);
  assert.ok(log.indexOf('connected') >= 0);
  assert.ok(log.indexOf('connected') < log.lastIndexOf('drop'), log.join());
});

test('a takeover is recorded before input is on, and fails if it cannot be recorded', async () => {
  const { control, log } = setup();
  await control.lock();
  log.length = 0;
  await control.setMode('interactive');
  assert.ok(log.indexOf('save interactive') < log.indexOf('AcceptKeyEvents=1'), log.join());

  const broken = setup({ save: (mode) => { if (mode === 'interactive') throw new Error('disk full'); } });
  await broken.control.lock();
  await assert.rejects(broken.control.setMode('interactive'), /disk full/);
  assert.equal(broken.control.mode, 'viewonly');
  assert.ok(allSet(broken.params, '0'));
});

test('a hand back that failed is finished by a retry, which then records it', async () => {
  const params = {};
  let fail = false;
  const { control, log } = setup({
    setParam: async (name, value) => { if (fail) throw new Error('no answer'); params[name] = value; },
    getParam: async (name) => params[name],
  });
  await control.lock();
  await control.setMode('interactive');
  fail = true;
  await assert.rejects(control.setMode('viewonly', 'abandoned'), /no answer/);
  assert.ok(!log.includes('save viewonly abandoned'));
  await assert.rejects(control.retryLock());
  fail = false;
  await control.retryLock();
  assert.ok(allSet(params, '0'));
  assert.ok(log.includes('save viewonly abandoned'));
  // Nothing to retry now, and a running takeover is left alone.
  const entered = control.setMode('interactive');
  await Promise.all([entered, control.retryLock()]);
  assert.equal(control.mode, 'interactive');
});

test('a hand back that could not be recorded is recorded by a retry', async () => {
  let full = false;
  const saved = [];
  const { control } = setup({ save: (mode, endedBy) => { if (full) throw new Error('disk full'); saved.push([mode, endedBy]); } });
  await control.lock();
  await control.setMode('interactive');
  full = true;
  await control.setMode('viewonly', 'abandoned');
  await control.retryLock();
  full = false;
  await control.retryLock();
  assert.deepEqual(saved.at(-1), ['viewonly', 'abandoned']);
  const count = saved.length;
  await control.retryLock();
  assert.equal(saved.length, count, 'nothing left to retry');
});

test('rejects unknown modes', async () => {
  await assert.rejects(setup().control.setMode('root'), /unknown mode/);
});

test('work for the person in control runs only while they are', async () => {
  const { control } = setup();
  await control.lock();
  const ran = [];
  await assert.rejects(control.whileInControl(async () => ran.push('watching')), NotInControl);
  await control.setMode('interactive');
  assert.equal(await control.whileInControl(async () => { ran.push('in control'); return 5; }), 5);
  // Handing back waits for work that has begun, and nothing begins after it.
  let finish;
  const slow = control.whileInControl(() => new Promise((r) => { finish = () => { ran.push('finished'); r(); }; }));
  await new Promise((r) => setTimeout(r, 5));
  const back = control.setMode('viewonly').then(() => ran.push('handed back'));
  const late = assert.rejects(control.whileInControl(async () => ran.push('late')), NotInControl);
  await new Promise((r) => setTimeout(r, 5));
  finish();
  await Promise.all([slow, back, late]);
  assert.deepEqual(ran, ['in control', 'finished', 'handed back']);
});

test('hand back overtakes everything that has not begun', async () => {
  const { control } = setup();
  await control.lock();
  await control.setMode('interactive');
  let begun = 0, finish, hasBegun;
  const started = new Promise((r) => { hasBegun = r; });
  const task = () => { begun++; hasBegun(); return new Promise((r) => { finish = r; }); };
  const work = Array.from({ length: 10 }, () => control.whileInControl(task).catch((e) => e));
  await started;
  let isOver = false;
  const back = control.setMode('viewonly').then(() => { isOver = true; });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(isOver, false, 'waits for the one that runs');
  finish();
  await back;
  assert.equal(begun, 1);
  assert.equal((await Promise.all(work)).filter((e) => e instanceof NotInControl).length, 9);
  await control.setMode('interactive');
  assert.equal(await control.whileInControl(async () => 1), 1);
});
