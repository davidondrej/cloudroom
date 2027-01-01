import { useTimelineControllerImpl, type TimelineControllerInput, type UseThreadTimelineControllerResult } from "./scroll/timeline-pagination.js";
export { TIMELINE_CONTROLLER_PROPS_WITHOUT_ROWS, type UseThreadTimelineControllerResult } from "./scroll/timeline-pagination.js";
export const useThreadTimelineController = (args: TimelineControllerInput): UseThreadTimelineControllerResult =>
  useTimelineControllerImpl(args);
