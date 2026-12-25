import type { AttachmentPort } from './attachments.ts';

/**
 * Host-proven selection an earlier checkpoint was written with. Only these fields may differ on
 * restore; every other option the adapter compares must still match exactly. It replaces
 * configRevision: Codex launch facts go into launchBinding, and if anything else that only the
 * revision covers has changed, the Host must not pass it. See the Host contract in CHANGELOG.md.
 */
export type RestoreSelection<Effort extends string = string> = Readonly<{
  configRevision: string;
  model: string;
  /** Omit when the earlier configuration selected no effort. */
  effort?: Effort;
  /** Attachment policy of the earlier model. Required exactly when the session has an attachment port. */
  attachments?: Readonly<Pick<AttachmentPort, 'model' | 'revision' | 'mimeTypes'>>;
}>;

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Detached validated copy; undefined means the value cannot describe an earlier selection. */
export function captureRestoreSelection<Effort extends string>(value: RestoreSelection<Effort>, attachments: AttachmentPort | undefined): RestoreSelection<Effort> | undefined {
  const supplied: unknown = value;
  if (supplied === null || typeof supplied !== 'object') { return undefined; }
  const { configRevision, model, effort, attachments: policy } = value;
  if (!text(configRevision) || !text(model) || (effort !== undefined && !text(effort)) || (policy === undefined) !== (attachments === undefined)) { return undefined; }
  if (policy === undefined) { return Object.freeze({ configRevision, model, ...(effort === undefined ? {} : { effort }) }); }
  if (policy.model !== model || !text(policy.revision) || !Array.isArray(policy.mimeTypes) || !policy.mimeTypes.every(text)) { return undefined; }
  return Object.freeze({ configRevision, model, ...(effort === undefined ? {} : { effort }),
    attachments: Object.freeze({ model, revision: policy.revision, mimeTypes: Object.freeze([...policy.mimeTypes]) }) });
}

/** The current attachment port with the earlier policy; for the compatibility digest only. */
export function restoredAttachments(port: AttachmentPort | undefined, selection: RestoreSelection): { attachments?: AttachmentPort } {
  return port && selection.attachments ? { attachments: { ...port, ...selection.attachments } } : {};
}
