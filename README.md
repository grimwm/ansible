# Workstation bootstrap

Ansible playbook that provisions a workstation on **Linux**, **macOS**, or
**Windows**: shell configuration, a terminal emulator, tmux, and an optional
developer toolchain. Every role is idempotent, so re-running it is the normal way
to pick up config changes.

## Quick start

Provision the machine you're sitting at:

```bash
make provision
```

Include the developer toolchain (Go, Rust, Neovim, git config):

```bash
make provision-dev
```

`make help` lists the targets, `make vars` lists the variables you can override.
On Linux the Makefile adds `-K` automatically so Ansible prompts for your sudo
password; macOS installs everything through Homebrew and never needs it.

To pass flags straight through to `ansible-playbook`, use `ARGS`:

```bash
make provision ARGS=--check
make provision-dev ARGS="-e golang_version=1.26.0"
```

Or skip the Makefile entirely:

```bash
ansible-playbook -K site.yml -e dev_machine=true
```

## Selective runs

Every role carries a tag matching its name, so you can re-run one piece of the
playbook instead of all of it. `make tags` lists everything available.

```bash
make provision ARGS="--tags tmux"
make provision-dev ARGS="--tags golang,rust"
```

Roles are also grouped, and each role's install steps are separated from its
config deployment:

| Tag | Selects |
| --- | --- |
| `shell` | `zsh`, `bash` |
| `terminal` | `tmux`, `kitty`, `iterm2` |
| `ai-workstation`, `ai` | `ai_workstation` |
| `dev` | `golang`, `rust`, `nvim`, `git`, `windows-dev` |
| `windows` | `wsl2`, `windows-dev` |
| `install` | Package installation and toolchain downloads, no config |
| `config` | Dotfile and shell drop-in deployment, no package management |

`--tags config` is the useful one day to day: it pushes edited dotfiles
(`tmux.conf`, the Neovim config, `base.zsh`, `kitty.conf`, git settings, SSH
hosts) without
touching a package manager, so it's fast and needs no sudo.

```bash
make provision-dev ARGS="--tags config"
```

Two things to know about narrowed runs:

- **`dev_machine` still applies.** `--tags golang` selects the role, but the
  role's `when` condition still has to pass, so use `make provision-dev` (or
  `-e dev_machine=true`) or nothing will run.
- **`homebrew` is tagged `always`.** It resolves the `brew` path that the macOS
  install tasks depend on, so it runs even when you narrow to another tag. On
  Linux and Windows it's a no-op. Add `--skip-tags homebrew` to opt out.

## What gets installed

Roles run in the order below. Anything gated on `dev_machine` is skipped unless
you pass `dev_machine=true` (which is what `make provision-dev` does).

| Role | `dev_machine` only | What it does |
| --- | --- | --- |
| `homebrew` | | macOS only: installs Homebrew if missing and resolves the `brew` path for later roles (Apple Silicon or Intel). |
| `zsh` | | Installs zsh on Linux. Creates `~/.zshrc.d/`, adds a sourcing loop to `~/.zshrc`, and deploys `base.zsh` (PATH additions, `ll`/`ltr` aliases, completion setup). |
| `bash` | | Creates `~/.bashrc.d/`, adds a sourcing loop to `~/.bashrc`, sources `~/.bashrc` from `~/.bash_profile` for login shells, and deploys `base.sh` (a two-argument `cd` matching zsh's builtin). |
| `ssh` | | Linux and macOS: writes the hosts listed in your private `~/.config/workstation/ssh_hosts.yml` to `~/.ssh/config.d/hosts.conf` and adds a marked block that includes that file at the top of `~/.ssh/config`, leaving the rest of the file alone. Does nothing until the list exists; see [SSH hosts](#ssh-hosts). |
| `golang` | yes | Installs the Go toolchain: Homebrew on macOS, and elsewhere the `go.dev` release pinned by `golang_version` into `~/.local/go`, replaced when the installed version doesn't match. Sets `GOPATH` to `~/.local/share/go` and adds Go to PATH via shell drop-ins (Unix, which leave `GOROOT` unset) or `GOROOT` + user PATH (Windows). |
| `rust` | yes | Installs Rust via `rustup`. Deploys a zsh drop-in (Unix) or adds `~/.cargo/bin` to the user PATH (Windows). |
| `nvim` | yes | Installs Neovim — apt/dnf on Linux, Homebrew on macOS, winget on Windows — plus the tree-sitter CLI, ripgrep and fd on Linux and macOS (and lazygit on macOS). Where a Linux distribution's Neovim is older than LazyVim needs, the official release goes into `~/.local/nvim`. Deploys a [LazyVim](https://www.lazyvim.org) configuration to `~/.config/nvim` or `%LOCALAPPDATA%\nvim`; see [Neovim](#neovim). |
| `git` | yes | Sets global git config on Unix: identity (only if `git_user_name`/`git_user_email` are set), aliases (`st`, `ci`, `co`, `br`, `amend`, `unstage`, `last`), `init.defaultBranch=main`, merge-on-pull, colored output, and prune-on-fetch. Deploys a git-aware prompt to `~/.zshrc.d/` and `~/.bashrc.d/`. |
| `tmux` | | Installs tmux — apt/dnf on Linux, Homebrew on macOS, MSYS2 via winget on Windows — and deploys `tmux.conf`. On Linux with systemd it also adds a drop-in for every `tmux-spawn-*.scope`: a pane survives an OOM kill of one of its processes, and a pane is capped at 75% of RAM. |
| `ai_workstation` | | Opt-in. With `ai_workstation_enabled=true`, deploys `ai-tmux-ensure` and `ai-watch` for a dedicated AI tmux server and restores it at boot. With `ai_workstation_cloudflared_ssh_tunnel=true`, installs `cloudflared` and a systemd user service that keeps a Cloudflare Tunnel for SSH connected. See [AI workstation and remote SSH](#ai-workstation-and-remote-ssh). |
| `kitty` | | Installs the kitty terminal on Linux and macOS and deploys `~/.config/kitty/kitty.conf`. |
| `iterm2` | | macOS only: installs iTerm2 via Homebrew Cask. |
| `wsl2` | | Windows only: enables the WSL and Virtual Machine Platform features (rebooting if needed), updates the WSL kernel, sets WSL 2 as the default, installs and defaults `wsl_default_distribution`, and writes `~/.wslconfig`. |
| `windows_dev` | yes | Windows only: installs dev tooling via winget (Windows Terminal, Git, VS Code, Docker Desktop, Postman, 7-Zip, Notepad++) and creates `Documents\Repositories` and `Documents\WSL`. |

Shell configuration is deployed as drop-in files rather than by editing your
rc files in place. Roles write to `~/.zshrc.d/*.zsh` and `~/.bashrc.d/*.sh`; the
`zsh` and `bash` roles add a single Ansible-managed block to `~/.zshrc` and
`~/.bashrc` that sources everything in those directories.

## Variables

Run `make vars` for the current list. All of these can be overridden with
`-e<name>=<value>` or set in inventory host/group vars.

| Variable | Default | Purpose |
| --- | --- | --- |
| `dev_machine` | `false` | Install the developer toolchain: Go, Rust, Neovim, git config, and (on Windows) `windows_dev`. |
| `git_user_name` | unset | Global git identity name. Not configured when unset. |
| `git_user_email` | unset | Global git identity email. Not configured when unset. |
| `golang_version` | `1.25.6` | Go toolchain version to install. |
| `ssh_identity_file` | `~/.ssh/id_ed25519` | Key offered to every SSH host the role writes. |
| `ssh_hosts_file` | `~/.config/workstation/ssh_hosts.yml` | Private list of SSH hosts, kept outside the repository. |
| `ai_workstation_enabled` | `false` | Deploy the AI tmux helpers and restore the AI tmux server at boot. |
| `ai_workstation_cloudflared_ssh_tunnel` | `false` | Install `cloudflared` and run a Cloudflare Tunnel for SSH (Linux). |
| `ai_workstation_cloudflared_ssh_token_file` | `~/.secrets/cloudflared-ssh.tok` | File holding the tunnel token, created by you and never committed. |
| `wsl_default_distribution` | `Ubuntu` | WSL distro to install. A bare name tracks the newest stable LTS; pin (e.g. `Ubuntu-24.04`) for reproducibility. |

Larger structures — the winget package list, the created Windows directories,
the git alias list, and the `.wslconfig` resource limits — live in the
corresponding `roles/*/defaults/main.yml` and are meant to be overridden there or
via inventory vars.

## AI workstation and remote SSH

The `ai_workstation` role sets up a Linux workstation so AI coding agents can
work on it over SSH without getting in the way of the person who owns it. Both
parts are opt-in, so a normal `make provision` changes nothing here:

```bash
# Dedicated AI tmux server helpers (ai-tmux-ensure, ai-watch), restored at boot
make provision ARGS="-e ai_workstation_enabled=true --tags ai-workstation"

# cloudflared plus a systemd user service that keeps an SSH tunnel connected
make provision ARGS="-e ai_workstation_cloudflared_ssh_tunnel=true --tags ai-workstation"
```

The helpers need `tmux` 3.2 or newer, which the `tmux` role installs. The AI
agent CLIs (for example Claude Code or Muse Code) and `gh` are installed and
signed in by you; the role does not manage them.

### What it deploys

| Path | What it is |
| --- | --- |
| `~/.local/bin/ai-tmux-ensure` | Creates the `main` session on the separate tmux server `tmux -L ai` if it is missing, with windows `claude`, `muse` and `shell` started in `~/Documents/Repositories`. Sets `window-size largest`. Safe to run any time: it never sends keys to a pane. |
| `~/.local/bin/ai-watch` | Attaches to that server **read-only**, for watching agents without typing into them. |
| `~/.config/systemd/user/ai-tmux.service` | Runs `ai-tmux-ensure` once at boot (Linux with systemd). |
| `~/.local/bin/cloudflared` | Cloudflare's tunnel client, pinned by `ai_workstation_cloudflared_version` and checked against its SHA-256 digest. An existing install of the same version is left alone. |
| `~/.config/systemd/user/cloudflared-ssh.service` | Runs `cloudflared tunnel run` with the token read from a private file. Enabled and started only once that file exists. |

Lingering is enabled for your user (`loginctl enable-linger`), so these user
services start at boot and keep running after you log out.

### Dedicated AI tmux server

AI agents run in `tmux -L ai`, a tmux server of its own that does not load
`~/.tmux.conf`. Your own tmux sessions, options and prefix key stay separate.

```bash
ai-tmux-ensure                 # create the AI session if it is missing
tmux -L ai attach -t main      # attach interactively
ai-watch                       # attach read-only (default session: main)
ai-watch other-session         # read-only, another session
ai-watch --rw                  # attach with write access, same as a normal attach
```

In read-only mode keystrokes never reach the panes, but tmux commands still
work: the prefix followed by `[` enters copy mode to scroll and search, the
prefix with `n`, `p` or `w` switches windows, and the prefix with `d` detaches.
`ai-watch --help` prints this.

`window-size largest` keeps a window at the size of the largest attached
terminal, so a small terminal watching alongside a larger one does not shrink
it. If the small terminal is the only one attached, it still sets the size;
watch from a terminal at least as large as the agents need, or detach when done.

### Worktrees for agents

Agents should not edit the checkout you use yourself. Each piece of agent work
gets its own `git worktree` on its own branch, and the worktree is removed
after the branch is merged:

```bash
cd ~/Documents/Repositories/<repo>
git fetch origin
git worktree add /tmp/wt-<repo>-<topic> -b <branch> origin/main
# ... work, commit and push from /tmp/wt-<repo>-<topic> ...
git worktree remove /tmp/wt-<repo>-<topic>
```

### Remote SSH through Cloudflare Tunnel and Access

The workstation runs a Cloudflare Tunnel, so it needs no open inbound port. In
the Cloudflare dashboard, create a tunnel, add a public hostname such as
`ssh.example.com` that points to the service `ssh://localhost:22`, and protect
that hostname with a Zero Trust Access application. Put the tunnel's token in
the token file on the workstation, readable only by you:

```bash
mkdir -p ~/.secrets && chmod 700 ~/.secrets
install -m 600 /dev/null ~/.secrets/cloudflared-ssh.tok
nano ~/.secrets/cloudflared-ssh.tok     # paste the tunnel token
make provision ARGS="-e ai_workstation_cloudflared_ssh_tunnel=true --tags ai-workstation"
systemctl --user status cloudflared-ssh.service
```

The token is a secret: it is never stored in this repository or written into
the unit file. Instead of editing the file by hand, you can pass the token at
run time from a password manager, for example with the 1Password CLI:

```bash
make provision ARGS="-e ai_workstation_cloudflared_ssh_tunnel=true \
  -e ai_workstation_cloudflared_ssh_tunnel_token=\"$(op read 'op://<vault>/<item>/credential')\""
```

The task that writes the token file hides its value from the log.

On the **client** machine (the one connecting in), install `cloudflared` and
add this to `~/.ssh/config`:

```
Host workstation
    HostName ssh.example.com
    User <user>
    ProxyCommand cloudflared access ssh --hostname %h
```

Then `ssh workstation` opens a browser login for Access the first time. For an
unattended agent, create an Access service token and let `cloudflared` read it
from the environment variables `TUNNEL_SERVICE_TOKEN_ID` and
`TUNNEL_SERVICE_TOKEN_SECRET`, which keeps it out of the SSH config and off the
command line.

Once connected, an agent runs `ai-tmux-ensure` and works inside
`tmux -L ai`, in its own worktree. You can watch with `ai-watch`.

## SSH hosts

Host names and login names are personal, so none are kept in this repository.
List yours in `~/.config/workstation/ssh_hosts.yml` on each workstation, and
copy that file to a new machine before provisioning it:

```yaml
- alias: web          # what you type after `ssh`
  hostname: server.example.com
  user: jdoe
```

The `ssh` role writes them to `~/.ssh/config.d/hosts.conf` and includes that
file from a marked block at the top of `~/.ssh/config`. Both carry a comment
saying they are managed and how to change them, because an edit made to either
is undone by the next run. To change a host, edit the list and run:

```bash
make provision ARGS="--tags ssh"
```

Hosts you write by hand elsewhere in `~/.ssh/config` are left alone.

## Neovim

The editor config is [LazyVim](https://www.lazyvim.org), the distribution
[Omarchy](https://omarchy.org) ships. Keymaps, options and autocmds are
LazyVim's own ([keymap reference](https://www.lazyvim.org/keymaps)); the files
in `roles/nvim/files/nvim/` hold only what differs:

| File | What it changes |
|------|-----------------|
| `lua/config/lazy.lua` | The enabled LazyVim extras: neo-tree, prettier, and the Go, PHP, Python and Rust language packs. One `import` line each. |
| `lua/config/options.lua` | Absolute line numbers, intelephense for PHP, the Go bin directories on `PATH`. |
| `lua/config/keymaps.lua` | `Esc Esc` also leaves terminal mode in a plain `:terminal`, as it does in LazyVim's own terminals; `Ctrl+w '` opens a new window to the right. |
| `lua/plugins/` | Catppuccin Mocha, no animated scrolling, neo-tree width and visible dotfiles, clippy for Rust. |

Keys worth knowing: `Space Space` finds files, `Space s g` greps, `Space e`
toggles the file tree, `Shift+h`/`Shift+l` switch buffers, `Ctrl+/` toggles a
terminal, and `Esc Esc` leaves terminal mode.

Plugins update from inside Neovim, not from Ansible: lazy.nvim checks in the
background and `:Lazy update` applies what it found. The role deploys only the
files above and never touches `lazy-lock.json`, so those updates survive a
rerun. When the deployed files change, the role runs `:Lazy sync` once,
headlessly, so the next start is already clean. LazyVim needs Neovim
`0.11.2` or newer; the role warns when the installed one is older.

## Prerequisites

Install the full `ansible` package rather than `ansible-core`, since this
playbook needs `community.general`, `ansible.windows`, and `community.windows`,
all of which the full package bundles.

```bash
# macOS
brew install ansible

# Debian/Ubuntu
sudo apt install ansible

# Fedora/RHEL
sudo dnf install ansible
```

Changes to the playbook must pass `make lint`, which runs `ansible-lint` with
the `production` profile (`.ansible-lint`); CI runs the same check on every
pull request. There is nothing to install: the first `make lint` builds a
private virtualenv in `.venv-lint/` holding the `ansible-lint` release pinned in
the `Makefile`, the same one CI uses. It needs only `python3` with the `venv`
module, which macOS and Fedora/RHEL include; on Debian/Ubuntu add it with
`sudo apt install python3-venv`. On Windows run it inside WSL, like Ansible
itself.

If you're on `ansible-core` instead, install the collections explicitly:

```bash
ansible-galaxy collection install -r requirements.yml
```

Ansible can't act as a control node natively on Windows. Install WSL
(`wsl --install`), then install Ansible inside it using the Linux instructions
above.

On Windows targets, `winget` must already be present — it ships with the App
Installer on current Windows 10 and 11.

## Targeting other hosts

`inventory/localhost.yml` defines only `localhost` with `ansible_connection:
local`, so out of the box this provisions the machine running the playbook. To
provision a remote or Windows host, add it to the inventory with the appropriate
connection variables; `site.yml` targets `all` and branches on
`ansible_facts['os_family']`, so the same playbook applies.

## Layout

```
site.yml            Playbook: role order and dev_machine gating
ansible.cfg         inventory/, roles/, collections/ paths
Makefile            provision / provision-dev / vars entry points
requirements.yml    Galaxy collections (only needed on ansible-core)
inventory/          localhost, local connection
roles/<name>/
  tasks/main.yml    Imports install.yml and/or config.yml, applying those tags
  tasks/install*.yml  Per-OS install steps
  tasks/config*.yml   Per-OS config deployment
  files/            Config deployed verbatim (tmux.conf, nvim/, base.zsh, ...)
  defaults/         Overridable variables
```

Roles split OS-specific work into separate `install_linux.yml` /
`install_macos.yml` / `install_windows.yml` files pulled in with `include_tasks`
and an `ansible_facts` condition. Because inclusion is dynamic, a Linux run never
parses the Windows tasks, so it won't fail on the Windows collections being
absent.

Per-role tags are declared in `site.yml`; the `install` and `config` tags are
applied in each role's `tasks/main.yml` at the import. `wsl2` is the one role
without that split, since enabling the Windows features and writing
`.wslconfig` live in the same task file.
