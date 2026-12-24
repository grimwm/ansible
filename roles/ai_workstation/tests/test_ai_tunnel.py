#!/usr/bin/env python3
"""Tests for ai-tunnel, the on-demand Cloudflare Tunnel helper.

Everything runs in a throwaway HOME under ~/tmp with a fake cloudflared, a fake
systemctl and a ps wrapper that hides the real SSH sessions of this machine and
shows the fake ones a test asks for. No real tunnel, systemd service or file in
your home is touched, and nothing connects to the network.

Run:  python3 roles/ai_workstation/tests/test_ai_tunnel.py   (or: make test-ai-tunnel)
Needs bash, ps and python3; no other packages. Set AI_TUNNEL_TEST_BASH to a
bash binary to run the helper with that version, e.g. a bash 3.2 as on macOS.
"""

import concurrent.futures
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import traceback

ROLE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROLE, "files", "ai-tunnel")
BASH = os.environ.get("AI_TUNNEL_TEST_BASH") or shutil.which("bash")
TOKEN = "FAKE-TOKEN-do-not-print"
# What ai-tunnel may use. setsid is left out on purpose: see Env(setsid=...).
TOOLS = ("env cat ps grep sleep nohup mkdir chmod rm mv ln readlink touch date "
         "stat id dirname basename tail kill uname").split()

FAKE_CLOUDFLARED = """#!/usr/bin/env bash
# Stands in for cloudflared: says it started, then waits to be stopped.
if [ -e "$HOME/cloudflared-fails" ]; then
  echo "fake cloudflared: cannot start" >&2
  exit 1
fi
echo "$$" >>"$HOME/cloudflared-starts"
while :; do sleep 0.2; done
"""

# A test can have something happen right after ps looked at one process or at all
# of them, by writing the shell file after-ps-one or after-ps-all. Each query that
# fails because of ps-fails is logged in ps-failures.
FAKE_PS = """#!/usr/bin/env bash
if [ -e "$HOME/ps-fails" ]; then
  echo "$*" >>"$HOME/ps-failures"
  exit 1
fi
case " $* " in
  *" -p "*)
    "{ps}" "$@"
    rc=$?
    [ ! -e "$HOME/after-ps-one" ] || . "$HOME/after-ps-one"
    exit "$rc" ;;
esac
"{ps}" "$@" | grep -Ev '^sshd'
[ ! -e "$HOME/ssh-sessions" ] || cat "$HOME/ssh-sessions"
[ ! -e "$HOME/after-ps-all" ] || . "$HOME/after-ps-all"
exit 0
"""

# ai-tunnel takes its lock with "ln -s <own pid> <lock>". Logs the pid and the lock
# of every try that fails because someone else holds it.
FAKE_LN = """#!/usr/bin/env bash
"{ln}" "$@" && exit
echo "$2 ${{3##*/}}" >>"$HOME/lock-refusals"
exit 1
"""

# Keeps the unit state in a file and logs every call.
FAKE_SYSTEMCTL = """#!/usr/bin/env bash
echo "$*" >>"$HOME/systemctl-calls"
state="$(cat "$HOME/unit-state" 2>/dev/null || echo inactive)"
case " $* " in
  *" is-active "*) echo "$state"; [ "$state" = active ] ;;
  *" start "*)
    [ ! -e "$HOME/unit-missing" ] || { echo "Unit not found." >&2; exit 5; }
    [ -e "$HOME/unit-crashes" ] && echo activating >"$HOME/unit-state" ||
      echo active >"$HOME/unit-state" ;;
  *" stop "*) echo inactive >"$HOME/unit-state" ;;
esac
"""

# macOS stat: no -c, and -f %m prints the modification time.
FAKE_BSD_STAT = """#!/usr/bin/env bash
[ "$1" = -f ] && [ "$2" = %m ] || {{ echo "stat: illegal option" >&2; exit 1; }}
exec "{stat}" -c %Y "$3"
"""

failures = []
checks = 0


def check(ok, what, detail=""):
    global checks
    checks += 1
    print("  %s  %s" % ("ok  " if ok else "FAIL", what))
    if not ok:
        failures.append(what)
        if detail:
            print("        " + str(detail).strip().replace("\n", "\n        "))
    return ok


def wait_for(condition, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        if condition():
            return True
        time.sleep(0.05)
    return bool(condition())


def command_of(pid):
    """Command line of a live process, or an empty string."""
    out = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "stat=", "-o", "command="],
                         capture_output=True, text=True).stdout.strip()
    return "" if not out or out.startswith("Z") else out.split(None, 1)[1]


def send(pid, sig):
    """Signal one process. Pid 0 (no pid file) would mean our own group."""
    if pid <= 0:
        raise ValueError("no process to signal")
    os.kill(pid, sig)


class Env:
    """A throwaway HOME with ai-tunnel installed the way the role does it."""

    def __init__(self, macos=False):
        scratch = os.path.join(os.path.expanduser("~"), "tmp")
        os.makedirs(scratch, exist_ok=True)
        self.root = tempfile.mkdtemp(prefix="ai-tunnel-test-", dir=scratch)
        self.home = os.path.join(self.root, "home")
        self.bin = os.path.join(self.root, "bin")
        self.state = os.path.join(self.home, ".local/state/ai-tunnel")
        os.makedirs(self.home)
        os.makedirs(self.bin)
        for tool in TOOLS + ([] if macos else ["setsid"]):
            path = shutil.which(tool)
            if path:
                os.symlink(path, os.path.join(self.bin, tool))
        os.symlink(BASH, os.path.join(self.bin, "bash"))
        self.install("cloudflared", FAKE_CLOUDFLARED)
        self.install("ps", FAKE_PS.format(ps=shutil.which("ps")))
        self.install("ln", FAKE_LN.format(ln=shutil.which("ln")))
        if macos:
            # A real Mac already has this stat.
            if subprocess.run(["stat", "-c", "%Y", "/"], capture_output=True).returncode == 0:
                self.install("stat", FAKE_BSD_STAT.format(stat=shutil.which("stat")))
        else:
            self.install("systemctl", FAKE_SYSTEMCTL)
        self.script = os.path.join(self.bin, "ai-tunnel")
        shutil.copy(SCRIPT, self.script)
        os.chmod(self.script, 0o755)
        self.yml = self.write("tunnel.yml", "tunnel: example\n")
        self.others = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        for proc in self.others:
            proc.kill()
            proc.wait()
        out = subprocess.run(["ps", "-axww", "-o", "pid=", "-o", "command="],
                             capture_output=True, text=True).stdout
        for line in out.splitlines():
            pid, _, cmd = line.strip().partition(" ")
            if self.root + "/" in cmd and int(pid) != os.getpid():
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
        shutil.rmtree(self.root, ignore_errors=True)

    def install(self, name, text):
        path = os.path.join(self.bin, name)
        if os.path.lexists(path):
            os.unlink(path)
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, 0o755)

    def write(self, name, text):
        path = os.path.join(self.home, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
        return path

    def remove(self, name):
        os.unlink(os.path.join(self.home, name))

    def exists(self, name):
        return os.path.exists(os.path.join(self.home, name))

    def read(self, name):
        try:
            with open(os.path.join(self.home, name)) as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def config(self, text=None):
        self.write(".config/ai-tunnel/config",
                   "AI_TUNNEL_CONFIG=~/tunnel.yml\nAI_TUNNEL_NAME=example\n"
                   if text is None else text)

    def run(self, *args, **env):
        full = {"HOME": self.home, "PATH": self.bin, "LANG": "C"}
        full.update(env)
        # A timeout here means a background process kept our pipes open, which
        # would also hang `ssh host ai-tunnel on`.
        return subprocess.run([self.script] + list(args), env=full, text=True,
                              stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=30)

    def pid(self, name):
        text = self.read(".local/state/ai-tunnel/%s.pid" % name)
        return int(text.split("\n")[0]) if text else 0

    def tunnel(self):
        return command_of(self.pid("tunnel")) if self.pid("tunnel") else ""

    def watchdog(self):
        return command_of(self.pid("watchdog")) if self.pid("watchdog") else ""

    def running(self, needle):
        """Pids of live processes of this HOME whose command has needle."""
        out = subprocess.run(["ps", "-axww", "-o", "pid=", "-o", "stat=", "-o", "command="],
                             capture_output=True, text=True).stdout
        found = []
        for line in out.splitlines():
            pid, state, cmd = line.split(None, 2)
            if self.bin in cmd and needle in cmd and not state.startswith("Z"):
                found.append(int(pid))
        return found

    def starts(self):
        return len(self.read("cloudflared-starts").split())

    def spawn(self, *args):
        proc = subprocess.Popen(
            [os.path.join(self.bin, "cloudflared")] + list(args),
            env={"HOME": self.home, "PATH": self.bin},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        self.others.append(proc)
        time.sleep(0.5)
        return proc


def said(result):
    return "exit %d\n%s%s" % (result.returncode, result.stdout, result.stderr)


def test_usage():
    with Env() as e:
        r = e.run("--help")
        check(r.returncode == 0 and all(w in r.stdout for w in
              ("ai-tunnel on", "ai-tunnel off", "ai-tunnel status", "--force")),
              "--help explains the subcommands", said(r))
        for args in ((), ("bogus",), ("on", "extra"), ("off", "--frce")):
            r = e.run(*args)
            check(r.returncode == 2 and "sage" in r.stderr,
                  "%s is a usage error" % (args,), said(r))


def test_missing_config():
    with Env() as e:
        for text, why in ((None, "no config file"), ("AI_TUNNEL_MODE=on-demand\n", "a config without a tunnel")):
            if text:
                e.config(text)
            r = e.run("on")
            check(r.returncode == 2 and ".config/ai-tunnel/config" in r.stderr
                  and "AI_TUNNEL_CONFIG" in r.stderr and "AI_TUNNEL_TOKEN_FILE" in r.stderr,
                  "on with %s names the file and the keys" % why, said(r))
            r = e.run("status")
            check(r.returncode == 1 and "not running" in r.stdout,
                  "status with %s says not running" % why, said(r))
            r = e.run("off")
            check(r.returncode == 0, "off with %s is harmless" % why, said(r))
        check(e.starts() == 0, "nothing was started")


def test_bad_settings():
    with Env() as e:
        ok = "AI_TUNNEL_CONFIG=~/tunnel.yml\n"
        e.write("empty.tok", "")
        for text, word in (
                (ok + "AI_TUNNEL_MODE=sometimes\n", "AI_TUNNEL_MODE"),
                (ok + "AI_TUNNEL_IDLE_SECS=30m\n", "AI_TUNNEL_IDLE_SECS"),
                (ok + "AI_TUNNEL_CHECK_SECS=0\n", "AI_TUNNEL_CHECK_SECS"),
                (ok + "AI_TUNNEL_TOKEN_FILE=~/empty.tok\n", "both"),
                (ok + "AI_TUNNEL_CLOUDFLARED=~/nowhere\n", "nowhere"),
                ("AI_TUNNEL_CONFIG=~/missing.yml\n", "missing.yml"),
                ("AI_TUNNEL_TOKEN_FILE=~/missing.tok\n", "missing.tok"),
                ("AI_TUNNEL_TOKEN_FILE=~/empty.tok\n", "empty")):
            e.config(text)
            r = e.run("on")
            check(r.returncode == 2 and word in r.stderr and "unbound" not in r.stderr,
                  "on refuses %r" % text.split("\n")[-2], said(r))
        check(e.starts() == 0, "nothing was started")


def test_on_off(macos=False):
    with Env(macos=macos) as e:
        e.config()
        r = e.run("status")
        check(r.returncode == 1, "status exits 1 before on", said(r))

        r = e.run("on")
        tunnel, watchdog = e.pid("tunnel"), e.pid("watchdog")
        check(r.returncode == 0 and r.stderr == "", "on succeeds quietly on stderr", said(r))
        check(e.tunnel().endswith("cloudflared tunnel --config %s --no-autoupdate run example" % e.yml),
              "cloudflared runs the configured tunnel", e.tunnel())
        check("ai-tunnel" in e.watchdog(), "the idle watchdog runs", e.watchdog())
        check("pid %d" % tunnel in r.stdout and "pid %d" % watchdog in r.stdout,
              "on prints both pids", said(r))
        check(stat.S_IMODE(os.stat(e.state).st_mode) == 0o700, "the state directory is private")
        loose = [n for n in os.listdir(e.state)
                 if stat.S_IMODE(os.stat(os.path.join(e.state, n)).st_mode) & 0o077]
        check(not loose, "the state files are private", loose)
        if not macos and shutil.which("setsid"):
            check(os.getsid(tunnel) == tunnel and os.getsid(watchdog) == watchdog,
                  "both run in a session of their own")
        send(tunnel, signal.SIGHUP)
        send(watchdog, signal.SIGHUP)
        time.sleep(0.5)
        check(e.tunnel() and e.watchdog(), "both survive the hangup of the starting session")

        r = e.run("on")
        check(r.returncode == 0 and "already running" in r.stdout, "a second on is a no-op", said(r))
        check((e.pid("tunnel"), e.pid("watchdog"), e.starts()) == (tunnel, watchdog, 1),
              "the same processes keep running")

        r = e.run("status")
        check(r.returncode == 0, "status exits 0 while the tunnel runs", said(r))
        for pattern in (r"mode: +on-demand", r"tunnel: +running \(pid %d\)" % tunnel,
                        r"watchdog: +running \(pid %d\)" % watchdog,
                        r"last activity: +\d+s ago", r"idle limit: +1800s"):
            check(re.search(pattern, r.stdout), "status shows /%s/" % pattern, said(r))

        r = e.run("off")
        check(r.returncode == 0 and r.stderr == "", "off succeeds", said(r))
        check(not command_of(tunnel) and not command_of(watchdog), "off stops both")
        left = [n for n in os.listdir(e.state) if n.endswith(".pid") or n == "lock"]
        check(not left, "off removes the pid files", left)
        r = e.run("status")
        check(r.returncode == 1 and "not running" in r.stdout, "status exits 1 after off", said(r))
        r = e.run("off")
        check(r.returncode == 0 and "not running" in r.stdout, "a second off is harmless", said(r))


def test_macos_tools():
    test_on_off(macos=True)
    with Env(macos=True) as e:
        e.config("AI_TUNNEL_MODE=always-on\n")
        r = e.run("on")
        check(r.returncode == 2 and "systemd" in r.stderr and "on-demand" in r.stderr,
              "always-on without systemd says to use on-demand", said(r))


def test_background_pids():
    """The scripts this replaces printed $! too late, which set -u can reject."""
    with Env() as e:
        e.config()
        e.run("on")
        send(e.pid("watchdog"), signal.SIGKILL)
        wait_for(lambda: not e.watchdog())
        r = e.run("status")
        check(r.returncode == 0 and re.search(r"watchdog: +not running", r.stdout),
              "status shows a missing watchdog", said(r))
        r = e.run("on")
        check(r.returncode == 0 and "unbound" not in r.stderr and e.watchdog()
              and "pid %d" % e.pid("watchdog") in r.stdout and e.starts() == 1,
              "on restarts only a missing watchdog and prints its pid", said(r))
        watchdog = e.pid("watchdog")
        send(e.pid("tunnel"), signal.SIGKILL)
        wait_for(lambda: not e.tunnel())
        r = e.run("on")
        check(r.returncode == 0 and "unbound" not in r.stderr and e.tunnel()
              and "pid %d" % e.pid("tunnel") in r.stdout and e.pid("watchdog") == watchdog,
              "on restarts only a missing tunnel and prints its pid", said(r))


def test_failed_start():
    with Env() as e:
        e.config()
        e.write("cloudflared-fails", "")
        r = e.run("on")
        check(r.returncode == 1 and "cannot start" in r.stderr and "tunnel.log" in r.stderr,
              "a tunnel that dies is reported with its log", said(r))
        check(not e.pid("tunnel") and not e.running("__watchdog"), "no pid file or watchdog is left")


def test_token():
    with Env() as e:
        token = e.write(".secrets/tunnel.tok", TOKEN + "\n")
        e.config('AI_TUNNEL_TOKEN_FILE="~/.secrets/tunnel.tok"\n')
        r = e.run("on")
        out = r.stdout + r.stderr + e.run("status").stdout
        check(e.tunnel().endswith("cloudflared tunnel --no-autoupdate run --token-file " + token),
              "a token tunnel is given the file, not the token", e.tunnel())
        ps = subprocess.run(["ps", "-axww", "-o", "command="], capture_output=True, text=True).stdout
        check(TOKEN not in ps, "the token is not in the process list")
        state = "".join(e.read(os.path.join(e.state, n)) for n in os.listdir(e.state))
        check(TOKEN not in out + state, "the token is not printed or recorded")
        e.run("off")
        check(not e.running("cloudflared"), "off stops a token tunnel")


def test_environment_wins():
    with Env() as e:
        e.config("AI_TUNNEL_CONFIG=~/missing.yml\nAI_TUNNEL_IDLE_SECS=100\nAI_TUNNEL_NAME=fromfile\n")
        r = e.run("on", AI_TUNNEL_CONFIG=e.yml, AI_TUNNEL_NAME="", AI_TUNNEL_IDLE_SECS="777")
        check(r.returncode == 0 and e.tunnel().endswith("--config %s --no-autoupdate run" % e.yml),
              "environment variables override the file, even when empty", said(r) + e.tunnel())
        r = e.run("status")
        check(re.search(r"idle limit: +777s", r.stdout),
              "status shows the limit the watchdog really uses", said(r))
        r = e.run("off")
        check(r.returncode == 0 and not e.running("cloudflared"),
              "off stops a tunnel started with other settings", said(r))


FAST = {"AI_TUNNEL_IDLE_SECS": "2", "AI_TUNNEL_CHECK_SECS": "1"}


def idle_watchdog(*sessions):
    for name, line in sessions:
        with Env() as e:
            e.config()
            e.write("ssh-sessions", line + "\n")
            e.run("on", **FAST)
            time.sleep(4)
            check(e.tunnel() and e.watchdog(), "an SSH session (%s) keeps the tunnel up" % name)
            # Neither the listener nor a login that is not finished counts.
            e.write("ssh-sessions", "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups\n"
                                    "sshd-session: someone [priv]\nsshd: someone [net]\n"
                                    "sshd-session: [accepted]\n")
            check(wait_for(lambda: not e.running("cloudflared") and not e.running("__watchdog")),
                  "without a session the watchdog stops the tunnel and exits")
            check(not e.pid("tunnel") and not e.pid("watchdog"), "and removes the pid files")
            check(not e.exists("systemctl-calls"), "and never calls systemctl")


def test_idle_watchdog():
    idle_watchdog(("sshd-session", "sshd-session: someone@notty"), ("older sshd", "sshd: someone@pts/3"))


def test_idle_watchdog_forwarding():
    """ssh -N, ssh -W and ProxyJump hops are shown with the bare user name."""
    idle_watchdog(("only forwarding", "sshd-session: someone"),
                  ("only forwarding, older sshd, padded title", "sshd: someone  "))


def test_watchdog_exits_with_the_tunnel():
    with Env() as e:
        e.config()
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", **FAST)
        send(e.pid("tunnel"), signal.SIGKILL)
        check(wait_for(lambda: not e.running("__watchdog")), "the watchdog exits when the tunnel is gone")


def test_process_matching():
    with Env() as e:
        e.config()
        other = e.spawn("tunnel", "--config", "/elsewhere/other.yml", "--no-autoupdate", "run", "example")
        service = e.spawn("tunnel", "--no-autoupdate", "run", "--token", "x")
        # A pid file from before a reboot can name a process that is now
        # something else.
        os.makedirs(e.state, exist_ok=True)
        e.write(".local/state/ai-tunnel/tunnel.pid", "%d\n%s\n" % (
            other.pid, "%s/cloudflared tunnel --config %s --no-autoupdate run example" % (e.bin, e.yml)))
        r = e.run("status")
        check(r.returncode == 1, "a reused pid is not taken for the tunnel", said(r))
        e.run("off")
        check(other.poll() is None, "off does not kill a reused pid")
        e.run("on")
        check(e.starts() == 3 and e.tunnel(), "on starts the tunnel next to unrelated ones")
        ours = e.pid("tunnel")

        os.unlink(os.path.join(e.state, "tunnel.pid"))
        r = e.run("on")
        check(e.pid("tunnel") == ours and e.starts() == 3, "on adopts its tunnel when the pid file is lost", said(r))
        os.unlink(os.path.join(e.state, "tunnel.pid"))
        os.unlink(os.path.join(e.state, "watchdog.pid"))
        r = e.run("off")
        check(not command_of(ours) and not e.running("__watchdog"), "off catches strays", said(r))
        check(other.poll() is None and service.poll() is None, "unrelated cloudflared processes are left alone")


def test_failed_process_query():
    """When ps fails, nobody knows what runs: change nothing."""
    with Env() as e:
        e.config()
        e.write("ps-fails", "")
        r = e.run("on")
        check(r.returncode == 1 and "ps failed" in r.stderr and e.starts() == 0 and not e.pid("tunnel"),
              "on starts nothing when ps fails", said(r))
        e.remove("ps-fails")

        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", AI_TUNNEL_IDLE_SECS="2", AI_TUNNEL_CHECK_SECS="1")
        tunnel, watchdog = e.pid("tunnel"), e.pid("watchdog")
        e.write("ps-fails", "")
        r = e.run("on")
        check(r.returncode == 1 and "ps failed" in r.stderr and e.starts() == 1,
              "on starts no second tunnel when ps fails", said(r))
        r = e.run("off")
        check(r.returncode == 1 and "ps failed" in r.stderr and "not running" not in r.stdout,
              "off reports that ps fails", said(r))
        r = e.run("status")
        check(r.returncode == 1 and re.search(r"tunnel: +unknown", r.stdout)
              and re.search(r"watchdog: +unknown", r.stdout), "status says unknown when ps fails", said(r))
        time.sleep(2.5)
        check((e.pid("tunnel"), e.pid("watchdog")) == (tunnel, watchdog) and e.tunnel() and e.watchdog(),
              "both keep running and stay recorded")
        e.remove("ps-fails")
        e.remove("ssh-sessions")
        check(wait_for(lambda: not e.running("cloudflared") and not e.running("__watchdog")),
              "the watchdog still stops the idle tunnel once ps works again")


def test_watchdog_keeps_a_tunnel_without_pid_file():
    with Env() as e:
        e.config()
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", AI_TUNNEL_IDLE_SECS="2", AI_TUNNEL_CHECK_SECS="1")
        tunnel = e.pid("tunnel")
        # The same command, but not the process this watchdog looks after.
        other = e.spawn("tunnel", "--config", e.yml, "--no-autoupdate", "run", "example")
        os.unlink(os.path.join(e.state, "tunnel.pid"))
        check(wait_for(lambda: e.pid("tunnel") == tunnel) and e.watchdog(),
              "the watchdog records its tunnel again when the pid file is lost")
        e.remove("ssh-sessions")
        check(wait_for(lambda: not command_of(tunnel) and not e.running("__watchdog")),
              "and still stops it when idle")
        check(other.poll() is None, "but not another process with the same command")
    with Env() as e:
        e.config()
        e.run("on", AI_TUNNEL_CHECK_SECS="1")
        tunnel = e.pid("tunnel")
        os.unlink(os.path.join(e.state, "tunnel.pid"))
        send(tunnel, signal.SIGKILL)
        check(wait_for(lambda: not e.running("__watchdog")) and not e.pid("tunnel"),
              "without the pid file and the tunnel the watchdog exits")


def test_watchdog_remembers_its_tunnel():
    """tunnel.pid can disappear at any moment, also right after a check."""
    with Env() as e:
        e.config()
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", **FAST)
        tunnel = e.pid("tunnel")
        e.write("after-ps-one", 'rm -f "$HOME/.local/state/ai-tunnel/tunnel.pid" "$HOME/after-ps-one"\n')
        check(wait_for(lambda: not e.exists("after-ps-one")), "tunnel.pid is lost right after a check")
        check(wait_for(lambda: e.pid("tunnel") == tunnel) and e.watchdog(),
              "the watchdog still knows its tunnel and records it again")


def test_idle_stop_without_pid_file():
    with Env() as e:
        e.config()
        # The session holds off the idle stop until everything is in place.
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", **FAST)
        tunnel = e.pid("tunnel")
        other = e.spawn("tunnel", "--config", e.yml, "--no-autoupdate", "run", "example")
        # Lost each time the watchdog looks for SSH sessions, so also just before
        # it stops the tunnel.
        e.write("after-ps-all", 'rm -f "$HOME/.local/state/ai-tunnel/tunnel.pid"\n')
        e.remove("ssh-sessions")
        check(wait_for(lambda: not e.running("__watchdog")) and not command_of(tunnel),
              "the idle stop does not need tunnel.pid", e.read(".local/state/ai-tunnel/watchdog.log"))
        check(other.poll() is None, "and leaves another process with the same command alone")
        check(not e.pid("tunnel") and not e.pid("watchdog"), "and removes the pid files")
    with Env() as e:
        e.config()
        # Once the watchdog holds the lock, tunnel.pid is lost and ps fails.
        e.write("after-ps-all", """if [ -L "$HOME/.local/state/ai-tunnel/lock" ] && [ -e "$HOME/armed" ]; then
  rm -f "$HOME/.local/state/ai-tunnel/tunnel.pid" "$HOME/armed"
  touch "$HOME/ps-fails"
fi
""")
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", **FAST)
        tunnel = e.pid("tunnel")
        e.write("armed", "")
        e.remove("ssh-sessions")

        def failed_queries():
            return e.read("ps-failures").count("-p %d " % tunnel)

        # Only the watchdog asks now. Its first failed query is the idle stop; a
        # second one means that it dealt with that and came round again.
        if not check(wait_for(lambda: failed_queries() >= 1), "ps fails during the idle stop",
                     e.read(".local/state/ai-tunnel/watchdog.log")):
            return
        check(wait_for(lambda: failed_queries() >= 2) and command_of(tunnel) and e.watchdog(),
              "the watchdog does not take that for a stopped tunnel",
              e.read(".local/state/ai-tunnel/watchdog.log"))
        e.remove("ps-fails")
        check(wait_for(lambda: not e.running("__watchdog")) and not command_of(tunnel),
              "and stops the tunnel once ps works again")


def test_login_while_waiting_for_the_lock():
    with Env() as e:
        e.config()
        # The session holds off the idle stop until this test has the lock.
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        e.run("on", **FAST)
        lock = os.path.join(e.state, "lock")
        os.symlink(str(os.getpid()), lock)
        e.remove("ssh-sessions")
        # The tunnel runs and is recorded, so the watchdog only wants the lock for
        # the idle stop, after it saw no session.
        if not check(wait_for(lambda: "%d lock\n" % e.pid("watchdog") in e.read("lock-refusals")),
                     "the watchdog waits for the lock to stop the idle tunnel",
                     e.read(".local/state/ai-tunnel/watchdog.log")):
            return

        def last_activity():
            return os.stat(os.path.join(e.state, "last-activity")).st_mtime_ns

        before = last_activity()
        e.write("ssh-sessions", "sshd-session: someone@notty\n")
        os.unlink(lock)
        check(wait_for(lambda: last_activity() > before), "a login just before the idle stop counts as activity",
              e.read(".local/state/ai-tunnel/watchdog.log"))
        check(e.tunnel() and e.watchdog(), "and keeps the tunnel up",
              e.read(".local/state/ai-tunnel/watchdog.log"))
        e.remove("ssh-sessions")
        check(wait_for(lambda: not e.running("cloudflared") and not e.running("__watchdog")),
              "without the session the tunnel still idles out")


# An after-ps-one hook that holds the "on" started with HOLD_ON=1 once it has
# started its tunnel, until the test writes the file release. The old watchdog runs
# this ps too, but without HOLD_ON. Before the start, on asks about the first tunnel
# and the old watchdog, so the first other pid is that of the new tunnel. Gives up
# after 20 seconds or more, so that it cannot hang for ever.
HOLD_ON_HOOK = """case "${HOLD_ON:-} $* " in
  *" -p %d "* | *" -p %d "*) ;;
  "1 "*)
    if [ ! -e "$HOME/barrier" ]; then
      echo reached >"$HOME/barrier"
      for ((i = 0; i < 400; i++)); do
        [ ! -e "$HOME/release" ] || { echo released >>"$HOME/barrier"; break; }
        sleep 0.05
      done
    fi ;;
esac
"""


def test_watchdog_dies_while_the_tunnel_starts():
    for ps_fails in (False, True):
        with Env() as e:
            e.config()
            e.run("on")
            first, old = e.pid("tunnel"), e.pid("watchdog")
            send(first, signal.SIGKILL)
            if not check(wait_for(lambda: not e.tunnel()), "the first tunnel is gone"):
                continue
            e.write("after-ps-one", HOLD_ON_HOOK % (first, old))
            proc = subprocess.Popen([e.script, "on"], env={"HOME": e.home, "PATH": e.bin, "HOLD_ON": "1"},
                                    text=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE)
            e.others.append(proc)
            if not check(wait_for(lambda: e.read("barrier") == "reached\n", 20) and e.pid("tunnel") != first,
                         "on starts another tunnel and is held before it looks for the watchdog"):
                continue
            if ps_fails:
                e.write("ps-fails", "")
            send(old, signal.SIGKILL)
            if not check(wait_for(lambda: not command_of(old)), "the old watchdog is gone"):
                continue
            e.write("release", "")
            out, err = proc.communicate(timeout=30)
            detail = "exit %d\n%s%s" % (proc.returncode, out, err)
            check(e.read("barrier") == "reached\nreleased\n", "on was held until then", detail)
            if ps_fails:
                check(proc.returncode == 1 and "ps failed" in err and "tunnel started" in out
                      and "watchdog" not in out and e.tunnel() and not e.running("__watchdog"),
                      "when ps fails after the start, on says so and starts no watchdog", detail)
            else:
                check(proc.returncode == 0 and "watchdog started" in out and e.watchdog()
                      and e.pid("watchdog") != old and len(e.running("__watchdog")) == 1,
                      "on replaces a watchdog that died while the tunnel started", detail)


def test_config_template():
    """The role writes the unit name so that the shell reads it back unchanged."""
    with open(os.path.join(ROLE, "templates", "ai-tunnel.config.j2")) as f:
        template = f.read()
    # What Ansible's quote filter does, without needing Ansible here.
    values = {"ai_workstation_ai_tunnel_mode": "always-on",
              "ai_workstation_cloudflared_ssh_service_name": r"cloudflared\x20ssh"}

    def render(match):
        name, _, quoted = match.group(1).partition("|")
        value = values[name.strip()]
        return shlex.quote(value) if quoted.strip() == "quote" else value

    with Env() as e:
        e.config(re.sub(r"\{\{(.*?)\}\}", render, template))
        r = e.run("on")
        check(r.returncode == 0 and r"--user start cloudflared\x20ssh" in e.read("systemctl-calls"),
              "an escaped unit name keeps its backslash", said(r) + e.read("systemctl-calls"))


def test_concurrent_on():
    with Env() as e:
        e.config()
        env = {"HOME": e.home, "PATH": e.bin}
        procs = [subprocess.Popen([e.script, "on"], env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL) for _ in range(4)]
        codes = [p.wait(timeout=40) for p in procs]
        check(codes == [0] * 4 and e.starts() == 1 and len(e.running("__watchdog")) == 1,
              "four runs of on at once start one tunnel and one watchdog", (codes, e.starts()))
        e.run("off")
        dead = subprocess.Popen(["true"])
        dead.wait()
        os.symlink(str(dead.pid), os.path.join(e.state, "lock"))
        r = e.run("on")
        check(r.returncode == 0 and e.tunnel(), "a lock left by a dead process is ignored", said(r))


def test_stale_lock_is_removed_once():
    """Two runs that both see a dead holder must not both take the lock."""
    with Env() as e:
        e.config()
        dead = subprocess.Popen(["true"])
        dead.wait()
        os.makedirs(e.state)
        lock = os.path.join(e.state, "lock")
        os.symlink(str(dead.pid), lock)
        # Another run (this test) is just removing the stale lock.
        os.symlink(str(os.getpid()), lock + ".stale")
        proc = subprocess.Popen([e.script, "on"], env={"HOME": e.home, "PATH": e.bin},
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        time.sleep(1.5)
        check(e.starts() == 0 and os.readlink(lock) == str(dead.pid),
              "a stale lock is left to the run that is removing it")
        os.unlink(lock + ".stale")
        check(proc.wait(timeout=20) == 0 and e.starts() == 1, "and on goes ahead afterwards")
        check(not [n for n in os.listdir(e.state) if n.startswith("lock")], "no lock is left")


def test_watchdog_keeps_a_replaced_tunnel():
    """A tunnel replaced while the watchdog is about to exit stays watched."""
    with Env() as e:
        e.config()
        e.run("on", AI_TUNNEL_CHECK_SECS="1")
        lock = os.path.join(e.state, "lock")
        os.symlink(str(os.getpid()), lock)  # as a running "ai-tunnel on" would
        record = e.read(".local/state/ai-tunnel/tunnel.pid").split("\n", 1)[1]
        send(e.pid("tunnel"), signal.SIGKILL)
        time.sleep(2.5)
        new = e.spawn("tunnel", "--config", e.yml, "--no-autoupdate", "run", "example")
        e.write(".local/state/ai-tunnel/tunnel.pid", "%d\n%s" % (new.pid, record))
        os.unlink(lock)
        time.sleep(2.5)
        check(e.tunnel() and e.watchdog(), "the watchdog stays with the new tunnel")
        new.kill()
        new.wait()
        check(wait_for(lambda: not e.running("__watchdog")) and not e.pid("watchdog"),
              "and exits when that one is gone")


def test_always_on():
    with Env() as e:
        e.config("AI_TUNNEL_MODE=always-on\nAI_TUNNEL_IDLE_SECS=1\nAI_TUNNEL_CHECK_SECS=1\n")
        r = e.run("status")
        check(r.returncode == 1 and "inactive" in r.stdout and "cloudflared-ssh" in r.stdout,
              "status shows a stopped service and exits 1", said(r))
        r = e.run("on")
        check(r.returncode == 0 and "--user start cloudflared-ssh" in e.read("systemctl-calls"),
              "on starts the stopped service", said(r))
        r = e.run("on")
        check(r.returncode == 0 and "already running" in r.stdout
              and e.read("systemctl-calls").count(" start ") == 1, "a second on is a no-op", said(r))
        time.sleep(2.5)
        check(not e.running("__watchdog") and not e.running("cloudflared") and not e.pid("watchdog"),
              "on never starts a watchdog or a second cloudflared")
        r = e.run("status")
        check(r.returncode == 0 and re.search(r"mode: +always-on", r.stdout)
              and re.search(r"service: +cloudflared-ssh is active", r.stdout),
              "status shows the running service and exits 0", said(r))
        r = e.run("off")
        check(r.returncode == 1 and "--force" in r.stderr and " stop " not in e.read("systemctl-calls"),
              "off refuses to stop the service", said(r))
        r = e.run("off", "--force")
        check(r.returncode == 0 and "--user stop cloudflared-ssh" in e.read("systemctl-calls"),
              "off --force stops it", said(r))
        e.run("on", AI_TUNNEL_SYSTEMD_UNIT="my-tunnel")
        check("--user start my-tunnel" in e.read("systemctl-calls"), "the unit name can be set")
    for flag, word in (("unit-missing", "Unit not found"), ("unit-crashes", "journalctl")):
        with Env() as e:
            e.config("AI_TUNNEL_MODE=always-on\n")
            e.write(flag, "")
            r = e.run("on")
            check(r.returncode == 1 and word in r.stderr, "on reports a service that does not start (%s)" % flag, said(r))


def test_switch_to_always_on():
    """A watchdog left from on-demand mode only ever stops its own tunnel."""
    with Env() as e:
        e.config()
        e.run("on", AI_TUNNEL_IDLE_SECS="6", AI_TUNNEL_CHECK_SECS="1")
        e.config("AI_TUNNEL_MODE=always-on\n")
        e.run("on")
        r = e.run("status")
        check(r.returncode == 0 and "on-demand tunnel" in r.stdout, "status mentions the leftover tunnel", said(r))
        check(wait_for(lambda: not e.running("__watchdog"), 12) and not e.running("cloudflared"),
              "the leftover tunnel still idles out")
        check(" stop " not in e.read("systemctl-calls") and e.read("unit-state").strip() == "active",
              "the always-on service stays up")


def run_one(name):
    print(name)
    try:
        globals()[name]()
    except Exception:
        check(False, name + " ran to the end", traceback.format_exc())
    print("%d checks, %d failed" % (checks, len(failures)))
    return 1 if failures else 0


def main():
    if not os.path.exists(SCRIPT):
        sys.exit("FAIL: %s does not exist" % SCRIPT)
    names = [n for n in globals() if n.startswith("test_")]
    if len(sys.argv) == 2 and sys.argv[1] in names:
        sys.exit(run_one(sys.argv[1]))
    if len(sys.argv) > 1:
        sys.exit("usage: test_ai_tunnel.py [%s]" % " | ".join(names))

    # The tests mostly wait, and each has a HOME of its own, so they run side by
    # side, one process each.
    def in_process(name):
        return subprocess.run([sys.executable, os.path.abspath(__file__), name],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    failed = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for name, result in zip(names, pool.map(in_process, names)):
            print(result.stdout, flush=True)
            if result.returncode != 0:
                failed.append(name)
    print("%d tests, %d failed%s" % (len(names), len(failed), ": " + ", ".join(failed) if failed else ""))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
