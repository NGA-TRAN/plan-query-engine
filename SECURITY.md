# Security

Report suspected security problems privately to the repository owner
(`@NGA-TRAN`) or use GitHub private vulnerability reporting when available.
Do not post sensitive details in issues, pull requests or build logs. Provide
the affected revision, browser and a minimal reproduction using synthetic data.
Only the current development branch is maintained during preview.

## Runtime boundaries

- Use a trusted, same-origin deployment over HTTPS or loopback for local
  development. Never accept a worker, JS or WASM URL from a query string,
  uploaded plan or SQL input. Do not load unreviewed executable artifacts.
- The worker accepts one read-only statement against built-in data per request.
  It is not a secure execution environment for hostile queries. Never run SQL
  from a link or file automatically. Treat plans, results and diagnostics as
  untrusted text and avoid persisting or sharing them without consent.
- The default deadlines are 180 seconds for worker initialization and
  30 seconds per query. Only trusted hosts should configure these limits.
  Either timeout or cancellation terminates the worker.
  The 128 MiB pool limits tracked DataFusion reservations, not
  total browser memory. Preview limits (10,000 rows, 1 MiB of encoded rows)
  do not limit work or guarantee that a browser cannot run out of memory.
- Do not use this preview to process confidential data. Browser developer
  tools and extensions may see inputs, assets and outputs.

## Development

Review lockfile and workflow changes. Keep CI read-only, pin actions by full
commit ID and never run untrusted contributions with publishing credentials.
Local hooks supplement, but cannot enforce, server-side controls. If a secret
is committed, revoke it immediately and notify the owner privately.
