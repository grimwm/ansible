#!/usr/bin/env python3
"""Tests for the AI tmux helpers: ai-tmux-ensure, ai-watch, ai-watch-relay,
ai-log and ai.conf.

Everything runs on a throwaway tmux server (tmux -L aitest-<pid>) with a
throwaway HOME, using the scripts and the ai.conf of this repository. The
real AI server (socket "ai") and the files in your home are never touched.

A watcher is driven the way a person drives it: ai-watch runs on a pseudo
terminal and the test writes the bytes a terminal would send for each key,
mouse event or paste. Each window of the test server runs a "sink", a cat
that appends whatever reaches the pane to a file, so "did a keystroke reach
the pane" is a check of that file.

Run:  python3 roles/ai_workstation/tests/test_ai_tmux.py     (or: make test)
Needs tmux 3.2 or newer and python3; no other packages.
"""

import fcntl
import importlib.machinery
import importlib.util
import os
import pty
import random
import re
import select
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import termios
import time

ROLE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOCKET = "aitest-%d" % os.getpid()
WINDOWS = ("claude", "muse", "shell")
PREFIX = b"\x13"  # C-s, the prefix ai.conf sets

# Bytes a terminal sends (SGR mouse reporting, 1-based column;row).
WHEEL_UP = b"\x1b[<64;10;5M"
WHEEL_DOWN = b"\x1b[<65;10;5M"
MIDDLE_CLICK = b"\x1b[<1;10;5M\x1b[<1;10;5m"
RIGHT_CLICK = b"\x1b[<2;10;5M\x1b[<2;10;5m"
LEFT_CLICK = b"\x1b[<0;10;5M\x1b[<0;10;5m"
DRAG = b"\x1b[<0;5;5M\x1b[<32;9;5M\x1b[<32;14;5M"
DRAG_END = b"\x1b[<0;14;5m"
BRACKETED_PASTE_ON = b"\x1b[?2004h"
PASTE_START = b"\x1b[200~"
PASTE_END = b"\x1b[201~"

failures = []
checks = 0


def check(ok, what):
    global checks
    checks += 1
    print("  %s  %s" % ("ok  " if ok else "FAIL", what))
    if not ok:
        failures.append(what)


def wait_for(condition, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if condition():
            return True
        time.sleep(0.05)
    return bool(condition())


class Env:
    """A throwaway HOME with the helpers installed the way the role does."""

    def __init__(self, socket):
        self.socket = socket
        self.root = tempfile.mkdtemp(prefix="ai-tmux-test-")
        self.home = os.path.join(self.root, "home")
        self.bin = os.path.join(self.home, ".local", "bin")
        self.logs = os.path.join(self.home, ".local", "state", "ai-logs")
        self.sinks = os.path.join(self.root, "sinks")
        for path in (self.bin, self.sinks):
            os.makedirs(path)
        self.conf = os.path.join(ROLE, "templates", "ai.conf.j2")
        for name in ("ai-watch", "ai-watch-relay", "ai-log"):
            shutil.copy(os.path.join(ROLE, "files", name), self.bin)
            os.chmod(os.path.join(self.bin, name), 0o755)
        self.render_ensure()
        self.env = {
            "HOME": self.home,
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "TERM": "xterm-256color",
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "SHELL": "/bin/sh",
            "AI_TMUX_SOCKET": socket,
            "AI_TMUX_CONF": self.conf,
            "AI_TMUX_LOG_DIR": self.logs,
            "AI_TMUX_REPO_DIR": os.path.join(self.root, "repo"),
        }

    def render_ensure(self):
        """Stand in for Ansible: the template has one Jinja expression, the
        default start directory."""
        with open(os.path.join(ROLE, "templates", "ai-tmux-ensure.j2")) as f:
            text = f.read()
        text = re.sub(r"\{%.*%\}", "$HOME/Documents/Repositories", text)
        if "{%" in text or "{{" in text or "{#" in text:
            raise SystemExit("ai-tmux-ensure.j2: Jinja left after rendering; "
                             "update render_ensure() in this test")
        path = os.path.join(self.bin, "ai-tmux-ensure")
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, 0o755)

    def run(self, *argv, **kwargs):
        return subprocess.run(list(argv), env=self.env, capture_output=True,
                              text=True, **kwargs)

    def tmux(self, *args):
        result = self.run("tmux", "-L", self.socket, *args)
        return result.stdout.rstrip("\n")

    def ensure(self):
        result = self.run(os.path.join(self.bin, "ai-tmux-ensure"))
        if result.returncode != 0:
            print(result.stdout, result.stderr)
        return result

    def fmt(self, target, fmt):
        return self.tmux("display-message", "-p", "-t", target, fmt)

    def sink(self, window):
        path = os.path.join(self.sinks, window)
        try:
            with open(path, "rb") as f:
                return f.read()
        except FileNotFoundError:
            return b""

    def start_sinks(self):
        """Run in each window a cat that records what reaches the pane, after
        300 lines of scrollback and with bracketed paste on, as an agent's
        terminal program has it."""
        for window in WINDOWS:
            path = os.path.join(self.sinks, window)
            self.tmux("send-keys", "-t", "=main:=%s" % window,
                      "stty -echo; seq 1 300; printf '\\033[?2004h'; "
                      "echo READY-%s; exec cat >> %s" % (window, path), "Enter")
        for window in WINDOWS:
            wait_for(lambda: "READY-%s" % window in self.tmux(
                "capture-pane", "-p", "-t", "=main:=%s" % window))
        time.sleep(0.2)

    def kill(self):
        socket_path = self.tmux("display-message", "-p", "#{socket_path}")
        self.run("tmux", "-L", self.socket, "kill-server")
        if os.path.basename(socket_path) == self.socket:
            try:
                os.unlink(socket_path)
            except OSError:
                pass
        shutil.rmtree(self.root, ignore_errors=True)


class Terminal:
    """A program on a pseudo terminal, written to as a terminal would."""

    def __init__(self, env, argv, rows=30, cols=100):
        self.output = b""
        self.status = None
        size = struct.pack("HHHH", rows, cols, 0, 0)
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, size)
            os.execvpe(argv[0], argv, env.env)

    def read(self, seconds=0.2):
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([self.fd], [], [], 0.05)
            if ready:
                try:
                    data = os.read(self.fd, 65536)
                except OSError:
                    return
                if not data:
                    return
                self.output += data

    def resize(self, rows, cols):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ,
                    struct.pack("HHHH", rows, cols, 0, 0))
        os.kill(self.pid, signal.SIGWINCH)

    def modes(self):
        """Input and local mode flags of the terminal."""
        attrs = termios.tcgetattr(self.fd)
        return attrs[0], attrs[3]

    def keys(self, data, pause=0.25):
        """Send bytes in one write, as a paste or a key sequence arrives."""
        os.write(self.fd, data)
        self.read(pause)

    def type(self, data):
        """Send bytes one at a time, as a person types."""
        for byte in data:
            os.write(self.fd, bytes([byte]))
            self.read(0.03)
        self.read(0.2)

    def exited(self, timeout=5.0):
        end = time.time() + timeout
        while time.time() < end:
            self.read(0.05)
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.status = status
                return True
        return False

    def close(self):
        if self.status is None:
            try:
                os.kill(self.pid, signal.SIGKILL)
                os.waitpid(self.pid, 0)
            except OSError:
                pass
        try:
            os.close(self.fd)
        except OSError:
            pass


def start_watcher(env, rows=30, cols=100):
    term = Terminal(env, [os.path.join(env.bin, "ai-watch")], rows, cols)
    session = "watch-%d" % term.pid
    attached = wait_for(lambda: env.fmt("=" + session + ":", "#{session_attached}") == "1")
    term.read(0.5)
    return term, session, attached


def sessions(env):
    return env.tmux("list-sessions", "-F", "#{session_name}").split()


def test_ensure_and_conf(env):
    print("ai-tmux-ensure starts the server with ai.conf")
    result = env.ensure()
    check(result.returncode == 0, "ai-tmux-ensure succeeds on a new server")
    check(env.tmux("show-options", "-gv", "prefix") == "C-s", "prefix is C-s")
    check(env.tmux("show-options", "-gv", "base-index") == "1", "base-index is 1")
    check(env.tmux("show-options", "-gwv", "pane-base-index") == "1",
          "pane-base-index is 1")
    check(env.tmux("show-options", "-gv", "mouse") == "on", "mouse is on")
    check(env.tmux("show-options", "-gv", "history-limit") == "50000",
          "history-limit is 50000")
    check(env.tmux("show-options", "-gv", "window-size") == "largest",
          "window-size is largest")
    prefix_keys = env.tmux("list-keys", "-T", "prefix")
    check(re.search(r"\sBSpace\s+copy-mode", prefix_keys) is not None,
          "prefix BSpace enters copy mode")
    check(re.search(r"\s\\?\[\s+copy-mode", prefix_keys) is None,
          "prefix [ is unbound")
    check(re.search(r"\sC-s\s+send-prefix", prefix_keys) is not None
          and re.search(r"\sC-b\s", prefix_keys) is None,
          "C-s sends the prefix and C-b is unbound")
    windows = env.tmux("list-windows", "-t", "=main", "-F",
                       "#{window_index}:#{window_name}").split()
    check(windows == ["1:claude", "2:muse", "3:shell"],
          "main has windows 1:claude 2:muse 3:shell (got %s)" % windows)
    check(env.fmt("=main:", "#{window_name}") == "claude",
          "main starts on the claude window")
    check(env.tmux("show-hooks", "-g", "session-created") in ("", "session-created"),
          "no session-created hook")


def test_logs(env):
    print("persistent pane logs")
    today = time.strftime("%Y%m%d")
    mode = stat.S_IMODE(os.stat(env.logs).st_mode)
    check(mode == 0o700, "log directory is 0700 (got %o)" % mode)
    for window in WINDOWS:
        path = os.path.join(env.logs, "%s-%s.log" % (window, today))
        check(os.path.isfile(path) and stat.S_IMODE(os.stat(path).st_mode) == 0o600,
              "%s log exists and is 0600" % window)
        check(env.fmt("=main:=%s" % window, "#{pane_pipe}") == "1",
              "%s pane is piped" % window)

    def pipes():
        return [env.fmt("=main:=%s" % w, "#{pane_pipe}") for w in WINDOWS]

    def cats():
        """Processes writing to a log (Linux; elsewhere assume one a pane)."""
        if not os.path.isdir("/proc/self/fd"):
            return 3
        count = 0
        for pid in os.listdir("/proc"):
            try:
                if pid.isdigit() and os.readlink(
                        "/proc/%s/fd/1" % pid).startswith(env.logs + "/"):
                    count += 1
            except OSError:
                pass
        return count

    check(wait_for(lambda: cats() == 3), "one log writer per pane (got %d)" % cats())
    for attempt in (2, 3):
        env.ensure()
        check(pipes() == ["1", "1", "1"],
              "run %d of ai-tmux-ensure leaves every pane piped" % attempt)
    time.sleep(0.3)
    check(cats() == 3, "repeated runs start no second log writer (got %d)" % cats())

    env.tmux("send-keys", "-t", "=main:=shell", "echo LOG-$((40+2))-MARK", "Enter")
    shell_log = os.path.join(env.logs, "shell-%s.log" % today)

    def logged():
        with open(shell_log, "rb") as f:
            return f.read().count(b"LOG-42-MARK")

    check(wait_for(lambda: logged() >= 1), "pane output is written to the log")
    time.sleep(0.3)
    check(logged() == 1, "the output is logged once (got %d)" % logged())

    # A log from an earlier day: the next run starts today's file.
    stale = os.path.join(env.logs, "shell-20000101.log")
    env.tmux("pipe-pane", "-t", "=main:=shell")
    env.tmux("pipe-pane", "-t", "=main:=shell", "exec cat >> '%s'" % stale)
    env.tmux("set-option", "-p", "-t", "=main:=shell", "@ai_log_file", stale)
    env.ensure()
    check(env.fmt("=main:=shell", "#{@ai_log_file}") == shell_log
          and env.fmt("=main:=shell", "#{pane_pipe}") == "1",
          "a log from an earlier day is replaced by today's")
    env.tmux("send-keys", "-t", "=main:=shell", "echo ROTATED-$((40+2))", "Enter")
    check(wait_for(lambda: b"ROTATED-42" in open(shell_log, "rb").read()),
          "output goes to today's log after the change of day")

    # A pipe somebody else started is left alone.
    foreign = os.path.join(env.root, "foreign.log")
    env.tmux("pipe-pane", "-t", "=main:=muse")
    env.tmux("set-option", "-pu", "-t", "=main:=muse", "@ai_log_file")
    env.tmux("pipe-pane", "-t", "=main:=muse", "exec cat >> '%s'" % foreign)
    env.ensure()
    env.tmux("send-keys", "-t", "=main:=muse", "echo FOREIGN-$((40+2))", "Enter")
    check(wait_for(lambda: os.path.exists(foreign)
                   and b"FOREIGN-42" in open(foreign, "rb").read()),
          "a pipe started by someone else is not replaced")
    env.tmux("pipe-pane", "-t", "=main:=muse")
    env.ensure()
    check(env.fmt("=main:=muse", "#{@ai_log_file}").endswith("muse-%s.log" % today),
          "a pane without a pipe is logged again")

    # Retention.
    old = os.path.join(env.logs, "claude-20000101.log")
    recent = os.path.join(env.logs, "claude-20000102.log")
    for path, days in ((old, 20), (recent, 5)):
        with open(path, "w") as f:
            f.write("%s\n" % os.path.basename(path))
        when = time.time() - days * 86400
        os.utime(path, (when, when))
    env.ensure()
    check(not os.path.exists(old), "a log untouched for 20 days is deleted")
    check(os.path.exists(recent), "a log untouched for 5 days is kept")

    result = env.run(os.path.join(env.bin, "ai-log"), "shell")
    check(result.returncode == 0 and "LOG-42-MARK" in result.stdout,
          "ai-log shell shows the shell log")
    result = env.run(os.path.join(env.bin, "ai-log"))
    check(result.returncode == 0
          and result.stdout.startswith("claude-20000102.log"),
          "ai-log defaults to claude and puts the oldest day first")
    result = env.run(os.path.join(env.bin, "ai-log"), "nosuchwindow")
    check(result.returncode == 1, "ai-log fails for a window without logs")
    result = env.run(os.path.join(env.bin, "ai-log"), "../x")
    check(result.returncode == 2, "ai-log rejects a name that is not a window name")


def nothing_reached(env, what):
    time.sleep(0.2)
    got = {w: env.sink(w) for w in WINDOWS if env.sink(w)}
    check(not got, "%s: nothing reaches a pane%s" % (what, " (got %r)" % got if got else ""))
    alive = [env.fmt("=main:=%s" % w, "#{pane_current_command}") for w in WINDOWS]
    check(alive == ["cat", "cat", "cat"], "%s: the programs in the panes still run" % what)


def test_watch_keystrokes(env, watcher, session):
    print("ai-watch: typing, pasting and clicking do not reach the panes")
    check(env.fmt("=" + session + ":", "#{window_name}") == "claude",
          "the watcher starts on the claude window")
    check(env.tmux("show-options", "-t", "=" + session + ":", "-v", "key-table") == "ai-watch",
          "the watch session uses the ai-watch key table")
    check(env.tmux("show-options", "-v", "-t", "=main:", "key-table") == ""
          and env.tmux("show-options", "-gv", "key-table") == "root",
          "main keeps the root key table")
    check(" WATCH " in env.tmux("show-options", "-t", "=" + session + ":", "-v", "status-left"),
          "the status line says WATCH")
    watcher.read(0.3)
    check(b"WATCH" in watcher.output, "WATCH is drawn on the watcher's terminal")
    check(BRACKETED_PASTE_ON not in watcher.output,
          "bracketed paste is never turned on for the watcher's terminal")
    check("bpaste" not in env.tmux("show-options", "-s", "terminal-features")
          and "Enbp" not in env.tmux("show-options", "-s", "terminal-overrides"),
          "the server's terminal options are back as they were")

    watcher.type(b"hello world\r")
    nothing_reached(env, "typed text and Enter")
    watcher.keys(b"rm -rf everything\r")
    nothing_reached(env, "a line arriving in one burst")
    watcher.keys(b"line one\rline two\rline three\r" * 20)
    nothing_reached(env, "a multi-line paste arriving as keys")
    watcher.type(b"\x03\x04\x1a\x1b\x7f\t\x11\x1c")
    nothing_reached(env, "C-c, C-d, C-z, Escape, Backspace, Tab, C-q, C-\\")
    watcher.type(b"\x1b[A\x1b[B\x1bOP\x1b[15~\x1b[5~\x1bx\x02\x02")
    nothing_reached(env, "arrows, function keys, PageUp, Alt-x, C-b")

    env.tmux("set-buffer", "FROM-THE-PASTE-BUFFER")
    watcher.keys(MIDDLE_CLICK)
    nothing_reached(env, "middle click (pastes in a normal session)")
    watcher.keys(RIGHT_CLICK)
    watcher.keys(b"p")
    watcher.keys(b"\x1b")
    nothing_reached(env, "right click (pane menu in a normal session)")
    watcher.keys(LEFT_CLICK + LEFT_CLICK + LEFT_CLICK)
    nothing_reached(env, "single, double and triple click")
    check(env.fmt("=main:=claude", "#{pane_in_mode}") == "0",
          "none of this left the pane in a mode")

    # Keys of the normal prefix table must not work: ] pastes, C-s sends the
    # prefix key to the pane, : opens the command prompt, c makes a window,
    # x and & kill, ) and s switch to a writable session.
    before = env.tmux("list-windows", "-a", "-F", "#{session_name}:#{window_id}:#{window_panes}")
    for key in (b"]", PREFIX, b":", b"c", b"x", b"&", b"%", b"\"", b")", b"(",
                b"s", b"L", b"=", b"!", b"z", b"$", b",", b"D", b"\x1a"):
        watcher.keys(PREFIX, 0.05)
        watcher.keys(key, 0.1)
        watcher.type(b"y\r")
    nothing_reached(env, "keys of the normal prefix table")
    check(env.tmux("list-windows", "-a", "-F",
                   "#{session_name}:#{window_id}:#{window_panes}") == before,
          "they create, kill and split nothing")
    check(env.fmt("=" + session + ":", "#{session_attached}") == "1"
          and env.tmux("list-clients", "-F", "#{client_session}") == session,
          "and the watcher stays in its watch session")


def test_relay_filter(env):
    print("ai-watch-relay: the paste filter")
    path = os.path.join(env.bin, "ai-watch-relay")
    loader = importlib.machinery.SourceFileLoader("ai_watch_relay", path)
    spec = importlib.util.spec_from_loader("ai_watch_relay", loader)
    module = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    loader.exec_module(module)

    def run(pieces):
        paste = module.PasteFilter()
        return b"".join(paste.feed(piece) for piece in pieces)

    check(run([b"abc\x13n\x11\x1b[A\x1b[<64;10;5M\x1bOP\r"])
          == b"abc\x13n\x11\x1b[A\x1b[<64;10;5M\x1bOP\r",
          "keys, C-s, C-q, escape sequences and mouse reports pass unchanged")
    check(run([b"a" + PASTE_START + b"SECRET\r" + PASTE_END + b"b"]) == b"ab",
          "a paste is dropped with both markers")
    check(run([b"a", PASTE_START, b"SEC", b"RET\r", PASTE_END[:3], PASTE_END[3:], b"b"])
          == b"ab", "a paste split across reads is dropped")
    out = run([b"\x1b[2", b"00~SECRET\r\x1b[20", b"1~b"])
    check(out == b"\x1b[2b", "a start marker split across reads is caught (got %r)" % out)
    out = run([b"\x1b[2" + PASTE_START + b"x" + PASTE_END + b"00~SECRET\r" + PASTE_END])
    check(PASTE_START not in out and b"SECRET" not in out,
          "a marker cannot be put together around a dropped paste (got %r)" % out)
    check(run([PASTE_START + b"never ends", b"more", b"\x13d"]) == b"",
          "without an end marker everything is dropped")
    paste = module.PasteFilter()
    paste.feed(PASTE_START + b"never ends")
    paste.abandon_paste()
    check(paste.feed(b"\x13d") == b"\x13d", "until the paste is abandoned")

    # Any input, cut anywhere: the start marker never comes out, and without
    # pastes in the input nothing is changed.
    rng = random.Random(20260101)
    parts = [PASTE_START, PASTE_END, b"\x1b", b"\x1b[2", b"\x1b[20", b"00~", b"0~",
             b"~", b"[200~", b"SECRET\r", b"x", b"\x13n", b"\x1b[A", b"1~", b"\x1b[201"]
    leaked = changed = 0
    for _ in range(3000):
        stream = b"".join(rng.choice(parts) for _ in range(rng.randint(1, 12)))
        cuts = sorted(rng.randint(0, len(stream)) for _ in range(rng.randint(0, 6)))
        pieces = [stream[a:b] for a, b in zip([0] + cuts, cuts + [len(stream)])]
        out = run(pieces)
        if PASTE_START in out:
            leaked += 1
        if PASTE_START not in stream and out != stream and not any(
                PASTE_START in stream[:n] for n in range(len(stream))):
            changed += 1
    check(leaked == 0, "3000 random streams: the start marker never comes out")
    check(changed == 0, "and input without a start marker is passed unchanged")

    print("ai-watch-relay: terminal handling")
    relay = [sys.executable, path]
    term = Terminal(env, relay + ["sh", "-c", "exit 7"])
    check(term.exited() and os.WEXITSTATUS(term.status) == 7,
          "the exit status is the command's")
    term.close()

    term = Terminal(env, relay + ["sh", "-c",
                                  "stty size; read a; stty size; stty -a; read b; exit 3"])
    check(wait_for(lambda: term.read(0.1) or b"30 100" in term.output),
          "the command sees the terminal's size")
    iflag, lflag = term.modes()
    check(not iflag & termios.IXON and not lflag & (termios.ICANON | termios.ECHO | termios.ISIG),
          "the real terminal is raw while the relay runs (no flow control on C-s)")
    term.resize(41, 123)
    term.keys(b"\r", 0.5)
    check(wait_for(lambda: term.read(0.1) or b"41 123" in term.output),
          "a change of size is forwarded")
    term.keys(b"\r", 0.3)
    check(term.exited() and os.WEXITSTATUS(term.status) == 3, "the command ends")
    iflag, lflag = term.modes()
    check(iflag & termios.IXON and lflag & termios.ICANON and lflag & termios.ECHO
          and lflag & termios.ISIG, "the terminal's modes are restored on exit")
    term.close()

    sink = os.path.join(env.root, "relay-sink")
    term = Terminal(env, relay + ["sh", "-c", "stty raw -echo; exec cat > %s" % sink])
    term.read(0.5)
    term.keys(b"a\x13b\x11c" + PASTE_START + b"SECRET" + PASTE_END + b"d\x1b[A")
    check(wait_for(lambda: os.path.exists(sink)
                   and open(sink, "rb").read() == b"a\x13b\x11cd\x1b[A"),
          "through a real terminal: C-s and C-q arrive, the paste does not")
    term.close()


def test_watch_paste(env, watcher, session):
    print("ai-watch: bracketed paste sent by the terminal all the same")
    pane = "=main:=claude"

    def current():
        return env.fmt("=" + session + ":", "#{window_name}")

    watcher.keys(PASTE_START + b"BRACKETED-PASTE-TEXT\r" + PASTE_END)
    nothing_reached(env, "a bracketed paste in one write")
    watcher.keys(PASTE_START + b"BRACKETED", 0.1)
    watcher.keys(b"-PASTE-IN-PIECES\rsecond line\r", 0.1)
    watcher.keys(PASTE_END[:2], 0.1)
    watcher.keys(PASTE_END[2:])
    nothing_reached(env, "a bracketed paste split across writes")
    watcher.keys(PASTE_START[:3], 0.3)
    watcher.keys(PASTE_START[3:] + b"SPLIT-START-MARKER\r", 0.3)
    watcher.keys(PASTE_END[:4], 0.3)
    watcher.keys(PASTE_END[4:])
    nothing_reached(env, "a paste whose markers are split across writes")
    watcher.type(PASTE_START + b"ONE-BYTE-AT-A-TIME\r" + PASTE_END)
    nothing_reached(env, "a paste arriving one byte at a time")
    watcher.keys(b"\x1b[2" + PASTE_START + b"x" + PASTE_END + b"00~AROUND-A-PASTE\r" + PASTE_END)
    nothing_reached(env, "a start marker put together around a paste")
    watcher.keys((PASTE_START + b"MANY\r" + PASTE_END) * 50)
    nothing_reached(env, "fifty pastes in a row")
    env.tmux("set-buffer", "FROM-THE-PASTE-BUFFER")
    watcher.keys(MIDDLE_CLICK)
    watcher.keys(PASTE_START + b"AFTER-MIDDLE-CLICK\r" + PASTE_END + MIDDLE_CLICK)
    nothing_reached(env, "middle click before and after a paste")
    check(current() == "claude" and env.fmt(pane, "#{pane_in_mode}") == "0",
          "the pastes moved nothing")

    # A paste that never ends: dropped, and after a silence keys work again.
    watcher.keys(PASTE_START + b"NO-END-MARKER\r", 0.2)
    watcher.keys(PREFIX + b"n", 0.2)
    check(current() == "claude", "without an end marker, what follows is dropped too")
    time.sleep(1.3)
    watcher.keys(PREFIX + b"n")
    check(wait_for(lambda: current() == "muse"),
          "after a second of silence the keys work again")
    watcher.keys(PREFIX + b"p")
    wait_for(lambda: current() == "claude")
    nothing_reached(env, "a paste without an end marker")

    # In copy mode.
    for mode_keys in ("emacs", "vi"):
        env.tmux("set-option", "-gw", "mode-keys", mode_keys)
        watcher.keys(PREFIX + b"\x7f")
        wait_for(lambda: env.fmt(pane, "#{pane_in_mode}") == "1")
        watcher.keys(b"\x1b[5~")
        position = env.fmt(pane, "#{scroll_position}")
        watcher.keys(PASTE_START + b"q\rPASTE-IN-COPY-MODE\r" + PASTE_END)
        watcher.keys(MIDDLE_CLICK)
        check(env.fmt(pane, "#{pane_in_mode}") == "1"
              and env.fmt(pane, "#{scroll_position}") == position,
              "%s: a paste in copy mode does nothing, not even leave it" % mode_keys)
        watcher.keys(b"q")
        check(wait_for(lambda: env.fmt(pane, "#{pane_in_mode}") == "0"),
              "%s: and copy mode still obeys q" % mode_keys)
        nothing_reached(env, "%s: a paste in copy mode" % mode_keys)

    # In the window menu: "2" would pick window 2 if the paste were keys.
    watcher.keys(PREFIX + b"w", 0.6)
    watcher.keys(PASTE_START + b"2\rPASTE-IN-THE-MENU\r" + PASTE_END, 0.4)
    check(current() == "claude", "a paste in the window menu picks nothing")
    # A click beside the menu closes it. (Not Escape: this test's terminal
    # does not answer tmux's queries, and tmux then waits a second for the
    # rest of an escape sequence, which would take the prefix with it.)
    watcher.keys(MIDDLE_CLICK, 0.3)
    check(current() == "claude", "nor does a middle click")
    watcher.keys(PREFIX + b"w", 0.6)
    watcher.keys(b"2", 0.3)
    check(wait_for(lambda: current() == "muse"), "and the menu still works after it")
    watcher.keys(PREFIX + b"1")
    wait_for(lambda: current() == "claude")
    nothing_reached(env, "a paste in the window menu")


def test_watch_windows(env, watcher, session):
    print("ai-watch: switching windows is independent of main")

    def current(name):
        return env.fmt("=" + name + ":", "#{window_name}")

    watcher.keys(PREFIX + b"n")
    check(wait_for(lambda: current(session) == "muse"), "prefix n goes to the next window")
    check(current("main") == "claude", "main stays on its own window")
    watcher.keys(PREFIX + b"n")
    check(wait_for(lambda: current(session) == "shell"), "prefix n again")
    watcher.keys(PREFIX + b"p")
    check(wait_for(lambda: current(session) == "muse"), "prefix p goes back")
    watcher.keys(PREFIX + b"3")
    check(wait_for(lambda: current(session) == "shell"), "prefix 3 selects window 3")
    watcher.keys(PREFIX + b"l")
    check(wait_for(lambda: current(session) == "muse"), "prefix l selects the last window")
    watcher.keys(PREFIX + b"w", 0.6)
    watcher.keys(b"1", 0.3)
    check(wait_for(lambda: current(session) == "claude"),
          "prefix w opens a window menu and 1 picks window 1")
    watcher.keys(PREFIX + b"w", 0.6)
    watcher.keys(b"\x1b", 0.3)
    watcher.type(b"typed after the menu\r")
    check(current("main") == "claude", "main never moved")
    nothing_reached(env, "window switching and the menu")


def test_watch_copy_mode(env, watcher, session):
    print("ai-watch: copy mode and scrolling")
    pane = "=main:=claude"

    def in_mode():
        return env.fmt(pane, "#{pane_in_mode}")

    def position():
        return int(env.fmt(pane, "#{scroll_position}") or 0)

    for mode_keys in ("emacs", "vi"):
        env.tmux("set-option", "-gw", "mode-keys", mode_keys)
        watcher.keys(PREFIX + b"\x7f")
        check(wait_for(lambda: in_mode() == "1"),
              "%s: prefix BSpace enters copy mode" % mode_keys)
        watcher.keys(b"\x1b[5~")
        check(wait_for(lambda: position() > 0), "%s: PageUp scrolls back" % mode_keys)
        watcher.type(b"zzz hello\r")
        watcher.keys(MIDDLE_CLICK)
        watcher.keys(b"q")
        watcher.keys(b"\x1b")
        check(wait_for(lambda: in_mode() == "0"), "%s: q leaves copy mode" % mode_keys)
        watcher.type(b"after copy mode\r")
        nothing_reached(env, "%s: keys in and after copy mode" % mode_keys)

    watcher.keys(PREFIX + b"[")
    check(wait_for(lambda: in_mode() == "1"), "prefix [ enters copy mode too")
    watcher.keys(b"q")
    wait_for(lambda: in_mode() == "0")

    watcher.keys(WHEEL_UP)
    check(wait_for(lambda: in_mode() == "1"), "the wheel enters copy mode")
    for _ in range(4):
        watcher.keys(WHEEL_UP, 0.1)
    up = position()
    check(up > 0, "wheel up scrolls back (position %d)" % up)
    watcher.keys(WHEEL_DOWN, 0.2)
    check(0 < position() < up, "wheel down scrolls forward")
    for _ in range(12):
        watcher.keys(WHEEL_DOWN, 0.05)
    check(wait_for(lambda: in_mode() == "0"),
          "scrolling to the bottom leaves copy mode")
    watcher.keys(WHEEL_DOWN)
    nothing_reached(env, "the wheel")

    watcher.keys(DRAG)
    check(wait_for(lambda: in_mode() == "1"), "dragging selects in copy mode")
    watcher.keys(DRAG_END)
    check(wait_for(lambda: in_mode() == "0"), "releasing copies and leaves copy mode")
    nothing_reached(env, "dragging")
    check(env.fmt("=main:", "#{window_name}") == "claude"
          and env.fmt("=" + session + ":", "#{window_name}") == "claude",
          "copy mode moved no window")


def test_watch_detach(env, watcher, session):
    print("ai-watch: detaching")
    watcher.keys(PREFIX + b"\x7f")
    wait_for(lambda: env.fmt("=main:=claude", "#{pane_in_mode}") == "1")
    watcher.keys(b"\x1b[5~")
    watcher.keys(PREFIX + b"d")
    check(watcher.exited(), "prefix d ends ai-watch")
    iflag, lflag = watcher.modes()
    check(iflag & termios.IXON and lflag & termios.ICANON and lflag & termios.ECHO,
          "the terminal's modes are restored after the watch")
    check(wait_for(lambda: session not in sessions(env)),
          "the watch session is removed")
    check(sessions(env) == ["main"], "only main is left (got %s)" % sessions(env))
    check(wait_for(lambda: env.fmt("=main:=claude", "#{pane_in_mode}") == "0"),
          "a pane left in copy mode by the watcher is taken out of it")
    windows = env.tmux("list-windows", "-t", "=main", "-F", "#{window_name}").split()
    check(windows == list(WINDOWS), "main still has its windows")
    nothing_reached(env, "the whole watch session")

    print("ai-watch: a watcher that is killed leaves nothing behind")
    watcher2, session2, attached = start_watcher(env)
    check(attached, "a second watcher attaches")
    os.kill(watcher2.pid, signal.SIGKILL)
    watcher2.exited()
    watcher2.close()
    check(wait_for(lambda: session2 not in sessions(env)),
          "tmux removes the watch session of a killed ai-watch")

    watcher3, session3, attached = start_watcher(env)
    watcher3.close()  # the terminal goes away
    check(wait_for(lambda: session3 not in sessions(env)),
          "closing the terminal removes the watch session")
    check("bpaste" not in env.tmux("show-options", "-s", "terminal-features")
          and "Enbp" not in env.tmux("show-options", "-s", "terminal-overrides"),
          "the server's terminal options are back as they were")


def test_two_watchers(env):
    print("ai-watch: two watchers are independent")
    first, session1, ok1 = start_watcher(env)
    second, session2, ok2 = start_watcher(env)
    check(ok1 and ok2 and session1 != session2, "two watch sessions")
    first.keys(PREFIX + b"n")
    check(wait_for(lambda: env.fmt("=" + session1 + ":", "#{window_name}") == "muse")
          and env.fmt("=" + session2 + ":", "#{window_name}") == "claude"
          and env.fmt("=main:", "#{window_name}") == "claude",
          "one watcher switching windows moves neither the other nor main")
    second.type(b"second watcher typing\r")
    first.type(b"first watcher typing\r")
    nothing_reached(env, "two watchers typing")
    first.keys(PREFIX + b"d")
    check(first.exited(), "the first watcher detaches")
    second.type(b"still guarded\r")
    nothing_reached(env, "the remaining watcher after the first left")
    second.keys(PREFIX + b"d")
    check(second.exited() and wait_for(lambda: sessions(env) == ["main"]),
          "both watch sessions are gone")
    first.close()
    second.close()


def test_rw_and_arguments(env):
    print("ai-watch --rw and arguments")
    result = env.run(os.path.join(env.bin, "ai-watch"), "--help")
    check(result.returncode == 0 and "--rw" in result.stdout
          and "watch-<pid>" in result.stdout, "--help describes both modes")
    result = env.run(os.path.join(env.bin, "ai-watch"), "nosuchsession")
    check(result.returncode == 1 and "no session" in result.stderr,
          "an unknown session is an error")
    check(sessions(env) == ["main"], "and creates no session")
    result = env.run(os.path.join(env.bin, "ai-watch"), "--bogus")
    check(result.returncode == 2, "an unknown option is an error")

    term = Terminal(env, [os.path.join(env.bin, "ai-watch"), "--rw"])
    check(wait_for(lambda: env.fmt("=main:", "#{session_attached}") == "1"),
          "--rw attaches straight to main")
    term.read(0.5)
    check(sessions(env) == ["main"], "--rw makes no watch session")
    check(BRACKETED_PASTE_ON in term.output,
          "--rw keeps bracketed paste (so the watcher check above means something)")
    term.type(b"typed in rw\r")
    check(wait_for(lambda: env.sink("claude") == b"typed in rw\n"),
          "--rw typing reaches the pane (got %r)" % env.sink("claude"))

    # With a writable client attached, a watcher on a larger terminal does not
    # resize the windows.
    def size():
        return env.fmt("=main:=claude", "#{window_width}x#{window_height}")

    before = size()
    watcher, session, attached = start_watcher(env, rows=50, cols=160)
    check(attached and before == "100x29" and size() == before,
          "a watcher does not resize the windows of an attached --rw client "
          "(%s, was %s)" % (size(), before))
    watcher.keys(PREFIX + b"d")
    watcher.exited()
    watcher.close()

    term.keys(PREFIX + b"d")
    check(term.exited(), "prefix d detaches --rw")
    term.close()


def test_existing_server():
    print("ai-tmux-ensure on a server that is already running without ai.conf")
    env = Env(SOCKET + "-old")
    try:
        env.run("tmux", "-L", env.socket, "-f", "/dev/null", "new-session", "-d",
                "-s", "main", "-n", "claude")
        env.tmux("new-window", "-d", "-t", "=main:", "-n", "muse")
        check(env.tmux("show-options", "-gv", "prefix") == "C-b",
              "the old server has the default prefix")
        result = env.ensure()
        check(result.returncode == 0, "ai-tmux-ensure succeeds")
        check(env.tmux("show-options", "-gv", "prefix") == "C-s"
              and env.tmux("show-options", "-gv", "mouse") == "on",
              "the running server picks up ai.conf")
        windows = env.tmux("list-windows", "-t", "=main", "-F",
                           "#{window_index}:#{window_name}").split()
        check(windows == ["0:claude", "1:muse"],
              "existing windows keep their index and none is added (got %s)" % windows)
        check(env.fmt("=main:=claude", "#{pane_pipe}") == "1",
              "existing panes get a log")

        # Without ai.conf the server still starts, on tmux defaults.
        env.run("tmux", "-L", env.socket, "kill-server")
        env.env["AI_TMUX_CONF"] = os.path.join(env.root, "missing.conf")
        result = env.ensure()
        check(result.returncode == 0 and "not found" in result.stderr
              and "main" in sessions(env),
              "a missing ai.conf is reported and the server starts on defaults")
    finally:
        env.kill()


def main():
    if shutil.which("tmux") is None:
        raise SystemExit("tmux is not installed")
    os.environ.pop("TMUX", None)
    os.environ.pop("TMUX_PANE", None)
    env = Env(SOCKET)
    watcher = None
    try:
        test_ensure_and_conf(env)
        test_logs(env)
        env.start_sinks()
        test_relay_filter(env)
        watcher, session, attached = start_watcher(env)
        iflag, _ = watcher.modes()
        check(not iflag & termios.IXON,
              "the watcher's terminal is raw, so C-s is the prefix, not flow control")
        check(attached, "ai-watch attaches to its own session %s" % session)
        test_watch_keystrokes(env, watcher, session)
        test_watch_paste(env, watcher, session)
        test_watch_windows(env, watcher, session)
        test_watch_copy_mode(env, watcher, session)
        test_watch_detach(env, watcher, session)
        test_two_watchers(env)
        test_rw_and_arguments(env)
    finally:
        if watcher is not None:
            watcher.close()
        env.kill()
    test_existing_server()

    print()
    if failures:
        print("%d of %d checks failed:" % (len(failures), checks))
        for failure in failures:
            print("  - " + failure)
        return 1
    print("all %d checks passed" % checks)
    return 0


if __name__ == "__main__":
    sys.exit(main())
