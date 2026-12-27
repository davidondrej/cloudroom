import type { TimelineConversationTurnRequest } from "@cloudroom/server-contract";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { turnRequestLabel } from "@cloudroom/client-core";

interface TurnRequestLabelProps {
  turnRequest: TimelineConversationTurnRequest;
  icon?: IconName;
}

export function TurnRequestLabel({
  turnRequest,
  icon = "CornerDownRight",
}: TurnRequestLabelProps) {
  const label = turnRequestLabel(turnRequest);
  if (label === null) {
    return null;
  }
  const isPendingSteer =
    turnRequest.kind === "steer" && turnRequest.status === "pending";
  return (
    <span
      className={cn(
        "shrink-0 whitespace-nowrap text-xs leading-none text-muted-foreground",
      )}
    >
      <Icon name={icon} className="mr-1 inline-block size-3 align-middle" />
      <Shine active={isPendingSteer}>{label}</Shine>
    </span>
  );
}
