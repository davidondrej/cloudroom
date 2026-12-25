export interface FetchProjectAttachmentArgs {
  readonly projectId: string;
  readonly threadId: string;
  readonly path: string;
  readonly maxBytes: number;
  readonly expectedSizeBytes?: number;
  readonly signal?: AbortSignal;
}

export interface FetchedProjectAttachment {
  readonly bytes: Uint8Array;
}

export type FetchProjectAttachment = (
  request: FetchProjectAttachmentArgs,
) => Promise<FetchedProjectAttachment>;
