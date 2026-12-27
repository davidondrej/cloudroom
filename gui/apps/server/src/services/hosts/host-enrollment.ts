import { createHostId } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";

type EnrollSourceKind = "loopback" | "public-multi-machine";

interface IssueHostEnrollKeyInput {
  enrollSource: EnrollSourceKind;
  hostId?: string;
}

class HostEnrollmentIssuer {
  constructor(private readonly machineAuth: AppDeps["machineAuth"]) {}

  async issue(input: IssueHostEnrollKeyInput) {
    const resolvedHostId =
      input.hostId !== undefined ? input.hostId : createHostId();
    const issued = await this.machineAuth.issueHostEnrollKey({
      hostId: resolvedHostId,
      enrollSource: input.enrollSource,
    });
    return { hostId: resolvedHostId, enrollKey: issued };
  }
}

export function issueHostEnrollKey(
  deps: Pick<AppDeps, "db" | "machineAuth">,
  args: IssueHostEnrollKeyInput,
) {
  return new HostEnrollmentIssuer(deps.machineAuth).issue(args);
}
