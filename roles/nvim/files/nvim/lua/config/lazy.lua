local lazypath = vim.fn.stdpath("data") .. "/lazy/lazy.nvim"
if not (vim.uv or vim.loop).fs_stat(lazypath) then
  local lazyrepo = "https://github.com/folke/lazy.nvim.git"
  local out = vim.fn.system({ "git", "clone", "--filter=blob:none", "--branch=stable", lazyrepo, lazypath })
  if vim.v.shell_error ~= 0 then
    vim.api.nvim_echo({
      { "Failed to clone lazy.nvim:\n", "ErrorMsg" },
      { out, "WarningMsg" },
      { "\nPress any key to exit..." },
    }, true, {})
    vim.fn.getchar()
    os.exit(1)
  end
end
vim.opt.rtp:prepend(lazypath)

-- One-time migration. Before LazyVim this config was a single init.lua with its
-- own plugin list, and its lazy-lock.json would pin shared plugins (treesitter
-- above all) at commits LazyVim cannot run on. A lockfile that does not mention
-- LazyVim is that old one: drop it so the first sync installs current versions.
local lockfile = vim.fn.stdpath("config") .. "/lazy-lock.json"
local lock = io.open(lockfile, "r")
if lock then
  local pinned = lock:read("*a")
  lock:close()
  if not pinned:find('"LazyVim"', 1, true) then
    os.remove(lockfile)
  end
end

require("lazy").setup({
  spec = {
    { "LazyVim/LazyVim", import = "lazyvim.plugins" },

    -- LazyVim extras. They are listed here rather than in lazyvim.json because
    -- LazyVim rewrites that file at runtime, and a file Ansible deploys must
    -- not be one the editor edits. Add a language with one more line; the
    -- full list is under :LazyExtras.
    { import = "lazyvim.plugins.extras.editor.neo-tree" },
    { import = "lazyvim.plugins.extras.formatting.prettier" },
    { import = "lazyvim.plugins.extras.lang.go" },
    { import = "lazyvim.plugins.extras.lang.php" },
    { import = "lazyvim.plugins.extras.lang.python" },
    { import = "lazyvim.plugins.extras.lang.rust" },

    -- Local overrides, in lua/plugins/.
    { import = "plugins" },
  },
  defaults = {
    lazy = false,
    version = false, -- LazyVim's recommendation: many plugins have stale releases
  },
  install = { colorscheme = { "catppuccin", "habamax" } },
  ui = { border = "rounded" },
  checker = { enabled = true, notify = false },
  performance = {
    rtp = {
      disabled_plugins = { "gzip", "tarPlugin", "tohtml", "tutor", "zipPlugin" },
    },
  },
})
