import { highlightMarkdownCodeUncached } from "./markdown-code-highlight.js";

interface HighlightWorkerRequest {
  id: number;
  code: string;
  language: string | null;
}

const workerScope = globalThis as unknown as {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<HighlightWorkerRequest>) => void,
  ): void;
  postMessage(message: { id: number; html: string }): void;
};

workerScope.addEventListener("message", (event) => {
  const { id, code, language } = event.data;
  workerScope.postMessage({
    id,
    html: highlightMarkdownCodeUncached({ code, language }),
  });
});
