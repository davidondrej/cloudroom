import type {
  EditMessageRequest,
  EnvironmentActionRequest,
  SendMessageRequest,
} from "@cloudroom/server-contract";

export type RequestEnvironmentActionMutationRequest =
  EnvironmentActionRequest & {
    id: string;
  };

export interface EditMessageMutationRequest extends EditMessageRequest {
  id: string;
}

export interface SendThreadMessageMutationRequest extends SendMessageRequest {
  id: string;
  recoverCloudDelivery?: boolean;
}
