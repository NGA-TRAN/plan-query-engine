# Release rehearsal and checklist

**Private preview. No release authorized.** Source visibility, npm distribution
and adoption by a host are separate decisions. This repository has no publishing
workflow. Keep the source package private and Cargo publishing disabled.

## Local only

Start with a [successful private build](README.md#build-locally) and its
installed dependencies, cached Cargo sources and generated WASM. From the root:

```sh
volta run --node 24.21.0 node --test tools/rehearse-release.test.mjs
```

The test rebuilds the JS, declarations and notices using the existing WASM
and bindings. It compares all ten files against the actual private `.tgz`,
not `dist/package/`. It then changes **only the scratch build**:

- `package.json`: `private: false`, same version as the root and lockfile.
- `manifest.json`: add that `version` and `distribution: "public"`. Retain
  API v1, DataFusion 55.2.0 and Tiny shop then Bike share, both v1.

It packs offline with lifecycle scripts disabled and checks every member byte,
including raw `LICENSE` and combined `NOTICE`. Both archives must be flat
POSIX ustar under `package/`, with ten nonempty regular files, at most 64 MiB
compressed and 96 MiB expanded. A stale archive, metadata drift or extra
member fails the test. Review the test fixture when changing versions.

The draft and npm cache live in a unique ignored `.local/rehearsal-*`
directory removed on success or failure. After a hard interruption, discard
any leftover rehearsal directory. Never ship a scratch file or relabel a
private preview. This test neither rebuilds Rust nor verifies rights, registry
access, provenance, browser behavior or host integration.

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
  version, tag and registry integrity. Block adoption on any discrepancy.
  Require a separate host approval and exact URL/version/digest pin; test
  lazy loading, browser execution, notices, upgrades, old tabs and rollback.
  If a release is bad, disable or revert the host pin and issue corrected
  bytes under a new version.
