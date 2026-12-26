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
4. For Codex, always pass `launchBinding`: a digest of the API address, launch arguments
   and environment, without the effort, the rotating `runtimeMcpServer` URL and any other
   value that is new on every launch. The adapter does not see the launch and cannot check
   that the digest is complete, so this is the Host's responsibility. `restoreSelection`
   without it is an invalid configuration. Do not move these facts into `trustedBinding`:
   that would make every existing checkpoint incompatible.
5. For Claude, name the Host-owned MCP server in `runtimeMcpServer` if its URL or
   headers change between launches. Without it the restore is refused.

6. `restoreSelection` replaces `configRevision`. If anything else that only the revision
   covers has changed, do not pass it. For Claude the adapter compares MCP servers and the
   environment that selects the API: base URLs, custom headers, provider switches, cloud
   region and project, and proxies. Other environment values are up to the Host.

Compatibility:

- Claude checkpoints also record a digest of the MCP servers and API route, and Codex
  checkpoints a digest of `launchBinding`. Older checkpoints still restore with an
  unchanged selection, but not through `restoreSelection` until the session has written
  a new one.
- An older archive refuses a Codex checkpoint that has the new field. Without
  `launchBinding` the checkpoint bytes do not change.
- Codex checkpoints written with `launchBinding` also record `instructionFree`, a digest of
  the configuration without `developerInstructions`. A checkpoint with it resumes under a
  changed instruction text (for example a new member role) when everything else, including
  the launch binding, is unchanged; the new text is sent with `thread/resume`. Older
  checkpoints keep requiring identical instructions until the session writes a new one.
  An older archive refuses a checkpoint that has the field.
- A rotated token of a user MCP server, or a new order of servers or headers, counts as a
  change and refuses `restoreSelection`. This is the safe side: the conversation is not
  resumed on a connection that cannot be compared.

### Reason for a provider refusal

`observeFailure` on the Claude and Codex model probes and the OpenCode V2 driver, and
`openCodeFailureReason` for OpenCode V1. See the README for the values. Probes now
return `false` early instead of a timeout when native retries cannot help. This applies
with and without the callback.
