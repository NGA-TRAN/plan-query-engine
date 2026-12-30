# Third-party notices for Plan Query Engine

`generateNotices().text` from `generate.mjs` contains third-party terms and
credits only. When distributing the engine, append this text to a copy of
the root `NOTICE` and include the root `LICENSE` alongside it. Keep the
first-party `NOTICE` in the source tree separate.

Use Node 24.21.0 and the pinned Rust toolchain. From the repository root,
fetch any missing Cargo sources once; generation and tests run offline.

```sh
(cd datafusion-wasm && cargo fetch --locked --target wasm32-unknown-unknown)
node --test tools/query-notices/generate.test.mjs
node tools/query-notices/generate.mjs
```

- `.local/query-notices/THIRD_PARTY_NOTICES.txt` is the **candidate** companion
  file. It identifies components, chosen license branches and the corresponding
  upstream terms. Identical texts are reproduced once with all applicable labels.
- `.local/query-notices/inventory.json` is a review checklist with each
  version, declared and selected terms, source file hashes, target/build
  classification and SHA-256 of the companion file. Do not ship this checklist,
  the generator, review documents or the underlying Cargo cache.

## Scope

The engine defines no Cargo features. The `wasm32-unknown-unknown` inventory
includes 178 normal dependency versions, 38 build and procedural macro
inputs and 37 supplemental texts. These are source inputs, not a claim
that all survive linking. Check the final JS helpers, WASM, runtime,
bundled C/data and any host dependencies before distribution. The inventory
does not cover user-provided data or queries.

Read the original license, copying, copyright and notice files from the
locked Cargo sources. Include nested licenses for time zones, regular
expression tables, spin and the BSD option for Zstandard. The petgraph
illustration under `assets/images` is not a runtime input. Keep Apache and
MIT for `arrow-array`, and both BSD licenses for `zstd-sys`. Legacy Cargo
slash alternatives are treated as OR. The FlatBuffers 25.12.19 crate lacks
a license file; its [upstream LICENSE](https://github.com/google/flatbuffers/blob/7e163021e59cca4f8e1e35a7c828b5c6b7915953/LICENSE)
matches the Apache-2.0 text supplied by `object_store`, ignoring whitespace.
Arrow 60's license also identifies the MIT-licensed `arrow-array/src/delta.rs`.
Keep that attribution with Arrow and retain the humantime credit in Object Store.
Supplemental source evidence is documented [separately](supplemental/README.md).

## Updating

`inputs.json` pins the SHA-256 of Cargo inputs and the JSON-encoded `packages`
and `supplemental` inventory arrays separately. A failed check requires review:
compare the changed source licenses, bundled works, dependency graph and Rust
runtime with the target binary. Check for new nested licenses and any missing
upstream notices, not just matching SPDX declarations. Update pins only after
reconciling differences. A previous successful output may still exist after a
failed command; never use it as evidence for a new build.

These checks detect changes, not legal compliance. Before release verify
the applicable terms and attribution, and test that browser users can
access both the license and the combined notices in the deployed app.
