# Settings and process helpers shared by ai-browser-start, -stop and -status. Sourced, not run.
#
# Every setting can be overridden from the environment, so a second, isolated stack can run beside
# the live one (see "A separate test stack" in README.md).

# Settings recorded at provisioning (for example a custom KasmVNC directory). They only
# fill in what the environment does not set.
_ai_browser_defaults="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ai-browser.defaults"
# shellcheck source=/dev/null
[ ! -r "$_ai_browser_defaults" ] || . "$_ai_browser_defaults"
unset _ai_browser_defaults

LIVE_DISPLAY=:99
export AI_BROWSER_DISPLAY="${AI_BROWSER_DISPLAY:-$LIVE_DISPLAY}"
export AI_BROWSER_PORT="${AI_BROWSER_PORT:-6080}"             # viewer (the tunnel points here)
export AI_BROWSER_VNC_PORT="${AI_BROWSER_VNC_PORT:-6082}"     # KasmVNC server, behind the viewer
export AI_BROWSER_CDP_PORT="${AI_BROWSER_CDP_PORT:-9222}"     # Chrome DevTools, for agents
export AI_BROWSER_DATA="${AI_BROWSER_DATA:-$HOME/.local/share/ai-browser}"
export AI_BROWSER_STATE="${AI_BROWSER_STATE:-$HOME/.local/state/ai-browser}"
export AI_BROWSER_KASMVNC="${AI_BROWSER_KASMVNC:-$HOME/.local/opt/kasmvnc}"
PROFILE="$AI_BROWSER_DATA/chrome-profile"

# /tmp on sff is a small RAM disk (SR-39). Chrome and the rest put their scratch files here instead.
export TMPDIR="${TMPDIR:-$HOME/tmp}"
mkdir -p "$TMPDIR"

# A test display that shares one of the live settings would fight over the Chrome profile or ports.
if [ "$AI_BROWSER_DISPLAY" != "$LIVE_DISPLAY" ] && {
  [ "$AI_BROWSER_PORT" = 6080 ] || [ "$AI_BROWSER_VNC_PORT" = 6082 ] || [ "$AI_BROWSER_CDP_PORT" = 9222 ] ||
  [ "$AI_BROWSER_DATA" = "$HOME/.local/share/ai-browser" ] || [ "$AI_BROWSER_STATE" = "$HOME/.local/state/ai-browser" ]
}; then
  echo "ai-browser: display $AI_BROWSER_DISPLAY needs its own AI_BROWSER_PORT, _VNC_PORT, _CDP_PORT, _DATA and _STATE" >&2
  exit 2
fi

# pids_with <program> <word>...: this user's processes whose program name and command line match.
# <program> is compared with the file name of the running executable, or of the script when an
# interpreter runs it. Each <word> must be a whole command-line argument, so :9 never matches :99
# and one profile path never matches a longer one.
pids_with() {
  local program="$1" pid line first second word; shift
  for pid in $(pgrep -u "$(id -u)" -f -- "$program"); do
    # Chrome rewrites its command line with spaces, others use NUL; read both the same way.
    line="$(tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline")" || continue
    read -r first second _ <<<"$line" || true
    case "${first##*/}" in
      "$program") ;;
      node|python3|python3.*) [ "${second##*/}" = "$program" ] || continue;;
      *) continue;;
    esac
    for word in "$@"; do [[ " $line " == *" $word "* ]] || continue 2; done
    echo "$pid"
  done
}

# TigerVNC's server is also called Xvnc. Only KasmVNC's takes -KasmPasswordFile, and there is one
# per display, so this can never select a TigerVNC server.
kasmvnc_pids() { pids_with Xvnc "$AI_BROWSER_DISPLAY" -KasmPasswordFile; }
chrome_pids() {
  local pid
  for pid in $(pids_with chrome "--user-data-dir=$PROFILE"); do
    # Chrome's helper processes carry --type; signalling only the main one closes it cleanly.
    tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline" | grep -q -- ' --type=' || echo "$pid"
  done
}
watcher_pids() { pids_with ai-browser-fit-watcher "$AI_BROWSER_DISPLAY"; }
proxy_pids() { pids_with ai-browser-proxy "--port=$AI_BROWSER_PORT"; }

cdp_up() { curl -fsS -m 3 "http://127.0.0.1:$AI_BROWSER_CDP_PORT/json/version" >/dev/null 2>&1; }
viewer_up() { curl -fsS -m 3 "http://127.0.0.1:$AI_BROWSER_PORT/healthz" >/dev/null 2>&1; }
display_up() { DISPLAY="$AI_BROWSER_DISPLAY" timeout 3 xdpyinfo >/dev/null 2>&1; }
port_open() { ss -Hltn "sport = :$1" | grep -q .; }

# wait_until <seconds> <command>...
wait_until() {
  local end=$((SECONDS + $1)); shift
  until "$@"; do [ "$SECONDS" -lt "$end" ] || return 1; sleep 0.2; done
}
none_left() { [ -z "$("$1")" ]; }

# stop_all <pid function> <seconds>: asks the processes to quit and waits until they have.
stop_all() {
  local pids; pids="$("$1")"
  [ -n "$pids" ] || return 0
  # shellcheck disable=SC2086 # one word per pid
  kill $pids 2>/dev/null || true
  wait_until "$2" none_left "$1"
}
