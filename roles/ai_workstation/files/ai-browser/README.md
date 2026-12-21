# The sff AI browser and its live viewer

How the shared AI browser on the workstation `sff` is run, and how William
watches it, and takes over when he chooses, from a phone or a desktop. The
files in this folder are the source of the copies running on `sff`.
They are deployed by the `ai_workstation` role of the public Ansible repository
`grimwm/ansible`; change them there, not on the machine.

## Pieces

| Piece | Where | Notes |
|---|---|---|
| KasmVNC `Xvnc :99` | `127.0.0.1:6082` | The screen. It takes the size of whoever is watching: portrait on a phone, landscape on a desktop. Installed for one user, see below. |
| Google Chrome | CDP `127.0.0.1:9222` | Persistent profile `~/.local/share/ai-browser/chrome-profile`, so tabs and sign-ins survive restarts. |
| `ai-browser-fit-watcher` | | Keeps the Chrome window as large as the screen. |
| `ai-browser-proxy` | `127.0.0.1:6080` | Serves the viewer page (`web/`), KasmVNC's own web client under `/kasm/`, its WebSocket, and `/api/` for the mode, the phone layout and text selection. |
| State | `~/.local/state/ai-browser/` | Logs; `vnc-mode` (`viewonly` or `interactive`); `last-done.json` (when and how the last takeover ended). These are output: editing them changes nothing. |

Everything listens on `127.0.0.1` only. Remote access goes through the
Cloudflare Tunnel and a Cloudflare Zero Trust Access application that allows
only William; the tunnel points at `http://127.0.0.1:6080`. Do not write the
viewer hostname into prompts, tickets or repositories.

## Commands

- `ai-browser-start` starts whatever is not running and leaves the rest alone, so it is safe to repeat. A new screen is always read-only. `--interactive` and `--viewonly` also switch the mode.
- `ai-browser-stop` stops everything. Chrome closes by itself first, so its tabs come back.
- `ai-browser-status` reports each piece, the mode and the open tabs.
- `ai-browser-install-kasmvnc [file.rpm]` installs KasmVNC.

## Install

From a checkout of `grimwm/ansible`, on the workstation itself:

```bash
make provision ARGS="-e ai_workstation_ai_browser=true --tags ai-workstation"
```

This copies this folder to `~/.local/share/ai-browser/viewer`, links
`ai-browser-start`, `-stop`, `-status` and `-install-kasmvnc` into `~/.local/bin`,
installs `ai-browser-shot` there, installs KasmVNC for this user if it is
missing, and enables the `ai-browser.service` user unit so the browser starts at
boot. It never starts, stops or restarts a running browser. Turn parts off with
`-e ai_workstation_ai_browser_install_kasmvnc=false` or
`-e ai_workstation_ai_browser_boot_service=false`; see the role defaults for the
directories.

To install by hand instead:

```bash
mkdir -p ~/.local/share/ai-browser/viewer ~/.local/bin
cp -r ./* ~/.local/share/ai-browser/viewer/
for f in start stop status install-kasmvnc; do
  ln -sfn ~/.local/share/ai-browser/viewer/ai-browser-$f ~/.local/bin/ai-browser-$f
done
ai-browser-install-kasmvnc
```

`ai-browser-shot [output.png]` saves a PNG of the display as it is right now, so
agents can look at the screen without a viewer. It only reads the display.

The scripts find each other and `web/` next to themselves, so keep the folder
together. It needs `node` 22 or later (the proxy uses the global `WebSocket`), `python3`, `google-chrome`, `rpm2cpio` and `cpio`.
`ai-browser.service` is an optional systemd user unit that starts it at boot.

KasmVNC goes into `~/.local/opt/kasmvnc-<version>`, unpacked from the official
RPM with a pinned checksum. Do not install that RPM with `dnf`: it replaces
TigerVNC's server package, which other displays on `sff` use. Its programs are
also called `Xvnc` and `vncconfig`, so never add its folder to `PATH`, and never
stop it with `pkill Xvnc`.

## Read-only and taking over

Watching is read-only until someone presses **Take over**. **Hand back** ends
it, for every viewer and every later visit. It also ends by itself when nobody
has been watching for five minutes, and whenever the screen or the proxy starts.

The KasmVNC server enforces this, not the page. It starts with
`AcceptPointerEvents`, `AcceptKeyEvents`, `AcceptCutText` and `SendCutText` off,
and drops input it does not accept, whatever a viewer sends. `/api/mode` switches
the four with KasmVNC's `vncconfig` and reads them back. If one cannot be
switched off, nobody can connect (`ai-browser-control.js`). Handing back also
releases a mouse button that was still held and disconnects every viewer once.

KasmVNC has a password, but nobody types it: `ai-browser-start` makes a new one
for each screen and the proxy adds it. It keeps other local programs and pages
from going around the proxy. The proxy accepts mode changes and WebSockets only
from its own page (same origin), and only under a loopback name or, through the
tunnel, a name without a port.

Control belongs to the screen, not to one tab: a reload during a takeover keeps
it, and a second viewer can use it too. Programs of other users on the machine
are not kept out, neither here nor from Chrome's port 9222.

The phone's layout button, text selection and clipboard go to Chrome over CDP, where
KasmVNC cannot check them. The proxy refuses them itself while read-only
(`whileInControl` in `ai-browser-control.js`), and a hand back waits for a running
one. They are a fixed list of actions; a viewer cannot send CDP commands or scripts
of its own.

Agents use Chrome over CDP, which does not depend on the mode. Before touching a
page, check `vnc-mode` so as not to type over William. While a phone watches, the tab
that is showing is a phone for agents too: see the next section.

## The phone layout

While the viewer that connected last is a phone, the tab that is showing is a phone:
412 px wide (the width of a common Android phone), with a touch screen and the user
agent of Chrome on Android, so sites send their mobile version. It uses the same
emulation as DevTools (`ai-browser-layout.js`).

- It follows the tab that is showing. New tabs are phones from their first document.
- It ends when a desktop viewer connects, when the person chooses **Desktop** with the button in the bar, and five seconds after the phone disconnects. Chrome ends it by itself when the proxy stops or crashes, because emulation lasts only as long as the CDP connection that asked for it.
- The button needs control. Connecting, which also sets the size of the screen, changes the layout for any viewer, read-only or in control: the address of the connection names the layout.
- The button shows the layout in use. If another viewer switches the shared layout, this viewer follows it on its next check, so the next tap always requests the other layout.

A site picks its layout while it loads, so an open page has to be loaded again. The
button always does that, and so does connecting: the tab that is showing always loads
for the connecting device's layout (phone loads mobile, desktop loads desktop), even
with filled-in form fields and even while another program such as Playwright is
connected to the tab. There is no **Reload** button state; a page that is briefly
stale (still loading) is retried automatically. When the phone leaves, nothing is
loaded again, since the page may be waiting for a sign-in code.

The one exception is a page that really asks "Leave site?", because it has unsaved
work. When connecting or switching tabs caused the load, the proxy answers the dialog
with "stay": the page keeps its work and its old layout, and loading is tried again on
the next connection, tab switch or toggle. The toggle is the person asking, so the
person answers that dialog on the screen. Emulation (size, touch, user agent) switches
at once either way; only the layout the site chose while loading waits.

Do not try to predict the dialog by looking for `beforeunload` handlers. Notion and
many other apps keep `onbeforeunload` and `beforeunload` listeners on every page, to
save the scroll position for example, and object to leaving only while something is
unsaved. That a handler exists says nothing about whether it will object, and only
leaving the page runs it. Such a check once kept every Notion page in the desktop
layout on a phone. What remains is a small risk: another program attached to the tab
gets the dialog too, and could answer "leave" before the proxy answers "stay".

Good to know when changing it:

- `Page.reload` and `location.reload()` send a form a second time without asking. `_load` uses `location.replace()`.
- A new tab is held until its emulation has been sent. It answers only after it goes on, so waiting for the answer first would block it. A document still reads whether it is on a touch screen while it is created, so a tab that opens while a phone watches can end up with a document without it even though its request went out as a phone. The layout confirms a stale tab on the next tick, and never loads a tab again that may still be on its first load (one history entry, seen recently, still loading), so a link that works only once stays working; a settled tab loads like any other stale one.
- Mouse events keep working under emulation, and the touches of the phone stay mouse events. Sites see a touch screen but get clicks.
- Which tab is showing comes from `tabActive` in Chrome's tab targets. `document.visibilityState` is no help: Playwright makes every tab claim to be visible.

## The viewer page

`web/index.html` frames KasmVNC's client and adds a bar with the state and the
button. `web/viewer.js` connects, reconnects and translates touch:

| Touch | Does |
|---|---|
| Tap, double tap | Click, double click |
| Swipe | Scrolls with the finger and coasts after a flick |
| Long press on text | Selects the word, with a handle at each end and a menu: Copy, Cut, Paste, Select all. Also where the site forbids selecting (`user-select: none`) |
| Long press on text, move | Extends the selection |
| Drag a handle | Moves that end of the selection |
| Tap on the selection, elsewhere | Shows or hides the menu; clears the selection |
| Long press in an empty text field | The menu with Paste and Select all |
| Long press on anything else, lift | Nothing. Chrome's desktop menu (Back, Print, Inspect) never opens from a phone |
| Long press there, move | Drag: moves sliders |
| Two fingers | Zooms the picture |
| Keyboard button | Opens the phone's keyboard |

There is nothing to switch between scrolling and dragging; `web/gestures.js`
tells them apart. KasmVNC's own touch handling makes a swipe a mouse drag, which
selects text, so the page handles every touch before KasmVNC sees it.

The selection is the real one of the remote page. `web/selection.js` draws the handles
and the menu, `ai-browser-selection.js` takes the requests, and `ai-browser-page-agent.js`
is the part that runs in the remote page. Cut and Paste show up only where text can be
edited. Copy and Cut write to the phone's clipboard and Paste reads it; if the phone's
browser does not allow that, a box opens to copy from or paste into. Passwords cannot
be copied. Text in frames and web components is left to the mouse: a long press with a
move selects there, without handles or a menu.

Sites often forbid selecting text in their phone version, Notion on nearly all of it.
Chrome would then neither highlight nor copy the text, so the page agent adds a style
sheet to the page that allows it, and removes it once nothing is selected.

A right click is for a mouse, and for a laptop with a touch screen. A phone never sends
one, also not when the page does not answer.

Good to know when changing it:

- Notices float over the picture. If the bar grew, the remote screen would change size.
- A KasmVNC scroll message has a position, but the server ignores it and scrolls what is under its pointer. The page moves the pointer at the start of each touch.
- `SCROLL_FACTOR_H/V=120` in `ai-browser-start` makes one unit of scrolling one pixel, because Chrome scrolls 120 px per wheel step. In the phone layout it is one pixel of the page, which is larger. If swipes ever run ahead of or behind the finger, Chrome changed that number.
- KasmVNC's client never sends the same clipboard text twice, even when the server refused it. That is why the page turns sending off while watching on a desktop, where the client sends by itself.
- The page reaches KasmVNC's client through DOM events and its documented frame messages. Run the end-to-end check after upgrading KasmVNC.

## A separate test stack

Never test on the live screen. Give a second one its own everything;
`ai-browser-start` refuses a display other than `:99` that shares a setting with
the live one.

```bash
export AI_BROWSER_DISPLAY=:98 AI_BROWSER_PORT=7085 AI_BROWSER_VNC_PORT=7086 AI_BROWSER_CDP_PORT=9298
export TMPDIR=~/tmp AI_BROWSER_DATA=~/tmp/ai-browser-test/data AI_BROWSER_STATE=~/tmp/ai-browser-test/state
./ai-browser-start
PLAYWRIGHT=/path/to/node_modules/playwright-core node <checkout>/roles/ai_workstation/tests/ai-browser/ai_browser_viewer.js ~/tmp/ai-browser-test/shots
./ai-browser-stop
```

The check drives the viewer as a phone and as a desktop and reads over CDP what
reached the remote page. It covers read-only (including input sent straight to
the server), taking over and handing back, reloads and new tabs, every gesture
above, typing, paste and resizing, the phone layout with and without agents, text
selection, and that the proxy refuses all of it while read-only. It kills and restarts
the test proxy once. `make test-ai-browser` runs the smaller tests, which need only Node.js.
