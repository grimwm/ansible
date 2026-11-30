-- Loaded on VeryLazy. LazyVim's defaults:
-- https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/autocmds.lua
-- Only what differs from them belongs here.

-- A sideways swipe on a trackpad should not scroll the file tree out of view.
vim.api.nvim_create_autocmd("FileType", {
  pattern = "neo-tree",
  callback = function()
    vim.opt_local.mousescroll = "ver:3,hor:0"
  end,
})
