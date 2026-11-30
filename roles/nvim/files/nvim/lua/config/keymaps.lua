-- Loaded on VeryLazy. LazyVim's defaults:
-- https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/keymaps.lua
-- Only what differs from them belongs here.

-- Esc Esc leaves terminal mode. LazyVim's own terminals (Ctrl+/, <leader>ft)
-- already do this; the mapping here gives a plain `:terminal` the same key, so
-- there is one way out everywhere. Same mechanism as snacks.nvim: a second Esc
-- within 200 ms leaves, and a single Esc still reaches the program.
local esc_timer
vim.keymap.set("t", "<esc>", function()
  esc_timer = esc_timer or vim.uv.new_timer()
  if esc_timer:is_active() then
    esc_timer:stop()
    return "<C-\\><C-n>"
  end
  esc_timer:start(200, 0, function() end)
  return "<esc>"
end, { expr = true, desc = "Double escape to normal mode" })

vim.keymap.set("n", "<C-w>'", "<cmd>vnew<cr>", { desc = "New Window Right" })
