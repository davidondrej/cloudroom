import { useEffect } from "react";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

export function RootComposePanelCommandHandlers(props: { isFocused: boolean; onClose: () => boolean; onToggle: () => void }) {
  useAppCommandHandler("panel.toggle", () => (props.isFocused ? (props.onToggle(), true) : false));
  useAppCommandHandler("panel.close", () => (props.isFocused ? props.onClose() : false));
  useEffect(() => (props.isFocused ? getRoomDesktopInfo()?.onCloseWindowRequest?.(props.onClose) : undefined), [props.isFocused, props.onClose]);
  return null;
}
