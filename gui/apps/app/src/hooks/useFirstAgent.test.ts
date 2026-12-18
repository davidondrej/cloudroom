import { describe, expect, it } from "vitest";
import { PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID } from "@cloudroom/client-core";
import { firstAgentThreadRequest, type FirstAgentLaunch } from "./useFirstAgent";

const launch: FirstAgentLaunch = {
  id: "launch-1",
  projectId: "project-1",
  providerId: "claude-code",
  model: undefined,
  reasoningLevel: undefined,
  inCloud: false,
  localHostId: "host-1",
};

describe("firstAgentThreadRequest", () => {
  it("sends empty checkout inputs for a local project folder, since the server rejects null", () => {
    expect(firstAgentThreadRequest(launch).environment).toEqual({
      type: "provider",
      environmentProviderId: PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
      machine: { type: "existing", hostId: "host-1" },
      inputs: {},
    });
  });
});
