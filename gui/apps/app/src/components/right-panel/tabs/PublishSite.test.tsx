// @vitest-environment jsdom
import type { ThreadPublish } from "@cloudroom/sdk";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PublishPagesContext } from "@/components/ui/markdown-link-routing";
import { MarkdownPreview } from "@/components/ui/markdown-preview";
import { hostedPages, localPages } from "@/lib/links/addresses";
import { sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { PublishSite } from "./PublishSite";

vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { send: vi.fn() }, cloudroom: { hosting: vi.fn(), threadPublish: vi.fn(), publishPage: vi.fn(), publishable: vi.fn() } } }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: { id: "thr_1", archivedAt: null, executionTarget: "local", runtime: { displayStatus: "idle" } } }) }));
vi.mock(import("@/hooks/queries/cloudroom-queries"), async (original) => ({ ...(await original()), useCloudroomAccount: (() => ({ data: { account: { id: "a" }, plan: "pro" } })) as never }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const url = "http://localhost:5173/", { hosting, threadPublish, publishPage, publishable } = vi.mocked(sdk.cloudroom);
const idle = { step: null, error: null, site: null, sites: 1, behind: false, form: { slug: "acme" } };
const live = { slug: "acme", url: "https://acme.cloudroom.page", visibility: "public", status: "active", deployBytes: 9 } as const;
/** The card of a chat with no site yet, whose project has one at `acme`. */
async function openCard(state: ThreadPublish = idle) {
  threadPublish.mockResolvedValue(state);
  publishPage.mockResolvedValue({ ...idle, step: "building" });
  render(<PublishSite threadId="thr_1" url={url} visible />, { wrapper: createQueryClientTestHarness().wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "Deploy" }));
  return within(await screen.findByRole("dialog"));
}

it("publishes nothing before it knows what is online, then warns and keeps who can open the site it replaces", async () => {
  let answer = (_: unknown) => {};
  hosting.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const card = await openCard(), button = card.getByRole("button", { name: "Deploy" });
  await waitFor(() => expect(document.activeElement).toBe(button));
  fireEvent.submit(button.closest("form")!);
  expect([button.getAttribute("aria-disabled"), publishPage.mock.calls]).toEqual(["true", []]);
  answer({ sites: [live] });
  await card.findByText("Replaces the site you have at this address.");
  expect(card.getByRole("radio", { name: "Anyone with the link" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(button);
  await waitFor(() => expect(publishPage.mock.calls).toEqual([["thr_1", { url, slug: "acme", public: undefined }]]));
});

it("says when it can't check what is online, and publishes nothing", async () => {
  hosting.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ sites: [] });
  const card = await openCard();
  fireEvent.click(await card.findByRole("button", { name: "Try again" }));
  await card.findByRole("button", { name: "Deploy" });
  expect([hosting.mock.calls.length, publishPage.mock.calls]).toEqual([2, []]);
});

it.each([
  ["a public site stays public", false, null, "public", null, undefined],
  ["a private site stays private", true, null, "private", null, undefined],
  ["a public site stays public, even with the toggle clicked before", true, "Only you", "public", null, undefined],
  ["a private site stays private, even with the toggle clicked before", false, "Anyone with the link", "private", null, undefined],
  ["a site changes when picked at its own address", true, null, "public", "Only you", false],
  ["a new address keeps the choice", true, null, null, null, true],
])("after a failed publish of another address, %s", async (_, failed, before, visibility, after, sent) => {
  hosting.mockResolvedValue({ sites: visibility ? [{ ...live, visibility }] : [] });
  const card = await openCard({ ...idle, error: { code: "down", message: "Down" }, form: { slug: "first", public: failed } });
  const radio = (name: string) => card.getByRole("radio", { name }), button = () => card.getByRole("button", { name: "Deploy" });
  if (before) fireEvent.click(radio(before));
  fireEvent.change(card.getByLabelText("Site address"), { target: { value: "acme" } });
  await waitFor(() => expect(button().getAttribute("aria-disabled")).toBe("false"));
  if (after) fireEvent.click(radio(after));
  expect(radio((sent ?? visibility === "public") ? "Anyone with the link" : "Only you").getAttribute("aria-checked")).toBe("true");
  fireEvent.click(button());
  await waitFor(() => expect(publishPage.mock.calls).toEqual([["thr_1", { url, slug: "acme", public: sent }]]));
});

/** A reply with an API, the site twice, and an address in code. `needsBuild` undefined: none of them can be hosted. Null: that can't be told. */
function renderReply(needsBuild?: boolean | null, sites: unknown[] = [], state: ThreadPublish = idle, content = "Try `curl http://localhost:3000`. The API is http://localhost:8787, the site is http://localhost:5173. Open http://localhost:5173/ now, or http://localhost:5173/?tab=2.") {
  threadPublish.mockResolvedValue(state);
  publishable.mockResolvedValue(needsBuild === null ? null : needsBuild !== undefined && { url: "http://localhost:5173", needsBuild });
  publishPage.mockResolvedValue({ ...idle, step: "building" });
  hosting.mockResolvedValue({ sites });
  render(<TooltipProvider><PublishPagesContext value={{ threadId: "thr_1", pages: localPages(content), sites: hostedPages(content), links: [...localPages(content), ...hostedPages(content)] }}><div data-message-column=""><MarkdownPreview content={content} /></div></PublishPagesContext></TooltipProvider>, { wrapper: createQueryClientTestHarness().wrapper });
  return () => screen.findByRole("button", { name: "Deploy" });
}

const pills = () => [...document.querySelectorAll("[data-publish-pill]")].map((pill) => pill.textContent);

it("puts a private site online from a reply's link in one click", async () => {
  fireEvent.click(await renderReply(false)());
  await waitFor(() => expect(publishPage.mock.calls).toEqual([["thr_1", { url: "http://localhost:5173", slug: "acme", public: false }]]));
  expect(publishable.mock.calls).toEqual([["thr_1", ["http://localhost:8787", "http://localhost:5173"]]]);
  // One pill, on the site's first link: not on the API's, nor again where the reply repeats the page.
  await waitFor(() => expect(pills()).toEqual(["localhost:5173Deploying"]));
  threadPublish.mockResolvedValue({ ...idle, site: { ...live, visibility: "private", updatedAt: 1, local: false } });
  await waitFor(() => expect(pills()).toEqual(["acme.cloudroom.pageShare"]), { timeout: 3000 });
  expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["http://localhost:8787/", "https://acme.cloudroom.page", "http://localhost:5173/", "http://localhost:5173/?tab=2"]);
  // The account's first site opens the card that explains it. Letting others in turns that into Share's card.
  fireEvent.click(await screen.findByRole("button", { name: "Let others in" }));
  await waitFor(() => expect(hosting.mock.calls).toContainEqual([{ action: "set-visibility", slug: "acme", visibility: "public" }]));
  expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  // A site the agent put online gets the pill on its own link, and a line that ends its paragraph.
  cleanup();
  renderReply(false, [], { ...idle, site: { ...live, visibility: "private", updatedAt: 1, local: false } }, "It's live at https://acme.cloudroom.page, in private. See https://acme.cloudroom.page or https://other.cloudroom.page.");
  await waitFor(() => expect(pills()).toEqual(["acme.cloudroom.pageShare"]));
  expect((await screen.findByText(/^Hosted on Cloudroom/)).parentElement?.textContent).toBe("It's live at acme.cloudroom.pageShare, in private. See https://acme.cloudroom.page or https://other.cloudroom.page.Hosted on Cloudroom. It stays online when your laptop is closed, and only you can open it.");
});

it("opens the site's own card when its publish fails, and leaves the other links alone", async () => {
  fireEvent.click(await renderReply(false)());
  await waitFor(() => expect(pills()).toEqual(["localhost:5173Deploying"]));
  threadPublish.mockResolvedValue({ ...idle, error: { code: "site_upload_failed", message: "The files did not upload." } });
  await within(await screen.findByRole("dialog", {}, { timeout: 3000 })).findByText("The files did not upload.");
  expect(pills()).toEqual(["localhost:5173Deploy"]);
});

it("asks the agent when a Local site needs a build, and asks the user before it replaces a site", async () => {
  fireEvent.click(await renderReply(true)());
  await waitFor(() => expect(vi.mocked(sdk.threads.send).mock.calls[0]?.[0]).toMatchObject({ threadId: "thr_1", input: [{ text: expect.stringContaining("room-cli deploy <folder> --name acme`") }] }));
  cleanup();
  fireEvent.click(await renderReply(false, [live])());
  await within(await screen.findByRole("dialog")).findByText("Replaces the site you have at this address.");
  expect(publishPage).not.toHaveBeenCalled();
});

it.each([[undefined, idle], [null, { ...idle, site: { ...live, updatedAt: 1, local: false } }]])("leaves the links alone when none can be hosted, or while it can't tell which one is online (%s)", async (needsBuild, state) => {
  renderReply(needsBuild, [], state);
  await waitFor(() => expect(publishable).toHaveBeenCalledOnce());
  await expect(screen.findByRole("button", {}, { timeout: 300 })).rejects.toThrow();
  expect(screen.getByRole("link", { name: "http://localhost:5173" })).toBeTruthy();
});
