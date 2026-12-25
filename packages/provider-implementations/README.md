# Provider implementations

Claude SDK, Codex app-server and selected OpenCode V1/V2 session implementations.
The sibling `@agent-teams/provider-session-contracts` package owns the shared
interactive SPI; this package references it through erased type imports.
Consumers own configuration, durable intent/checkpoints, process custody, tool
policy and provider qualification. No runtime engine package is required.

Import concrete APIs from `./claude`, `./codex`, `./opencode`, or `./session-io`.
The root exports types only; `./composition` exports factories. Public names and
exports are unchanged from the source checkpoint.

`pnpm --filter @agent-teams/provider-implementations check` builds, typechecks,
runs controlled protocol fixtures and verifies an isolated packed consumer.
The root `pnpm check` also builds and verifies the sibling contracts package.

The files in `provenance/` and feature-local documentation preserve prior
extraction history. Current standalone source provenance is recorded at
`../../provenance/source-extraction.json`; old ADR references describe upstream
history, not an engine dependency or a qualification claim for this checkout.

## Why a provider refused

The Claude and Codex model probes and the OpenCode V2 driver accept an optional
`observeFailure` callback. It receives one `ProviderFailureReason`:

- `auth` - the key or account was rejected; a plain 403 is not enough
- `rate-limited` - a rate limit, exhausted quota or billing problem
- `network` - no HTTP response was received
- `model-unavailable` - the provider or catalog does not have this model
- `provider-error` - anything else, including unknown native codes

Reasons come from native error codes and HTTP statuses only. Provider text, URLs and
identifiers are never passed on. The callback cannot change the result or cleanup.

A probe does not wait for its deadline when native retries cannot help. It returns
`false` on the second refused key, and once network or rate-limit retries would go
on for more than 10 seconds after the first one. Server errors keep the full deadline,
and so do limited Codex retries, which may still fall back from WebSocket to HTTPS.
OpenCode V1 callers can pass the native assistant error to `openCodeFailureReason`.
