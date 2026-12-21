// Turns one finger on the remote screen into what a phone does with it. There are no modes:
//
//   tap                      click
//   tap twice                double click (selects a word)
//   swipe                    scroll 1:1 with the finger, and coast after a flick
//   press, hold, let go      'menu': on a phone the menu for selected text, else a right click
//   press, hold, then move   drag with the left button (select text, move a slider)
//
// A swipe never presses a button, so it cannot click or select text. KasmVNC's own touch handling
// sends a left-button drag for a swipe, which is why the viewer does not use it.
//
// This file only recognizes gestures; viewer.js turns them into mouse and wheel events. It has no
// DOM access, so tests/ai_browser_gestures.test.js can run it in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GestureRecognizer = factory().GestureRecognizer;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SLOP = 10;              // px a finger may wander and still count as still
  const HOLD_MS = 500;          // Android's long-press delay
  const DOUBLE_TAP_MS = 350;
  const DOUBLE_TAP_SLOP = 30;   // px between the two taps
  const VELOCITY_WINDOW_MS = 100;
  const COAST_MS = 325;         // time constant of the slowdown after a flick
  const MIN_FLICK = 0.15;       // px/ms needed to start coasting
  const MIN_COAST = 0.02;       // px/ms at which coasting stops

  const browserClock = () => ({
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestFrame: (fn) => requestAnimationFrame(fn),
    cancelFrame: (id) => cancelAnimationFrame(id),
  });

  class GestureRecognizer {
    // emit receives {type, x, y} for tap, hold, menu, dragstart, dragmove and dragend, and
    // {type: 'scroll', x, y, dx, dy} with the distance to scroll (positive dy = further down).
    constructor(emit, clock) {
      this.emit = emit;
      this.clock = clock || browserClock();
      this.state = 'idle'; // idle | pressed | caught | scrolling | held | dragging
      this.holdTimer = null;
      this.frame = null;
      this.lastTap = null;
    }

    start(x, y) {
      const wasCoasting = this._stopCoasting();
      this.cancel(); // in case the end of the previous touch never arrived
      this.origin = { x, y };
      this.last = { x, y };
      this.samples = [];
      // A touch that stops a coasting page is not a click, but it can become a new swipe.
      this.state = wasCoasting ? 'caught' : 'pressed';
      if (!wasCoasting) this.holdTimer = this.clock.setTimeout(() => this._hold(), HOLD_MS);
    }

    move(x, y) {
      const moved = Math.hypot(x - this.origin?.x, y - this.origin?.y) > SLOP;
      if (this.state === 'pressed' || this.state === 'caught') {
        if (!moved) return;
        this._clearHold();
        this.state = 'scrolling';
        // Scroll from here, so the page does not jump by the slop.
        this.last = { x, y };
        this._sample(x, y);
      } else if (this.state === 'scrolling') {
        const dx = this.last.x - x, dy = this.last.y - y;
        this.last = { x, y };
        this._sample(x, y);
        if (dx || dy) this._scroll(dx, dy);
      } else if (this.state === 'held') {
        if (!moved) return;
        this.state = 'dragging';
        this.emit({ type: 'dragstart', ...this.origin });
        this._dragTo(x, y);
      } else if (this.state === 'dragging') {
        this._dragTo(x, y);
      }
    }

    end() {
      const state = this.state;
      this._clearHold();
      this.state = 'idle';
      if (state === 'pressed') this._tap();
      else if (state === 'held') this.emit({ type: 'menu', ...this.origin });
      else if (state === 'dragging') this.emit({ type: 'dragend', ...this.last });
      else if (state === 'scrolling') this._coast();
    }

    // A second finger, a lost touch or Hand back: stop now, and leave no button pressed.
    cancel() {
      this._clearHold();
      this._stopCoasting();
      const wasDragging = this.state === 'dragging';
      this.state = 'idle';
      if (wasDragging) this.emit({ type: 'dragend', ...this.last });
    }

    _hold() {
      this.holdTimer = null;
      this.state = 'held';
      this.emit({ type: 'hold', ...this.origin });
    }

    _clearHold() {
      if (this.holdTimer !== null) this.clock.clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }

    _tap() {
      const now = this.clock.now();
      const prev = this.lastTap;
      const isSecond = prev && now - prev.at < DOUBLE_TAP_MS &&
        Math.hypot(this.origin.x - prev.x, this.origin.y - prev.y) < DOUBLE_TAP_SLOP;
      // Fingers never hit the same pixel twice, and browsers need that for a double click.
      const point = isSecond ? { x: prev.x, y: prev.y } : { ...this.origin };
      this.lastTap = isSecond ? null : { ...point, at: now };
      this.emit({ type: 'tap', ...point });
    }

    _dragTo(x, y) {
      this.last = { x, y };
      this.emit({ type: 'dragmove', x, y });
    }

    // Scrolling stays on the element under the first touch, as on a phone.
    _scroll(dx, dy) { this.emit({ type: 'scroll', ...this.origin, dx, dy }); }

    _sample(x, y) {
      const t = this.clock.now();
      this.samples.push({ t, x, y });
      while (this.samples[0].t < t - VELOCITY_WINDOW_MS) this.samples.shift();
    }

    _coast() {
      let t = this.clock.now();
      const recent = this.samples.filter((s) => s.t >= t - VELOCITY_WINDOW_MS);
      if (recent.length < 2) return;
      const first = recent[0], newest = recent[recent.length - 1];
      const ms = Math.max(1, t - first.t);
      let vx = (first.x - newest.x) / ms, vy = (first.y - newest.y) / ms;
      if (Math.hypot(vx, vy) < MIN_FLICK) return;
      const step = () => {
        const now = this.clock.now();
        const dt = Math.min(64, now - t);
        t = now;
        this._scroll(vx * dt, vy * dt);
        const slow = Math.exp(-dt / COAST_MS);
        vx *= slow; vy *= slow;
        this.frame = Math.hypot(vx, vy) > MIN_COAST ? this.clock.requestFrame(step) : null;
      };
      this.frame = this.clock.requestFrame(step);
    }

    _stopCoasting() {
      if (this.frame === null) return false;
      this.clock.cancelFrame(this.frame);
      this.frame = null;
      return true;
    }
  }

  return { GestureRecognizer };
});
