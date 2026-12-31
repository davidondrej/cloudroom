// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));
const { parsePanelParams } = await import("./app");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubRpcFetch(
  handler: (method: string, input: unknown) => unknown,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = String(url).split("/rpc/")[1] ?? "";
    const input: unknown = init?.body ? JSON.parse(String(init.body)) : null;
    const result = handler(decodeURIComponent(method), input);
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result }),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("registrations", () => {
  it("registers the reply message action and the side-chat panel action", () => {
    expect(app.messageActions.map((action) => action.id)).toEqual([
      "reply-in-side-chat",
    ]);
    expect(app.threadPanelActions.map((action) => action.id)).toEqual([
      "side-chat",
    ]);
  });
});

describe("parsePanelParams", () => {
  it("narrows persisted params and rejects malformed values", () => {
    expect(
      parsePanelParams({
        threadId: "thr_fork",
        sourceThreadId: "thr_src",
        sourceMessageText: "anchor",
      }),
    ).toEqual({
      threadId: "thr_fork",
      sourceThreadId: "thr_src",
      sourceMessageText: "anchor",
    });
    expect(
      parsePanelParams({ threadId: "thr_fork", sourceThreadId: "thr_src" }),
    ).toEqual({
      threadId: "thr_fork",
      sourceThreadId: "thr_src",
      sourceMessageText: "",
    });
    expect(parsePanelParams(null)).toBeNull();
    expect(parsePanelParams({ threadId: "thr_fork" })).toBeNull();
    expect(
      parsePanelParams({ threadId: "   ", sourceThreadId: "thr_src" }),
    ).toBeNull();
    expect(
      parsePanelParams({ threadId: "thr_fork", sourceThreadId: "   " }),
    ).toBeNull();
    expect(
      parsePanelParams({ threadId: " thr_fork ", sourceThreadId: " thr_src " }),
    ).toEqual({
      threadId: "thr_fork",
      sourceThreadId: "thr_src",
      sourceMessageText: "",
    });
  });
});

describe("reply-in-side-chat message action", () => {
  it("creates the fork then opens the panel tab pointing at it", async () => {
    const fetchMock = stubRpcFetch((method) => {
      expect(method).toBe("createSideChat");
      return { threadId: "thr_fork" };
    });
    const openPanel = vi.fn(() => true);

    await app.messageActions[0]!.run({
      threadId: "thr_src",
      message: {
        id: "msg_1",
        threadId: "thr_src",
        role: "assistant",
        text: "whole message text",
        sourceSeqEnd: 42,
        experimental_messageSeq: 42,
      },
      openPanel,
      composer: null,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/plugins/side-chat/rpc/createSideChat",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
    );
    expect(body).toEqual({
      sourceThreadId: "thr_src",
      anchorText: "whole message text",
    });
    expect(openPanel).toHaveBeenCalledWith({
      actionId: "side-chat",
      title: "Side chat",
      params: {
        threadId: "thr_fork",
        sourceThreadId: "thr_src",
        sourceMessageText: "whole message text",
      },
    });
  });

  it("single-flights a double invocation while the first fork RPC is pending", async () => {
    let resolveRpc!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      resolveRpc = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await deferred;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { threadId: "thr_fork" } }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const openPanel = vi.fn(() => true);
    const context = {
      threadId: "thr_src",
      message: {
        id: "msg_1",
        threadId: "thr_src",
        role: "assistant" as const,
        text: "whole message text",
        sourceSeqEnd: 42,
        experimental_messageSeq: 42,
      },
      openPanel,
      composer: null,
    };

    const first = app.messageActions[0]!.run(context);
    const second = app.messageActions[0]!.run(context);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveRpc(undefined);
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(openPanel).toHaveBeenCalledTimes(1);

    await app.messageActions[0]!.run(context);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("anchors on the selection when invoked from the selection menu", async () => {
    stubRpcFetch(() => ({ threadId: "thr_fork" }));
    const openPanel = vi.fn(() => true);

    await app.messageActions[0]!.run({
      threadId: "thr_src",
      message: {
        id: "msg_1",
        threadId: "thr_src",
        role: "assistant",
        text: "whole message text",
        sourceSeqEnd: 42,
        experimental_messageSeq: 42,
      },
      selectedText: "just this part",
      openPanel,
      composer: null,
    });

    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Side chat",
        params: expect.objectContaining({
          sourceMessageText: "just this part",
        }),
      }),
    );
  });

  it("does not collide single-flight keys containing pipe delimiters", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let counter = 0;
    const fetchMock = vi.fn(async () => {
      counter += 1;
      const id = `thr_fork_${counter}`;
      await gate;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { threadId: id } }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const openPanel = vi.fn(() => true);

    const first = app.messageActions[0]!.run({
      threadId: "a|b",
      message: {
        id: "msg_1",
        threadId: "a|b",
        role: "assistant",
        text: "c",
        sourceSeqEnd: 1,
        experimental_messageSeq: 1,
      },
      openPanel,
      composer: null,
    });
    const second = app.messageActions[0]!.run({
      threadId: "a",
      message: {
        id: "msg_2",
        threadId: "a",
        role: "assistant",
        text: "b|c",
        sourceSeqEnd: 2,
        experimental_messageSeq: 2,
      },
      openPanel,
      composer: null,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    release();
    await Promise.all([first, second]);
  });

  it("rejects failed or malformed createSideChat responses and allows retry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error: "backend unavailable" }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { threadId: "   " } }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { threadId: "thr_recovered" } }),
      } as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);
    const openPanel = vi.fn(() => true);

    await expect(
      app.threadPanelActions[0]!.run!({ threadId: "thr_src", openPanel }),
    ).rejects.toThrow("backend unavailable");
    expect(openPanel).not.toHaveBeenCalled();

    await expect(
      app.threadPanelActions[0]!.run!({ threadId: "thr_src", openPanel }),
    ).rejects.toThrow("unexpected createSideChat response");
    expect(openPanel).not.toHaveBeenCalled();

    await app.threadPanelActions[0]!.run!({ threadId: "thr_src", openPanel });
    expect(openPanel).toHaveBeenCalledWith({
      title: "Side chat",
      params: {
        threadId: "thr_recovered",
        sourceThreadId: "thr_src",
        sourceMessageText: "",
      },
    });
  });

  it("times out a create that never lands and lets the user retry", async () => {
    vi.useFakeTimers();
    try {
      let resolveLate: ((response: Response) => void) | undefined;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const openPanel = vi.fn(() => true);

      const late = app.threadPanelActions[0]!.run!({
        threadId: "thr_timeout",
        openPanel,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(openPanel).not.toHaveBeenCalled();

      // The timed-out open is dropped, so the same anchor can be opened again.
      stubRpcFetch(() => ({ threadId: "thr_retry" }));
      await app.threadPanelActions[0]!.run!({
        threadId: "thr_timeout",
        openPanel,
      });
      expect(openPanel).toHaveBeenCalledTimes(1);

      // The late create lands after the toast: its panel stays closed.
      resolveLate!({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { threadId: "thr_late" } }),
      } as unknown as Response);
      await late;
      expect(openPanel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SideChatPanel", () => {
  const params = {
    threadId: "thr_fork",
    sourceThreadId: "thr_src",
    sourceMessageText: "the **anchor** message",
  };

  it("renders ThreadChat with the ReplyingTo header and send-to-main action", () => {
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      { threadId: "thr_src", params },
      { rpc: {} },
    );

    const chat = slot.getByTestId("bb-thread-chat");
    expect(chat.getAttribute("data-thread-id")).toBe("thr_fork");
    expect(chat.getAttribute("data-variant")).toBe("compact");
    expect(chat.getAttribute("data-layout")).toBe("contained");
    expect(chat.getAttribute("data-permission-policy")).toBe("editable");
    expect(chat.getAttribute("data-message-actions")).toBe("send-to-main");

    const leading = slot.getByTestId("bb-thread-chat-leading-content");
    expect(leading.textContent).toContain("Replying to");
    const markdown = leading.querySelector("[data-testid='bb-markdown']");
    expect(markdown?.textContent).toContain("**anchor**");

    const action = slot.getByTestId("bb-thread-chat-action-send-to-main");
    expect(action.getAttribute("data-roles")).toBe("assistant");
  });

  it("send-to-main queues the message text on the source thread", async () => {
    const sendToMain = vi.fn(() => ({ ok: true }));
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      { threadId: "thr_src", params },
      { rpc: { sendToMain } },
    );

    fireEvent.click(slot.getByTestId("bb-thread-chat-action-send-to-main"));

    await waitFor(() => {
      expect(slot.rpcCalls).toEqual([
        {
          method: "sendToMain",
          input: {
            sourceThreadId: "thr_src",
            senderThreadId: "thr_fork",
            text: "test message text",
          },
        },
      ]);
    });
  });

  it("reports a missing thread reference for malformed params", () => {
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      { threadId: "thr_src", params: { bogus: true } },
      { rpc: {} },
    );
    expect(slot.getByRole("alert").textContent).toContain(
      "missing its thread reference",
    );
  });

  it("omits leadingContent when there is no quoted source message", () => {
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      {
        threadId: "thr_src",
        params: {
          threadId: "thr_fork",
          sourceThreadId: "thr_src",
          sourceMessageText: "   ",
        },
      },
      { rpc: {} },
    );
    expect(slot.queryByTestId("bb-thread-chat-leading-content")).toBeNull();
  });

  it("toggles overflowing ReplyingTo on click and keyboard, ignores links, and resets across tab switches", async () => {
    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockReturnValue(200);
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(80);
    try {
      const slot = renderSlot(
        app.threadPanelActions[0]!,
        { threadId: "thr_src", params },
        { rpc: {} },
      );

      const toggle = slot.getByRole("button", { name: /anchor/i });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.getAttribute("title")).toBe("Show full message");

      // Clicking links or buttons (e.g. Copy code) inside the quoted markdown does not toggle expansion.
      const link = document.createElement("a");
      link.href = "https://cloudroom.dev";
      link.addEventListener("click", (event) => event.preventDefault());
      toggle.appendChild(link);
      fireEvent.click(link);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      link.remove();

      const copyButton = document.createElement("button");
      copyButton.type = "button";
      copyButton.setAttribute("aria-label", "Copy code");
      toggle.appendChild(copyButton);
      fireEvent.click(copyButton);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      copyButton.remove();

      const inlineCode = document.createElement("code");
      inlineCode.textContent = "pnpm test";
      const paragraph = document.createElement("p");
      paragraph.appendChild(inlineCode);
      toggle.appendChild(paragraph);
      fireEvent.click(inlineCode);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      paragraph.remove();

      const image = document.createElement("img");
      image.src = "https://cloudroom.dev/preview.png";
      toggle.appendChild(image);
      fireEvent.click(image);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      image.remove();

      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(toggle.getAttribute("title")).toBe("Collapse");

      fireEvent.keyDown(toggle, { key: "Enter" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      fireEvent.keyDown(toggle, { key: " " });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      // Switching to another side-chat tab resets expansion state.
      const Component = app.threadPanelActions[0]!.component;
      slot.rerender(
        <Component
          threadId="thr_src"
          params={{
            threadId: "thr_fork_2",
            sourceThreadId: "thr_src",
            sourceMessageText: "second anchor",
          }}
        />,
      );
      const nextToggle = slot.getByRole("button", { name: /second anchor/i });
      expect(nextToggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
    }
  });

  it("handles send-to-main RPC failures without throwing", async () => {
    const sendToMain = vi.fn(async () => {
      throw new Error("queue rejected");
    });
    const slot = renderSlot(
      app.threadPanelActions[0]!,
      { threadId: "thr_src", params },
      { rpc: { sendToMain } },
    );

    fireEvent.click(slot.getByTestId("bb-thread-chat-action-send-to-main"));

    await waitFor(() => {
      expect(sendToMain).toHaveBeenCalledTimes(1);
    });
  });
});
