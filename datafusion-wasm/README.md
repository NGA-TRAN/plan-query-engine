# Plan Query Engine — Rust

`query_sql(request, tables)` accepts two JSON strings and returns one JSON
string. Each call creates a fresh Apache DataFusion 56.0.0 session. Pass the
trusted inline tables separately from the request. Tiny shop, Bike share and
Medium shop are built in; `settings.rangeLayout` selects the validated range
layout for Bike share. No Cargo feature flags are required.

`optimizer_settings()` returns the supported optimizer catalog as a JSON
array string. Both query bindings apply the [same request overrides](../README.md#optimizer-settings)
through DataFusion's `ConfigOptions::set` before planning. The browser module
embeds a [generated snapshot](../CONTRIBUTING.md#datafusion-upgrades) so the
host can discover settings without initializing the WASM runtime.

The built-in IDs, versions and exact table sets come from
[`builtins.json`](../src/datasets/builtins.json), embedded at compile time.
Pair each entry with a manifest and lazy table loader in
[`catalog.ts`](../src/datasets/catalog.ts), then rebuild WASM. A new layout
guarantee also needs a provider that checks it before advertising it.

`query_arrow(request, descriptor, bytes)` uses the same SQL and preview
rules with a separate trusted input. The JSON descriptor names the dataset
and lists tables, e.g. `{"dataset":{"id":"ledger","version":"1"},"tables":[{"name":"sales","lengths":[800,900]}]}`.
Concatenate complete Arrow IPC files in table and partition order; each
length is a file size in bytes. All partitions of one table must agree on
schema. The binding registers plain memory tables, with no range or sort
claims. See the [browser API](../README.md#register-trusted-arrow-ipc-files)
for limits. `cargo run --locked --example arrow` generates synthetic inputs
and a native reference result for the browser test.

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
