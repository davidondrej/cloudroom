import { memo } from "react";
import { TimelineImageGallery } from "./prose/image-gallery.js";
import { TimelineRowsOrchestrator, type ThreadTimelineRowsProps } from "./render/timeline-rows-root.js";
export type { ThreadTimelineRowsProps };
export {
  findStreamingAssistantMessageId, PAST_ROW_DIM_CLASS_NAME, pastRowDimClassName, systemOperationLeadingIcon,
} from "./render/projection.js";
const ThreadTimelineRowsEntry = (props: ThreadTimelineRowsProps) =>
  <TimelineImageGallery key={props.threadId ?? props.timelineRows[0]?.threadId ?? ""}><TimelineRowsOrchestrator {...props} /></TimelineImageGallery>;
export const ThreadTimelineRows = memo(ThreadTimelineRowsEntry);
