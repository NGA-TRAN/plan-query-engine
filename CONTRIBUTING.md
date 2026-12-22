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

## Before a first release

Source visibility and package publication are separate maintainer decisions.
Review the entire Git history, contributor rights, sample data and queries,
third-party terms, generated JS/WASM, and package file list. Re-run CI from
a clean checkout. Confirm that host builds preserve the runtime assets and
license links, load on demand and support upgrade and rollback. Turn on
server-side branch protection and secret scanning when supported.

Both npm manifests are private and Cargo publishing is disabled. There is
no release workflow. A future public release needs an explicit review of
the package name, version, npm trusted publishing, provenance and release
permissions. Do not put publishing tokens in the repository.
