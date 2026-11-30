export interface FetchProjectAttachmentArgs {
  expectedSizeBytes?: number;
  maxBytes: number;
  path: string;
  projectId: string;
  threadId: string;
  /** Aborted when the session that sent the command closes: stop retrying. */
  signal?: AbortSignal;
}

export interface FetchedProjectAttachment {
  bytes: Uint8Array;
}

export type FetchProjectAttachment = (
  args: FetchProjectAttachmentArgs,
) => Promise<FetchedProjectAttachment>;
