import { useEffect, useRef } from "react";
import type { ExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk";
import { appToast } from "@/components/ui/app-toast";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { useResolvedLiveFileTarget } from "@/hooks/useResolvedLiveFileTarget";
import { getExperimentalFileLocationStart } from "@/lib/live-file-navigation";

export function AppFileExternalNavigationDispatcher({
  intent,
  onSettled,
}: {
  intent: ExperimentalFileOpenOptions;
  onSettled: () => void;
}) {
  const handledRef = useRef(false);
  const targetResult = useResolvedLiveFileTarget(intent.target, {
    enabled: true,
  });
  const isAvailable = targetResult.status === "available";

  const { isLoading, openPathInPreferredFileTarget } = useLocalOpenTargets(
    isAvailable
      ? { enabled: true, openContext: targetResult.openContext }
      : { enabled: false },
  );

  useEffect(() => {
    if (handledRef.current) return;
    if (targetResult.status === "loading" || isLoading) return;

    handledRef.current = true;
    onSettled();

    if (targetResult.status === "unavailable") {
      appToast.error("Failed to open file externally", {
        description: "The file target is not available on its declared host.",
      });
      return;
    }

    const position = getExperimentalFileLocationStart(intent.location);
    void openPathInPreferredFileTarget({
      path: targetResult.absolutePath,
      lineNumber: position.lineNumber,
      columnNumber: position.columnNumber,
    });
  }, [
    intent.location,
    isLoading,
    onSettled,
    openPathInPreferredFileTarget,
    targetResult,
  ]);

  return null;
}
