# Release candidate and checklist

Source visibility, npm distribution and adoption by a host are separate
decisions. This repository has no publishing workflow. Keep the root npm
manifest private and Cargo publishing disabled.

## 0.1.0-alpha.5 — simulation handoff

Keep API v1 and DataFusion 56.0.0. Tiny shop, Bike share and Medium shop
are v1 datasets in catalog order. The optional `learning.order` puts Medium
shop before Bike share in teaching views.

- [ ] Stage the candidate by SHA-256 in a local host. Check that existing
  requests without `simulationInputs` still show their original output.
- [ ] Request v2 for Run, Explain and Analyze. Check the original result,
  logical/physical plans and metrics separately from unannotated playback.
  Resolve only on demand using the original completion object.
- [ ] Check Tiny shop projections, Medium shop `customer-orders` (48 customers,
  four with no orders), and both Bike share layouts. Preserve explicit
  unavailable states for unsupported sources and unsupported simulator plans.
- [ ] Review the candidate and host results before merge. Publication and
  host adoption require separate approvals; do not publish simulation builds.

## Bike share fixture handoff

The dataset reference is still `bike-share` v1, but the 81,920-ride
fixture changes preset answers, range cuts and scan batch counts. Refresh
prepared plans and examples before host adoption. Ship the worker, catalog
and WASM together: the native range validator checks the new cuts. Pin the
previous engine package for examples that require the 16,384-ride fixture.

## 0.1.0-alpha.4 — Plan Visualizer handoff

The [timeout options](README.md#startup-and-query-timeouts) are additive to
API v1. Use all four assets from the same build: the worker now signals
readiness before executing its first query.

- [ ] With an empty cache, reproduce the reported 96-second WASM load.
  Confirm the first query finishes without retrying and the next uses the
  same worker. Check that the host has no shorter end-to-end timeout.
- [ ] Test cancellation during startup and retry. Check that a stalled
  download reports an initialization timeout, distinct from a query timeout.
- [ ] Recheck Run, Explain and Explain Analyze with the existing presets
  and optimizer overrides before separately approving a host pin.

## Local only

Use the [build prerequisites](README.md#build-locally) and a clean, reviewed
commit. The following rebuilds WASM and creates two archives without
publishing. `npm run ci:local` also runs these packaging checks.

```sh
volta run --node 24.21.0 npm run build:release
```

Only `dist/candidate/plan-query-engine-<version>.tgz` is a release
candidate. Never publish the root, `dist/package/` or the preview archive
directly under `dist/`. The candidate is built separately, not by editing
the preview. Only two metadata files should differ:

- `package.json`: `private: false`, same version as the root and lockfile.
- `manifest.json`: add that `version` and `distribution: "public"`. Retain
  API v1 and DataFusion 56.0.0. The alpha.5 catalog lists Tiny shop,
  Bike share and Medium shop in that order, all v1. Alpha.4 contains
  only the first two.

The packer runs offline with lifecycle scripts disabled. The verification
test rebuilds the JS, declarations and notices using the same WASM and
bindings. It checks every member byte of both archives against that build,
including the repository `README.md`, raw `LICENSE` and combined `NOTICE`.
Both archives must be flat POSIX ustar under `package/`, with eleven
nonempty regular files, at most 64 MiB
compressed and 96 MiB expanded. A stale archive, metadata drift or extra
member fails the test. Review the test fixture when changing versions.

Use only output from a successful command. Record the printed SHA-256
values for the candidate, LICENSE and NOTICE. Repeat the comparison with
`node --test tools/rehearse-release.test.mjs` after a download. It expects
the downloaded archive at the candidate path and the original local preview.
Packaging tests do not verify rights, registry access, provenance, browser
behavior or host integration.

## Optional TPC-H teaching dataset — on hold

2026-12-28: no written permission recorded. This does **not** block releases
of Tiny shop and Bike share. Keep the [local prototype](https://github.com/NGA-TRAN/plan_sim/blob/main/docs/DATASETS.md#local-ipc-evaluation-only)
and its generated files, previews and adapted queries out of the public package.

The goal is to teach how a query optimizer chooses a physical plan, not to
score systems or publish performance comparisons. Learners can follow rows
through filters, joins and aggregates, then hold SQL and rows constant while
changing data layout or one optimizer setting. For example, compare the
[Bike share plans](README.md#range-partitioned-examples): when do partition
boundaries avoid a shuffle? When can sorted or clustered input let an
aggregate emit completed groups without buffering the entire input? Check
that results agree and explain any remaining sorts or repartitions. A plan
alone does not establish when output actually arrived.

- [ ] Ask [TPC](mailto:info@tpc.org) for written permission to use the name
  for this educational workload. Confirm separately whether we may distribute
  scale 0.001 generated data, previews and adapted Q1, Q3 and Q6 via GitHub,
  npm and the hosted visualizer, including downstream reuse. Record the date
  sent and a private correspondence reference here.
- [ ] Record the decision, scope, attribution and restrictions. Check the
  “Derived from” wording and required non-comparability disclaimer against
  [TPC Policies §§8.1.4–5](https://www.tpc.org/TPC_Documents_Current_Versions/pdf/Policies_v6.20.0.pdf#page=58).
  The generator's license alone does not settle these questions.
- [ ] Only after clearance, register the approved dataset and presets,
  check typed results against native DataFusion and review any change to
  package exclusions. Generic Arrow IPC support is independent of this approval.

## Maintainer gates for a future release

- [ ] **Before opening the source:** review all history, branches and tags
  to be exposed, contributor rights, attribution, synthetic data and presets,
  private references, secrets and generated files. Run history scanning, set
  up branch and tag protection and secret scanning, and obtain explicit
  approval for public source and forks.
- [ ] **Before any registry write:** confirm name availability or ownership,
  maintainer access, recovery and 2FA. The unscoped name is public; choose
  an unused version and an explicit prerelease tag such as `alpha`, not the
  default `latest`. A [name/version cannot be reused](https://docs.npmjs.com/cli/v11/commands/npm-publish/)
  even after removal. Recheck current npm policy at release time.
- [ ] **Review the actual candidate:** separately review a release build path
  from a clean approved commit with pinned tools, full CI and browser tests.
  Inspect JS/WASM, declarations, datasets, queries, [third-party terms](tools/query-notices/README.md),
  runtime license links and the exact archive. Record commit, tool versions,
  archive SHA-256 and raw `LICENSE` and `NOTICE` SHA-256. Obtain rights-holder
  approval bound to those bytes for distribution, browser use, caching and
  reuse in forks. A passing test or digest grants no rights.
- [ ] **Decide how to bootstrap:** [npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/)
  requires an existing package, write access and account 2FA. Do not assume
  an OIDC workflow can create the name. For a new package, an authorized
  maintainer can use [staged publishing](https://docs.npmjs.com/staged-publishing/)
  interactively (npm ≥11.15.0, Node ≥22.14.0). **This immediately publishes
  a public `0.0.0-stage` placeholder.** Obtain approval for that first.
  Download and compare the staged archive before human approval with 2FA.
  Do not assume an interactive first release has OIDC provenance; stop if
  the required provenance policy cannot be met.
- [ ] **For subsequent releases:** review a separate protected, approval-gated
  [trusted publisher](https://docs.npmjs.com/trusted-publishers/) on a
  GitHub-hosted runner. Match the exact owner, repository, workflow filename,
  environment and package `repository.url`. Grant only the release job
  `id-token: write` and read-only contents; prefer stage-only access and
  disallow publishing tokens. No long-lived credentials in CI. Configure
  trust only when ready: npm requires the first successful publish within
  two days. Automatic GitHub OIDC provenance requires both a public repository
  and a public package. Verify the resulting attestation.
- [ ] **Before host adoption:** download the immutable registry tarball,
  compare it and both documents to the reviewed digests, and verify the
  version, tag, registry integrity and README on the version-specific npm
  page. Link that page from a GitHub prerelease tagged at the exact source
  commit. Block adoption on any discrepancy.
  Require a separate host approval and exact URL/version/digest pin; test
  lazy loading, browser execution, notices, upgrades, old tabs and rollback.
  If a release is bad, disable or revert the host pin and issue corrected
  bytes under a new version.
