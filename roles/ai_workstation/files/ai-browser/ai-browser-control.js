// Who may use the AI browser from the viewer: nobody ('viewonly') or the viewer ('interactive').
// Loaded by ai-browser-proxy.
//
// The KasmVNC server does the enforcing. It checks these parameters for every input message it
// receives, so a modified page or a raw connection gets nowhere while they are off. This class
// keeps the mode and the server in step, and fails closed: if the server cannot be confirmed to be
// read-only, no viewer is let in at all.
'use strict';

const INPUT_PARAMS = ['AcceptKeyEvents', 'AcceptPointerEvents', 'AcceptCutText', 'SendCutText'];

class NotInControl extends Error {
  constructor() { super('press Take over first'); }
}

class ViewerControl {
  // deps:
  //   setParam(name, '0' | '1'), getParam(name)  change and read a live server parameter
  //   dropViewers()      disconnect every viewer; the server then releases the keys they held
  //   releasePointer()   release a mouse button left pressed; the server does not do it by itself
  //   save(mode, endedBy)  record the mode for agents, or throw; endedBy says what ended a takeover
  //   log(message)
  constructor(deps) {
    this.deps = deps;
    this.mode = 'viewonly';
    this.locked = false; // true once the server is confirmed to ignore viewer input
    this.recorded = false; // true once agents can read that the mode is viewonly
    this.lockRequests = 0; // switches to read-only that have been asked for and not finished
    this.endedBy = null; // why the last takeover ended, until that has been recorded
    this.queue = Promise.resolve();
  }

  // Makes the server read-only, whatever state it was in. Used at startup.
  lock() { return this._run(() => this._lock(null)); }

  // endedBy: what asked for read-only, such as 'viewer-button'.
  setMode(mode, endedBy = null) {
    if (mode === 'viewonly') {
      this.lockRequests++;
      return this._run(() => this._lock(endedBy)).finally(() => { this.lockRequests--; });
    }
    if (mode === 'interactive') return this._run(() => this._unlock());
    return Promise.reject(new Error('unknown mode'));
  }

  // Waits for a running switch to finish, then calls connect() if a viewer may connect now. It is
  // called before the next switch starts, so that dropViewers() can never miss the new viewer.
  admitViewer(connect = () => {}) {
    return this._run(async () => {
      if (this.mode === 'viewonly' && !this.locked) await this._lock(null);
      connect();
      return true;
    }).catch(() => false);
  }

  // Runs task() if someone is in control, for what the KasmVNC server cannot check because it goes
  // to Chrome directly. A hand back waits for the one that is running, and cancels all that have
  // not begun: a page that hangs must not keep the person in control.
  whileInControl(task) {
    return this._run(() => {
      if (this.mode !== 'interactive' || this.lockRequests) throw new NotInControl();
      return task();
    });
  }

  // Finishes a switch to read-only that failed. Does nothing if there is none, or someone took over.
  retryLock() {
    return this._run(async () => {
      if (this.mode !== 'viewonly') return;
      if (!this.locked) await this._lock(null);
      else if (!this.recorded) this._recordViewonly();
    });
  }

  _run(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  async _lock(endedBy) {
    this.mode = 'viewonly';
    this.locked = false;
    this.endedBy = endedBy || this.endedBy;
    this.deps.dropViewers();
    // The server ignores button releases once the pointer is off, so this has to come first.
    await Promise.resolve(this.deps.releasePointer()).catch((e) => this.deps.log('could not release the pointer: ' + e.message));
    await this._apply('0');
    this.locked = true;
    this._recordViewonly();
  }

  // Failing to record is no reason to fail: input is off, and agents only wait longer than needed.
  _recordViewonly() {
    this.recorded = false;
    try {
      this.deps.save('viewonly', this.endedBy);
      this.recorded = true;
      this.endedBy = null;
    } catch (e) {
      this.deps.log('could not record the mode: ' + e.message);
    }
  }

  async _unlock() {
    this.locked = false;
    this.endedBy = null;
    try {
      // Agents read this before they type, so they have to know first. If they cannot, nobody takes over.
      this.deps.save('interactive', null);
      await this._apply('1');
    } catch (e) {
      await this._lock(null);
      throw e;
    }
    this.mode = 'interactive';
  }

  // vncconfig exits 0 even when it could not set a parameter, so every value is read back. All of
  // them are attempted before failing, so that one bad parameter cannot leave the others on.
  async _apply(value) {
    const wrong = [];
    for (const name of INPUT_PARAMS) {
      try {
        await this.deps.setParam(name, value);
        const got = await this.deps.getParam(name);
        if (got !== value) wrong.push(name + ' is ' + got);
      } catch (e) {
        wrong.push(name + ': ' + e.message);
      }
    }
    if (wrong.length) throw new Error('KasmVNC did not switch input ' + (value === '1' ? 'on' : 'off') + ' (' + wrong.join(', ') + ')');
  }
}

module.exports = { ViewerControl, NotInControl, INPUT_PARAMS };
