return {
  { "LazyVim/LazyVim", opts = { colorscheme = "catppuccin" } },
  {
    "catppuccin/nvim",
    name = "catppuccin",
    opts = {
      flavour = "mocha",
      -- Window separators and float borders that stand out from the background.
      custom_highlights = function(colors)
        return {
          WinSeparator = { fg = colors.blue, bold = true },
          NeoTreeWinSeparator = { fg = colors.blue, bold = true },
          FloatBorder = { fg = colors.peach },
        }
      end,
    },
  },
}
