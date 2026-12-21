import { readFileSync } from "node:fs";
import {
  mimeTypeFromExtension,
  type PromptInput,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";

export interface ExtractedPiPromptInput {
  text: string;
  images: ImageContent[];
}

interface SkillSpan {
  readonly segmentIndex: number;
  readonly start: number;
  readonly end: number;
  readonly skillName: string;
}

type TextPromptInput = Extract<PromptInput, { type: "text" }>;

function collectValidSkillSpans(
  item: TextPromptInput,
  segmentIndex: number,
  out: SkillSpan[],
): void {
  for (const mention of item.mentions) {
    const { resource, start, end } = mention;
    if (
      resource.kind !== "command" ||
      resource.source !== "skill" ||
      resource.trigger !== "/"
    ) {
      continue;
    }
    if (start >= end || end > item.text.length) {
      continue;
    }
    if (item.text.slice(start, end) !== `${resource.trigger}${resource.name}`) {
      continue;
    }
    out.push({ segmentIndex, start, end, skillName: resource.name });
  }
}

function loadLocalImage(filePath: string): ImageContent | null {
  try {
    return {
      type: "image",
      data: readFileSync(filePath).toString("base64"),
      mimeType: mimeTypeFromExtension(filePath),
    };
  } catch {
    return null;
  }
}

function formatSingleSkillInvocation(
  segments: string[],
  span: SkillSpan,
): string {
  const target = segments[span.segmentIndex];
  if (target === undefined) {
    return segments.join("\n");
  }
  const rewritten = [...segments];
  rewritten[span.segmentIndex] =
    target.slice(0, span.start) + target.slice(span.end);
  const trailing = rewritten.join("\n");
  if (!trailing) {
    return `/skill:${span.skillName}`;
  }
  const gap = trailing.startsWith(" ") ? "" : " ";
  return `/skill:${span.skillName}${gap}${trailing}`;
}

export function extractPiPromptInput(
  items: PromptInput[],
): ExtractedPiPromptInput | null {
  const segments: string[] = [];
  const images: ImageContent[] = [];
  const skillSpans: SkillSpan[] = [];

  for (const item of items) {
    switch (item.type) {
      case "text": {
        const index = segments.push(item.text) - 1;
        collectValidSkillSpans(item, index, skillSpans);
        break;
      }
      case "localImage": {
        const encoded = loadLocalImage(item.path);
        if (encoded) images.push(encoded);
        break;
      }
      case "localFile": {
        segments.push(`[Attached file: ${item.path}]`);
        break;
      }
    }
  }

  if (skillSpans.length === 1) {
    const onlySpan = skillSpans[0]!;
    return {
      text: formatSingleSkillInvocation(segments, onlySpan),
      images,
    };
  }

  const joinedText = segments.join("\n");
  if (joinedText.length === 0 && images.length === 0) {
    return null;
  }
  return { text: joinedText, images };
}
