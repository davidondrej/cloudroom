// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { ConversationMessageContent } from "./ConversationMessageContent";
import { MessageActionBar } from "./MessageActionBar";
import { REPORT_REPLY_CHARS, ReportReplyDialog } from "./ReportReplyDialog";

const phone = vi.hoisted(() => ({ app: false }));
vi.mock("@/cloud/phone-relay", () => ({ isPhoneApp: () => phone.app, isPhoneRelay: () => phone.app }));

afterEach(() => {
  phone.app = false;
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Report an AI reply (#4747)", () => {
  it("shows exactly the text it sends, sends only that and the thread ID, and confirms", async () => {
    const fetch = vi.fn().mockResolvedValue(reply(200, { received: true }));
    vi.stubGlobal("fetch", fetch);
    render(<ReportReplyDialog text={"  Something offensive.\nSecond line.  "} threadId="thr_1" open onOpenChange={() => {}} />);

    expect(screen.getByTestId("report-reply-text").textContent).toBe("Something offensive.\nSecond line.");
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));

    expect(await screen.findByText("Report sent")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/__cloud/report");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ text: "Something offensive.\nSecond line.", thread: "thr_1" });
  });

  it("sends a long reply's start, as shown, and says so", () => {
    render(<ReportReplyDialog text={"a".repeat(REPORT_REPLY_CHARS + 10)} threadId="thr_1" open onOpenChange={() => {}} />);
    expect(screen.getByTestId("report-reply-text").textContent).toHaveLength(REPORT_REPLY_CHARS);
    expect(screen.getByText(/only its first 3,500 characters are sent/)).toBeTruthy();
  });

  it("shows a failure and sends again on Try again", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply(429, { error: "Too many reports. Try again later." }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(reply(200, { received: true }));
    vi.stubGlobal("fetch", fetch);
    render(<ReportReplyDialog text="Bad reply" threadId="thr_1" open onOpenChange={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Too many reports. Try again later.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/wasn't sent/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Report sent")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("counts only the website's own answer as sent, not any 200 page", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>login</html>", { status: 200 })));
    render(<ReportReplyDialog text="Bad reply" threadId="thr_1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/wasn't sent/);
    expect(screen.queryByText("Report sent")).toBeNull();
  });

  it("offers Report on a finished phone reply even where its other actions are hidden, never while streaming", () => {
    const reply = (streaming: boolean) => (
      <MemoryRouter>
        <RouteNavigationProvider>
          <ConversationMessageContent role="assistant" attachments={null} id="m" threadId="thr_1" turnId="t" showActions={false} mobileActionDisplay="inline" streaming={streaming} text="A nested reply." />
        </RouteNavigationProvider>
      </MemoryRouter>
    );
    render(reply(false));
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    cleanup();
    phone.app = true;
    const phoneView = render(reply(true));
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    phoneView.rerender(reply(false));
    expect(screen.getByRole("button", { name: "Report" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy message" })).toBeNull();
  });

  it("adds Report to a reply's actions only when asked", () => {
    const onReport = vi.fn();
    const { rerender } = render(
      <MessageActionBar messageText="Hi" alignment="start" mobileActionDisplay="inline" />,
    );
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    rerender(<MessageActionBar messageText="Hi" alignment="start" mobileActionDisplay="inline" onReport={onReport} />);
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(onReport).toHaveBeenCalledTimes(1);
  });
});
