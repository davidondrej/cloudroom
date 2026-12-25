import {
  PI_EXTENSION_UI_KIND,
  piExtensionUiPayloadDataSchema,
  piExtensionUiRequestSchema,
  piExtensionUiResolutionSchema,
  resolveExtensionUiResponseFields,
  type InteractionUiRequest,
  type PiExtensionUiRequest,
  type PiExtensionUiResponseFields,
  type RuntimeInteractionUiResponse,
} from "../extension-ui-contract.js";

const PASSIVE_UI_NOTIFICATIONS = new Set<string>([
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
]);

type DialogResponder = (
  requestId: string | number,
  fields: PiExtensionUiResponseFields,
) => void;

interface ActiveDialog {
  readonly scope: object;
  readonly dialog: PiExtensionUiRequest;
  readonly reply: DialogResponder;
}

export interface ExtensionUiCoordinatorOptions {
  sendInteractionRequest: (request: InteractionUiRequest) => void;
}

export interface HandleExtensionUiRequestArgs {
  scope: object;
  request: Record<string, unknown>;
  threadId: string;
  providerThreadId: string;
  respond: DialogResponder;
}

export interface ExtensionUiCoordinator {
  handle(args: HandleExtensionUiRequestArgs): void;
  handleRuntimeResponse(response: RuntimeInteractionUiResponse): boolean;
  cancelPendingForScope(scope: object): void;
}

function extractRawDialogId(
  raw: Record<string, unknown>,
): string | number | null {
  const candidate = raw["id"];
  return typeof candidate === "string" || typeof candidate === "number"
    ? candidate
    : null;
}

class ExtensionUiBroker implements ExtensionUiCoordinator {
  private readonly inflight = new Map<string, ActiveDialog>();
  private sequence = 0;

  constructor(
    private readonly dispatch: (request: InteractionUiRequest) => void,
  ) {}

  handle(args: HandleExtensionUiRequestArgs): void {
    const methodName = args.request["method"];
    if (
      typeof methodName === "string" &&
      PASSIVE_UI_NOTIFICATIONS.has(methodName)
    ) {
      return;
    }

    const validated = piExtensionUiRequestSchema.safeParse(args.request);
    if (!validated.success) {
      const fallbackId = extractRawDialogId(args.request);
      if (fallbackId !== null) {
        args.respond(fallbackId, { cancelled: true });
      }
      return;
    }

    const dialog = validated.data;
    const payloadData = piExtensionUiPayloadDataSchema.safeParse({
      requestId: String(dialog.id),
      method: dialog.method,
      ...(dialog.options !== undefined ? { options: dialog.options } : {}),
      ...(dialog.message !== undefined ? { message: dialog.message } : {}),
      ...(dialog.placeholder !== undefined
        ? { placeholder: dialog.placeholder }
        : {}),
      ...(dialog.prefill !== undefined ? { prefill: dialog.prefill } : {}),
    });
    if (!payloadData.success) {
      args.respond(dialog.id, { cancelled: true });
      return;
    }

    const interactionId = `pi-ui-${++this.sequence}`;
    const envelope: InteractionUiRequest = {
      jsonrpc: "2.0",
      id: interactionId,
      method: "interaction/request",
      params: {
        providerThreadId: args.providerThreadId,
        threadId: args.threadId,
        turnId: null,
        payload: {
          kind: PI_EXTENSION_UI_KIND,
          title: dialog.title,
          data: payloadData.data,
        },
      },
    };

    this.inflight.set(interactionId, {
      scope: args.scope,
      dialog,
      reply: args.respond,
    });

    try {
      this.dispatch(envelope);
    } catch {
      this.inflight.delete(interactionId);
      args.respond(dialog.id, { cancelled: true });
    }
  }

  handleRuntimeResponse(response: RuntimeInteractionUiResponse): boolean {
    const key = String(response.id);
    const active = this.inflight.get(key);
    if (!active) {
      return false;
    }
    this.inflight.delete(key);

    const parsed = piExtensionUiResolutionSchema.safeParse(response.result);
    const fields: PiExtensionUiResponseFields = parsed.success
      ? resolveExtensionUiResponseFields(active.dialog, parsed.data)
      : { cancelled: true };
    active.reply(active.dialog.id, fields);
    return true;
  }

  cancelPendingForScope(scope: object): void {
    const toCancel: Array<[string, ActiveDialog]> = [];
    for (const entry of this.inflight.entries()) {
      if (entry[1].scope === scope) {
        toCancel.push(entry);
      }
    }
    for (const [key, active] of toCancel) {
      this.inflight.delete(key);
      active.reply(active.dialog.id, { cancelled: true });
    }
  }
}

export function createExtensionUiCoordinator(
  options: ExtensionUiCoordinatorOptions,
): ExtensionUiCoordinator {
  return new ExtensionUiBroker(options.sendInteractionRequest);
}
