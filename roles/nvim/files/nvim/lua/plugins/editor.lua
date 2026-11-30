return {
  -- As Omarchy does: no animated scrolling.
  { "folke/snacks.nvim", opts = { scroll = { enabled = false } } },

  {
    "nvim-neo-tree/neo-tree.nvim",
    opts = {
      window = {
        width = 30,
        mappings = {
          ["s"] = "open_split",
          ["v"] = "open_vsplit",
        },
      },
      filesystem = {
        -- Dotfiles and ignored files are shown, dimmed, rather than hidden.
        filtered_items = { visible = true },
      },
    },
  },
}
