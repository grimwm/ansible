return {
  -- Rust: check with clippy rather than plain `cargo check`.
  {
    "mrcjkb/rustaceanvim",
    opts = {
      server = {
        default_settings = {
          ["rust-analyzer"] = { check = { command = "clippy" } },
        },
      },
    },
  },
}
