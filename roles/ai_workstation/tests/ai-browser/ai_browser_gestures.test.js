// Tests for the phone gesture recognizer of the AI browser viewer (web/gestures.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { GestureRecognizer } = require('../../files/ai-browser/web/gestures.js');

// A recognizer on a fake clock: advance(ms) runs the timers and animation frames that fall due.
function setup() {
  let now = 0, id = 0;
  const due = new Map();
  const events = [];
  const at = (fn, ms) => { due.set(++id, { fn, at: now + ms }); return id; };
  const g = new GestureRecognizer((e) => events.push(e), {
    now: () => now,
    setTimeout: at,
    clearTimeout: (i) => due.delete(i),
    requestFrame: (fn) => at(fn, 16),
    cancelFrame: (i) => due.delete(i),
  });
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      due.delete(next[0]);
      now = next[1].at;
      next[1].fn(now);
    }
    now = end;
  };
  return { g, events, advance, types: () => events.map((e) => e.type) };
}
const sum = (events, key) => events.reduce((n, e) => n + (e[key] || 0), 0);

test('a quick touch is one tap where the finger went down', () => {
  const { g, events, advance } = setup();
  g.start(100, 200); advance(80); g.move(103, 202); g.end(); advance(2000);
  assert.deepEqual(events, [{ type: 'tap', x: 100, y: 200 }]);
});

test('a second tap nearby lands on the first point, so the browser sees a double click', () => {
  const { g, events, advance } = setup();
  g.start(100, 200); advance(50); g.end(); advance(120);
  g.start(112, 190); advance(50); g.end(); advance(2000);
  g.start(112, 190); advance(50); g.end();
  assert.deepEqual(events.map((e) => [e.x, e.y]), [[100, 200], [100, 200], [112, 190]]);
});

test('a swipe only ever scrolls, following the finger one to one', () => {
  const { g, events, advance, types } = setup();
  g.start(100, 400); advance(10);
  for (let y = 390; y >= 200; y -= 10) { g.move(100, y); advance(16); }
  advance(200); // the finger rests before lifting, so there is no momentum
  g.end(); advance(2000);
  assert.deepEqual([...new Set(types())], ['scroll']);
  // The slop that decides "this is a swipe" is not scrolled, so the page does not jump.
  assert.equal(sum(events, 'dy'), 180);
  assert.ok(events.every((e) => e.x === 100 && e.y === 400), 'scrolls the element under the first touch');
});

test('a flick keeps scrolling after release, slows down and stops', () => {
  const { g, events, advance } = setup();
  g.start(100, 400);
  for (let y = 380; y >= 260; y -= 20) { advance(16); g.move(100, y); }
  g.end();
  const before = events.length;
  advance(5000);
  const coast = events.slice(before);
  assert.ok(coast.length > 10 && coast.every((e) => e.type === 'scroll' && e.dy >= 0));
  assert.ok(coast[0].dy > coast[coast.length - 1].dy);
  const count = events.length;
  advance(5000);
  assert.equal(events.length, count);
});

test('touching the screen stops a coasting page without clicking it', () => {
  const { g, events, advance } = setup();
  g.start(100, 400);
  for (let y = 380; y >= 260; y -= 20) { advance(16); g.move(100, y); }
  g.end(); advance(100);
  const count = events.length;
  g.start(100, 300); advance(60); g.end(); advance(3000);
  assert.equal(events.length, count);
});

test('a long press without moving opens the context menu on release', () => {
  const { g, events, advance } = setup();
  g.start(50, 60); advance(700); g.move(53, 60); g.end();
  assert.deepEqual(events, [{ type: 'hold', x: 50, y: 60 }, { type: 'menu', x: 50, y: 60 }]);
});

test('a long press then moving drags from the pressed point', () => {
  const { g, events, advance } = setup();
  g.start(50, 60); advance(700); g.move(80, 60); g.move(120, 64); g.end(); advance(2000);
  assert.deepEqual(events, [
    { type: 'hold', x: 50, y: 60 },
    { type: 'dragstart', x: 50, y: 60 },
    { type: 'dragmove', x: 80, y: 60 },
    { type: 'dragmove', x: 120, y: 64 },
    { type: 'dragend', x: 120, y: 64 },
  ]);
});

test('cancelling mid-drag releases the button; cancelling anything else does nothing', () => {
  const a = setup();
  a.g.start(50, 60); a.advance(700); a.g.move(80, 60); a.g.cancel(); a.advance(2000); a.g.end();
  assert.equal(a.types().filter((t) => t === 'dragend').length, 1);
  const b = setup();
  b.g.start(50, 60); b.advance(100); b.g.cancel(); b.g.end(); b.advance(2000);
  assert.deepEqual(b.events, []);
});

test('a new touch releases a drag whose end got lost', () => {
  const { g, advance, types } = setup();
  g.start(100, 200); advance(700); g.move(140, 200);
  g.start(50, 50); advance(50); g.end();
  assert.deepEqual(types(), ['hold', 'dragstart', 'dragmove', 'dragend', 'tap']);
});
