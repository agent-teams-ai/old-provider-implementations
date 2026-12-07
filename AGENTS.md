# Working instructions

**Live-update-first:** before applicable module design, implementation or review,
read the [organization Engineering Quality Standard](https://github.com/agent-teams-ai/.github/blob/main/docs/engineering-quality-standard.md), including the
[live-update-first rule and maintained executable examples](https://github.com/agent-teams-ai/.github/blob/main/docs/engineering-quality-standard.md#live-update-first-start-here).
Check current source, contracts and qualification before using an example.
Preserve this repository's existing ownership and accepted scope.

Use pnpm11.18.0 and the exact Node versions in CI. Keep the two public package
names and exports compatible. Provider-specific protocol details belong in the
implementation adapters; consumer lifecycle/custody and product authority remain
caller-owned. Do not introduce engine or orchestrator dependencies.

Use only disposable fixtures. Normal checks must not read user credentials or
start real providers. Preserve uncertainty, cancellation, ownership and no-replay
guards. Run `pnpm check` before delivery. Do not publish packages or releases.
