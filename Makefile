PLAYBOOK := ansible-playbook site.yml

# Pass -K (ask become password) automatically on Linux where tasks need sudo.
# macOS uses Homebrew for installs so become is never required.
BECOME_FLAG := $(shell [ "$$(uname -s)" = Linux ] && echo -K)

# Raw ansible-playbook arguments, forwarded verbatim.
#   make provision ARGS=-edev_machine=true
#   make provision ARGS="--tags tmux --check"
ARGS ?=

# Files scanned by `make vars` for variables documented with a `## ` comment.
VAR_SOURCES := site.yml $(wildcard roles/*/defaults/main.yml)

# ansible-lint runs from a private virtualenv at the version pinned here, so a
# local run and CI lint with the same release whatever the OS packages ship.
# Bump the pin to upgrade; the next `make lint` rebuilds the virtualenv.
ANSIBLE_LINT_VERSION := 26.11.1
PYTHON ?= python3
LINT_VENV := .venv-lint
LINT_STAMP := $(LINT_VENV)/.ansible-lint-$(ANSIBLE_LINT_VERSION)

.PHONY: help vars tags lint test test-ai-browser test-ai-tunnel provision provision-dev

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  %-16s %s\n", $$1, $$2}'
	@printf '\nForward ansible flags with ARGS, e.g.\n'
	@printf '  make provision ARGS=-edev_machine=true\n'
	@printf '  make provision ARGS="--tags tmux --check"\n'
	@printf '  make provision-dev ARGS="--tags config"\n'
	@printf '\nRun "make vars" to list variables you can pass with -e.\n'
	@printf 'Run "make tags" to list values you can pass to --tags.\n'

vars: ## List documented variables that can be passed with -e<name>=<value>
	@printf '  %-26s %-18s %s\n' NAME DEFAULT DESCRIPTION
	@grep -hE '^[[:space:]]*#?[[:space:]]*[a-z_]+:.*##' $(VAR_SOURCES) | sort | \
		awk -F'##' '{ \
			h = $$1; d = $$2; \
			sub(/^[[:space:]]*#?[[:space:]]*/, "", h); \
			n = h; sub(/:.*/, "", n); \
			v = h; sub(/^[^:]*:[[:space:]]*/, "", v); gsub(/"/, "", v); \
			sub(/[[:space:]]+$$/, "", v); sub(/^[[:space:]]+/, "", d); \
			printf "  %-26s %-18s %s\n", n, v, d }'

tags: ## List available --tags values
	@$(PLAYBOOK) --list-tags | \
		sed -n 's/.*TASK TAGS: \[\(.*\)\]/\1/p' | \
		tr ',' '\n' | sed 's/^ *//;s/ *$$//' | sort -u | \
		awk 'NF {printf "  %s\n", $$0}'

# The stamp is written last, so an interrupted install is rebuilt from scratch.
$(LINT_STAMP):
	@command -v $(PYTHON) >/dev/null || { echo '$(PYTHON) is missing; see Prerequisites in README.md' >&2; exit 1; }
	@rm -rf $(LINT_VENV)
	@$(PYTHON) -m venv $(LINT_VENV) || { rm -rf $(LINT_VENV); \
		echo '$(PYTHON) cannot create a virtualenv; on Debian/Ubuntu run: sudo apt install python3-venv' >&2; exit 1; }
	$(LINT_VENV)/bin/python -m pip install --quiet --disable-pip-version-check ansible ansible-lint==$(ANSIBLE_LINT_VERSION)
	@touch $@

lint: $(LINT_STAMP) ## Lint the playbook and roles (installs a pinned ansible-lint on first run)
	. $(LINT_VENV)/bin/activate && ansible-lint

test: ## Test the AI tmux helpers on a throwaway tmux server (needs tmux and python3)
	$(PYTHON) roles/ai_workstation/tests/test_ai_tmux.py

# The AI browser viewer tests need only Node.js (node --test); the end-to-end
# check in the same folder needs KasmVNC, Chrome and Playwright and is run by hand.
test-ai-browser: ## Test the AI browser viewer scripts (needs node)
	mkdir -p "$$HOME/tmp"
	TMPDIR="$$HOME/tmp" node --test roles/ai_workstation/tests/ai-browser/*.test.js

# Uses a fake cloudflared and a fake systemctl; no real tunnel is touched.
test-ai-tunnel: ## Test the ai-tunnel helper (needs bash and python3)
	$(PYTHON) roles/ai_workstation/tests/test_ai_tunnel.py

provision: ## Provision this machine
	$(PLAYBOOK) $(BECOME_FLAG) $(ARGS)

provision-dev: ## Provision including dev tools (golang, rust, nvim, git)
	$(PLAYBOOK) $(BECOME_FLAG) -e dev_machine=true $(ARGS)
