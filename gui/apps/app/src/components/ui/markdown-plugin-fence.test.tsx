// @vitest-environment jsdom

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { ExperimentalCodeFenceRendererProps } from "@cloudroom/plugin-sdk";
import { resetAllCrashedPluginSlotsForTest } from "@/components/plugin/PluginSlotMount";
import { ConversationMessageContent } from "@/components/thread/timeline/ConversationMessageContent";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugins/slots";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";

const FIRST = '{"title": "One"}';
const SECOND = "const two = `2`;\nconst three = 3;";
const REPLY = [
  "Here is **one**:",
  `\`\`\`ui\n${FIRST}\n\`\`\``,
  "Our own block:\n\n```ts\nconst ours = true;\n```",
  `- In a list:\n\n  ~~~ui title="Two"\n  ${SECOND.replace("\n", "\n  ")}\n  ~~~`,
  "And some more text, with `code`.",
].join("\n\n");

const reply = (text: string, streaming: boolean) => (
  <MemoryRouter>
    <RouteNavigationProvider>
      <ConversationMessageContent
        role="assistant"
        attachments={null}
        id="msg"
        threadId="thr"
        turnId={null}
        showActions={false}
        mobileActionDisplay="overflow"
        streaming={streaming}
        text={text}
      />
    </RouteNavigationProvider>
  </MemoryRouter>
);

function claim(
  pluginId: string,
  language: string,
  component: (props: ExperimentalCodeFenceRendererProps) => React.ReactNode,
) {
  setPluginSlotRegistrations(
    pluginId,
    makePluginRegistrationSet({
      codeFenceRenderers: [{ id: "block", languages: [language], component }],
    }),
  );
}

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  resetAllCrashedPluginSlotsForTest();
  vi.restoreAllMocks();
});

it("keeps one instance of a plugin's code block while the reply streams in", () => {
  let mounts = 0;
  const seen: ExperimentalCodeFenceRendererProps[][] = [[], []];
  claim("demo", "ui", function Block(props) {
    const [mount] = useState(() => (mounts += 1));
    seen[props.index]?.push(props);
    return <p>{`block ${props.index}, mount ${mount}, ${props.status}`}</p>;
  });

  const view = render(reply("", true));
  for (let end = 1; end <= REPLY.length; end += 1) {
    view.rerender(reply(REPLY.slice(0, end), true));
  }
  view.rerender(reply(REPLY, false));

  expect(screen.getByText("block 0, mount 1, closed")).toBeDefined();
  expect(screen.getByText("block 1, mount 2, closed")).toBeDefined();
  expect(view.container.textContent).toContain("const ours = true;");
  [FIRST, SECOND].forEach((body, index) => {
    const renders = seen[index] ?? [];
    expect(renders[0]?.status).toBe("streaming");
    expect(renders.at(-1)?.code).toBe(body);
    for (const { code } of renders) expect(body.startsWith(code)).toBe(true);
  });

  view.rerender(reply("```ui\n{", false));
  expect(screen.getByText("block 0, mount 1, unclosed")).toBeDefined();
});

it("shows our code block when a plugin crashes, until the code changes", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  claim("demo", "ui", ({ code, Original }) => {
    if (code === "bad") throw new Error("cannot draw this");
    return code === "source" ? <Original /> : <p>{`drew ${code}`}</p>;
  });

  const view = render(reply("```ui\nbad\n```\n\n```ui\nfine\n```", false));
  expect(screen.getByText("bad").closest("pre")).not.toBeNull();
  expect(screen.getByText("drew fine")).toBeDefined();

  view.rerender(reply("```ui\ngood\n```\n\n```ui\nsource\n```", false));
  expect(screen.getByText("drew good")).toBeDefined();
  expect(screen.getByText("source").closest("pre")).not.toBeNull();
});

it("shows our code block when two plugins want the same language, or ours", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  claim("one", "ui", () => <p>one drew it</p>);
  claim("two", "ui", () => <p>two drew it</p>);
  claim("three", "draft", () => <p>three drew it</p>);

  const view = render(
    reply("```ui\nplain\n```\n\n```draft\nHi Maty\n```", false),
  );
  expect(screen.getByText("plain").closest("pre")).not.toBeNull();
  expect(view.container.textContent).not.toContain("drew it");
  expect(warn).toHaveBeenCalledTimes(2);
});
