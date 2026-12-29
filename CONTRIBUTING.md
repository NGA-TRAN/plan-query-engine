# Contributing

Use a topic branch and a pull request. Keep changes to the engine, its
synthetic fixtures, and tests independent of the host UI. Never contribute
real query logs, credentials, local paths or private plans. Only contribute
work you have the right to license under Apache-2.0.

## Checks

Follow the [build setup](README.md#build-locally). Install Gitleaks 8.30.1
from its [official release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1),
verify the archive digest, and put `gitleaks` on `PATH` or in `.local/`.
After reviewing `.githooks/`, enable the local commit scan and main-branch
push guard in this checkout:

```sh
git config --local core.hooksPath .githooks
PLAYWRIGHT_CHANNEL=chrome npm run ci:local
```

This uses installed Chrome. Alternatively run `npx playwright install chromium`
and omit `PLAYWRIGHT_CHANNEL`. The browser tests start a temporary server on
loopback and close it on completion. CI needs registry access for dependency
installation and advisory checks. It does not publish or deploy anything.

For focused work use `npm run type-check`, `npm run lint`, `npm test`
(after `npm run build:wasm`), and `npm run test:browser` (after `npm run build`).
Rebuild after changing Rust or the bindings. `npm run pack:query` only rebuilds
the JS and declarations and packages **existing** WASM; use the full build
before review.

For semantics changes, first add a failing test. Compare results to pinned
native DataFusion, preserving duplicates for unordered results. Keep the
DataFusion and Arrow dependency families aligned. Review changes to Cargo
inputs against [the notices](tools/query-notices/README.md) before changing
inventory hashes. Test both ordinary and range layouts when altering datasets.

## DataFusion upgrades

Use a separate PR for each stable release. Check `cargo info datafusion`
outside the locked crate, then pin `datafusion` and `datafusion-datasource`
to the same exact version and update `Cargo.lock`. Keep the Rust and WASM
targets on one lockfile. Review new optimizer options, types, constraints and
interactions in `datafusion-wasm/src/optimizer.rs`. After `npm run build:wasm`,
run `node tools/update-optimizer-catalog.mjs` and review the generated
`src/core/optimizerSettings.json` diff. The native test and package checks
compare this snapshot with their bindings. Check actual plans and
`SHOW datafusion.optimizer.*` values before changing expectations. Check
the package version, manifest, upstream notices and host compatibility
separately; never use a floating version or publish from the upgrade PR.

Run `npm run ci:local`, which includes offline packaging checks. Confirm all presets
match native results and the range samples still avoid repartitioning.
Verify the host's displayed defaults and exported diagrams with the new
private package before proposing a release.

## Before a first release

Follow the [release checklist](RELEASE.md). The source root and default npm
build remain private to npm. Only the separately built release candidate is
publishable. Cargo publishing is disabled. No workflow publishes to npm.
