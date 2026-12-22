# Plan Query Engine — Rust

`query_sql(request, tables)` accepts two JSON strings and returns one JSON
string. Each call creates a fresh Apache DataFusion 56.0.0 session. Pass the
trusted inline tables separately from the request. Both Tiny shop and Bike
share are built in; `settings.rangeLayout` selects the validated range layout
for Bike share. No Cargo feature flags are required.

Run one read-only SQL statement at a time. `run` drains every partition and
returns a preview bounded by `previewRows` and 1 MiB of encoded rows. `explain`
returns logical and physical plans; `analyze` executes the query and returns
the plan with metrics. The 128 MiB pool limits tracked reservations, not total
memory or elapsed time. The binding is synchronous; call it in a worker.

## Native

From this directory, use the pinned Rust toolchain and lockfile:

```sh
cargo test --locked --all-targets
cargo run --locked --example inline
```

The example reads one line of table JSON from stdin, then one request per
line. It prints one response per request. Send EOF to finish.

## WebAssembly

Use rustup with `rust-toolchain.toml`, a wasm-capable clang, and LLVM's
`llvm-ar`. Run `sh build.sh --check` here to compile, archive and link a
small probe without building DataFusion. Override tool discovery with
`CC_wasm32_unknown_unknown` and `AR_wasm32_unknown_unknown` if needed.

For a full build, install the matching CLI on `PATH` or locally:

```sh
cargo install --locked --version 0.2.100 --bin wasm-bindgen --root target/wasm-tools wasm-bindgen-cli
```

Run `npm run build:wasm` from the repository root to remap local paths in the
binary. The build emits `plan_query_engine.js` and `plan_query_engine_bg.wasm`
in `public/datafusion/` by default. Set `DATAFUSION_WASM_OUT_DIR` to override
the destination; relative paths resolve from the caller's working directory.
