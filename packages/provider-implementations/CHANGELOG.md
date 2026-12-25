# Changelog

The package is private and stays on 0.0.0. Consumers pin an archive by its digest.

## Unreleased

### Resume after a model or effort change

`restoreSelection` on the Claude and Codex driver configuration lets a saved
conversation continue on another model or effort. Before this, any such change made
the checkpoint incompatible.

What a Host has to do:

1. Store the model, effort, `configRevision` and attachment policy of a session in the
   same atomic write as its checkpoint. They describe that checkpoint, not the latest
   settings.
2. On restore, pass the stored values as `restoreSelection`. This is also fine when
   nothing changed.
3. Replace both together once the new session gives its first checkpoint. If the Host
   stops before that write, the old pair is still valid and the restore can be repeated.
4. Put every launch fact that is tracked only in `configRevision` into `trustedBinding`
   as well. `restoreSelection` replaces the revision, so the adapter can no longer notice
   such a change. For Codex this includes the API address, launch arguments and environment.
5. For Claude, name the Host-owned MCP server in `runtimeMcpServer` if its URL or
   headers change between launches. Without it the restore is refused.

Claude checkpoints now also record a digest of the MCP servers and API address. Older
checkpoints still restore with an unchanged selection, but not through
`restoreSelection` until the session has written a new one.

### Reason for a provider refusal

`observeFailure` on the Claude and Codex model probes and the OpenCode V2 driver, and
`openCodeFailureReason` for OpenCode V1. See the README for the values. Probes now
return `false` early instead of a timeout when native retries cannot help. This applies
with and without the callback.
