-- Loaded before lazy.nvim starts. LazyVim's defaults:
-- https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/options.lua
-- Only what differs from them belongs here.

vim.opt.relativenumber = false

-- PHP: intelephense instead of LazyVim's default, phpactor.
vim.g.lazyvim_php_lsp = "intelephense"

-- Tools that Mason builds with `go install` (gopls, gofumpt) need the Go
-- toolchain and GOPATH/bin on PATH even when nvim was not started from a
-- login shell. Both locations are the golang role's: ~/.local/go is its Linux
-- install, ~/.local/share/go its GOPATH.
vim.env.PATH = table.concat({
  vim.fn.expand("~/.local/go/bin"),
  vim.fn.expand("~/.local/share/go/bin"),
  vim.env.PATH,
}, vim.fn.has("win32") == 1 and ";" or ":")
