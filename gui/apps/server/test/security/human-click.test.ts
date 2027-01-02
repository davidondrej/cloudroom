import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import {
  createHumanClickSigner,
  HUMAN_CLICK_HEADER,
  HUMAN_CLICK_REQUIRED_CODE,
} from "@cloudroom/config/human-click";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudroomError } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { seedThreadFixture } from "../helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

const INSTALL = "/api/v1/plugins/install";
const SKILL_INSTALL = "/api/v1/skills-registry/install";
const SKILL_ID = "github.com/owner/repo/review";
const MAC_ACCESS = "/api/v1/cloudroom/account/mac-access";
const THREAD_ACCESS = "/api/v1/cloudroom/account/thread-access";
const CLOUD_VPS = "/api/v1/cloudroom/account/vps";
const TEAM_KEY = "/api/v1/cloudroom/account/team-key";
const TEAM_SCRIPT = "/api/v1/cloudroom/account/team-script";
const TEAM_SETUP = "/api/v1/cloudroom/account/team-setup";
const ORG = "/api/v1/cloudroom/account/org";
const SOURCE = "npm:some-plugin@1.0.0";
// What the phone relay sends: it runs in the server, so the harness's own token is on every request.
const PHONE = { "x-bb-gate-auth": "session" };

const installSkill = vi.hoisted(() =>
  vi.fn(async () => ({ filePath: "/skills/review/SKILL.md" })),
);
vi.mock("../../src/services/skills/registry-skill-install.js", () => ({
  installServerRegistrySkill: installSkill,
}));

let harness: TestAppHarness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  await harness?.cleanup();
  harness = null;
});

async function start() {
  const signer = createHumanClickSigner();
  harness = await createTestAppHarness({
    humanClickPublicKey: signer.publicKey,
  });
  const install = vi
    .spyOn(harness.pluginService, "install")
    .mockResolvedValue({ id: "some-plugin" } as InstalledPlugin);
  const app = harness.app;
  const post = (
    path: string,
    headers: Record<string, string> = {},
    body: unknown = { source: SOURCE },
  ) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const signed = (path: string) =>
    post(path, { [HUMAN_CLICK_HEADER]: signer.sign("POST", path) ?? "" });
  return { app, harness, install, post, signed, signer };
}

describe("human clicks (ADR 0260)", () => {
  it("runs a plugin install the desktop app signed, once per signature", async () => {
    const { install, post, signer } = await start();
    const click = signer.sign("POST", INSTALL) ?? "";

    expect((await post(INSTALL, { [HUMAN_CLICK_HEADER]: click })).status).toBe(
      200,
    );
    expect(install).toHaveBeenCalledTimes(1);

    // The same signature again (also spelled another way), one for another path, and one from another key.
    const other = createHumanClickSigner().sign("POST", INSTALL) ?? "";
    const elsewhere = signer.sign("POST", "/api/v1/plugins/x/update") ?? "";
    for (const header of [click, `${click}==`, elsewhere, other]) {
      expect(
        (await post(INSTALL, { [HUMAN_CLICK_HEADER]: header })).status,
      ).toBe(403);
    }
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("holds an agent's install until a person answers it in the app", async () => {
    const { app, install, post, signed } = await start();

    const asked = await post(INSTALL);
    const { code, requestId } = (await asked.json()) as {
      code: string;
      requestId: string;
    };
    expect(asked.status).toBe(403);
    expect(code).toBe(HUMAN_CLICK_REQUIRED_CODE);
    expect(install).not.toHaveBeenCalled();

    // The app prints the server's own account of the request.
    const waiting = await app.request("/api/v1/human-clicks");
    expect(await waiting.json()).toMatchObject({
      requests: [
        {
          id: requestId,
          verb: "Install",
          rows: [{ label: "source", value: SOURCE }],
        },
      ],
    });

    // The asker can't answer its own request.
    const approve = `/api/v1/human-clicks/${requestId}/approve`;
    expect((await post(approve)).status).toBe(403);
    expect(
      (await post(`/api/v1/human-clicks/${requestId}/decline`)).status,
    ).toBe(403);
    expect(install).not.toHaveBeenCalled();

    expect((await signed(approve)).status).toBe(200);
    expect(install).toHaveBeenCalledWith(SOURCE, { kind: "root" });
    const answer = await app.request(`/api/v1/human-clicks/${requestId}`);
    expect(await answer.json()).toMatchObject({
      status: "done",
      response: {
        status: 200,
        body: { ok: true, plugin: { id: "some-plugin" } },
      },
    });
  });

  it("shows a community catalog plugin as not reviewed and pins the click to the commit shown", async () => {
    const { app, harness, post, signed } = await start();
    const catalogInstall = "/api/v1/plugin-catalog/install";
    const resolvedSource = {
      kind: "git" as const,
      url: "https://github.com/someone/notes.git",
      range: ">=0.1.0",
      resolvedTag: "v0.3.0",
      resolvedCommit: "c".repeat(40),
    };
    const listing = {
      kind: "marketplace" as const,
      entryId: "notes",
      pluginId: "notes",
      displayName: "Notes",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      official: false,
      author: {
        name: "someone",
        github: "someone",
        url: "https://github.com/someone",
      },
      source: "git:https://github.com/someone/notes.git@semver:>=0.1.0",
      resolvedSource,
      compatible: true,
      incompatibleReason: null,
    };
    const plan = vi
      .spyOn(harness.pluginCatalogService, "installPlan")
      .mockResolvedValue(listing);
    const installed = vi
      .spyOn(harness.pluginCatalogService, "install")
      .mockResolvedValue({ id: "notes" } as InstalledPlugin);

    const asked = await post(catalogInstall, {}, { entryId: "notes" });
    expect(asked.status).toBe(403);
    const { requestId } = (await asked.json()) as { requestId: string };
    expect(
      await (await app.request("/api/v1/human-clicks")).json(),
    ).toMatchObject({
      requests: [
        {
          id: requestId,
          rows: [
            { label: "plugin", value: "Notes" },
            { label: "catalog entry", value: "notes" },
            { label: "marketplace", value: "BB Community (bb-community)" },
            // Anyone can publish to Cloudroom's own catalog (room-cli plugin publish), with no review.
            {
              label: "reviewed",
              value: "no: anyone can list a plugin in this catalog",
            },
            { label: "author", value: "someone" },
            {
              label: "repository",
              value: "https://github.com/someone/notes.git",
            },
            { label: "ref", value: ">=0.1.0" },
            { label: "tag", value: "v0.3.0" },
            { label: "commit", value: "c".repeat(40) },
          ],
        },
      ],
    });
    expect(installed).not.toHaveBeenCalled();

    expect(
      (await signed(`/api/v1/human-clicks/${requestId}/approve`)).status,
    ).toBe(200);
    expect(installed).toHaveBeenCalledWith({
      entryId: "notes",
      marketplace: "bb-community",
      confirmedSource: resolvedSource,
    });

    // A source that can't be resolved has no commit to approve, so it is never shown.
    plan.mockResolvedValue({
      ...listing,
      resolvedSource: {
        kind: "git",
        url: "https://github.com/someone/notes.git",
        range: ">=0.1.0",
        unresolvedReason: "no release runs on this Cloudroom",
      },
    });
    const unresolved = await post(catalogInstall, {}, { entryId: "notes" });
    expect(unresolved.status).toBe(422);
    expect(await unresolved.json()).toMatchObject({
      error: expect.stringContaining("no release runs on this Cloudroom"),
    });
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it("counts requests still being checked toward the five that may wait", async () => {
    const { harness, post } = await start();
    let release = (): void => {};
    const checking = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Checking a catalog install downloads its release, so a burst of asks must not start a download each.
    const plan = vi
      .spyOn(harness.pluginCatalogService, "installPlan")
      .mockImplementation(async () => {
        await checking;
        throw new Error("unknown plugin catalog entry");
      });
    const ask = () =>
      post("/api/v1/plugin-catalog/install", {}, { entryId: "notes" });

    const held = Array.from({ length: 5 }, ask);
    await vi.waitFor(() => expect(plan).toHaveBeenCalledTimes(5));
    const extra = await ask();
    expect(extra.status).toBe(403);
    expect(await extra.json()).toMatchObject({
      message: expect.stringContaining("Too many requests"),
    });
    expect(plan).toHaveBeenCalledTimes(5);

    release();
    for (const response of await Promise.all(held)) {
      expect(response.status).toBe(422);
    }
  });

  it("installs a registry skill only after a person approves the entry shown", async () => {
    const { app, post, signed, signer } = await start();
    // skills.sh answers for whichever entry is asked for.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (url: string) =>
          new Response(
            `<script type="application/ld+json">${JSON.stringify({
              "@type": "SoftwareApplication",
              name: "Review",
              url,
              interactionStatistic: { userInteractionCount: 1 },
            })}</script>`,
          ),
      ),
    );
    const body = { registrySkillId: SKILL_ID };
    const click = signer.sign("POST", SKILL_INSTALL) ?? "";
    expect(
      (await post(SKILL_INSTALL, { [HUMAN_CLICK_HEADER]: click }, body)).status,
    ).toBe(200);
    // Replayed, forged with another key, and signed for a plugin install instead.
    for (const header of [
      click,
      createHumanClickSigner().sign("POST", SKILL_INSTALL) ?? "",
      signer.sign("POST", INSTALL) ?? "",
    ]) {
      expect(
        (await post(SKILL_INSTALL, { [HUMAN_CLICK_HEADER]: header }, body))
          .status,
      ).toBe(403);
    }
    expect(installSkill).toHaveBeenCalledTimes(1);

    // Unsigned: held, shown with its ID and source, and run only after a click.
    const asked = await post(SKILL_INSTALL, {}, body);
    const { requestId } = (await asked.json()) as { requestId: string };
    expect(asked.status).toBe(403);
    expect(
      await (await app.request("/api/v1/human-clicks")).json(),
    ).toMatchObject({
      requests: [
        {
          id: requestId,
          action: "skill-registry-install",
          rows: [
            { label: "skill", value: "Review" },
            { label: "registry ID", value: SKILL_ID },
            // The exact installer argument, so what is approved is what runs.
            { label: "source", value: "owner/repo" },
            { label: "reviewed", value: "no: anyone can publish to skills.sh" },
          ],
        },
      ],
    });
    expect(installSkill).toHaveBeenCalledTimes(1);
    expect(
      (await signed(`/api/v1/human-clicks/${requestId}/approve`)).status,
    ).toBe(200);
    expect(installSkill).toHaveBeenCalledTimes(2);
    expect(installSkill).toHaveBeenLastCalledWith(
      expect.objectContaining({ packageRef: "owner/repo", skillId: "review" }),
    );

    // A source the installer would refuse, or would read as another repository, is never shown.
    for (const registrySkillId of [
      "github.com/-x/review",
      "evilgithub.com/owner/repo/review",
    ]) {
      expect((await post(SKILL_INSTALL, {}, { registrySkillId })).status).toBe(
        422,
      );
    }
  });

  it("refuses a request it can't describe instead of showing it", async () => {
    const { app, post } = await start();

    // A plugin name that isn't one, a plugin that isn't installed, and a body with no source.
    for (const path of [
      "/api/v1/plugins/%E0%A4%A/update",
      "/api/v1/plugins/a%5Chttp%5Cx/update",
      "/api/v1/plugins/not-installed/update",
    ]) {
      expect((await post(path, {}, {})).status).toBe(422);
    }
    expect((await post(INSTALL, {}, { nope: true })).status).toBe(422);

    const waiting = await app.request("/api/v1/human-clicks");
    expect(await waiting.json()).toEqual({ requests: [] });
  });

  it("lets a signed-in phone raise Mac access, and nothing else", async () => {
    const { harness, install, post } = await start();
    const apply = vi
      .spyOn(cloudroom(harness.deps), "applyMacAccess")
      .mockImplementation(() => {});

    expect((await post(MAC_ACCESS, {}, { level: "full" })).status).toBe(403);
    expect(apply).not.toHaveBeenCalled();

    expect((await post(MAC_ACCESS, PHONE, { level: "full" })).status).toBe(200);
    expect(apply).toHaveBeenCalledTimes(1);

    // A plugin install from the phone waits for the desktop app like any other.
    const asked = await post(INSTALL, PHONE);
    const { requestId } = (await asked.json()) as { requestId: string };
    expect(asked.status).toBe(403);
    expect(
      (await post(`/api/v1/human-clicks/${requestId}/approve`, PHONE)).status,
    ).toBe(403);
    expect(install).not.toHaveBeenCalled();
  });

  it("needs a click to raise Thread access, as for Mac access", async () => {
    const { harness, post, signer } = await start();
    // The website's saved level (Settings > Cloud > Thread access). Like
    // web/lib/thread-access.ts, a `lower` save never raises it, checked in
    // the write itself.
    let saved = "off";
    const levels = ["off", "read", "full"];
    const website = vi
      .spyOn(cloudroom(harness.deps).sandboxes, "threadAccess")
      .mockImplementation(async (body) => {
        if (body.action === "get") return { level: saved };
        if (
          body.action === "lower" && levels.indexOf(body.level) > levels.indexOf(saved)
        ) {
          throw new CloudroomError(
            "Raising Thread access needs a click in the Cloudroom app",
            403,
            HUMAN_CLICK_REQUIRED_CODE,
          );
        }
        saved = body.level;
        return { level: saved };
      });
    const sent = () => website.mock.calls.map(([body]) => body);

    // An agent's `room-cli cloud thread-access full`: with it, Cloud agents
    // could read and message every thread, Local ones on this Mac too. One
    // write that may only lower it, with no read before it to race.
    const asked = await post(THREAD_ACCESS, {}, { level: "full" });
    expect(asked.status).toBe(403);
    expect(((await asked.json()) as { code: string }).code).toBe(
      HUMAN_CLICK_REQUIRED_CODE,
    );
    expect(sent()).toEqual([{ action: "lower", level: "full" }]);
    expect((await post(THREAD_ACCESS, {}, { level: "read" })).status).toBe(403);
    expect(saved).toBe("off");

    // The desktop app's click and a signed-in phone raise it.
    website.mockClear();
    const click = signer.sign("POST", THREAD_ACCESS) ?? "";
    expect(
      (
        await post(
          THREAD_ACCESS,
          { [HUMAN_CLICK_HEADER]: click },
          { level: "read" },
        )
      ).status,
    ).toBe(200);
    expect((await post(THREAD_ACCESS, PHONE, { level: "full" })).status).toBe(
      200,
    );
    expect(sent()).toEqual([
      { action: "set", level: "read" },
      { action: "set", level: "full" },
    ]);
    expect(saved).toBe("full");

    // Lowering never needs one.
    expect((await post(THREAD_ACCESS, {}, { level: "off" })).status).toBe(200);
    expect(saved).toBe("off");
  });

  it("lets only the user's own click copy a team API key", async () => {
    const { harness, post, signer } = await start();
    const website = vi
      .spyOn(cloudroom(harness.deps).sandboxes, "teamKey")
      .mockResolvedValue({ value: "sk-test" });
    const copy = { op: "copy", id: "key-1" };

    // An agent, a remote machine, and a click on something else.
    const elsewhere = signer.sign("POST", MAC_ACCESS) ?? "";
    const refused: Record<string, string>[] = [
      {},
      { "x-bb-gate-auth": "machine" },
      { [HUMAN_CLICK_HEADER]: elsewhere },
    ];
    for (const headers of refused) {
      expect((await post(TEAM_KEY, headers, copy)).status).toBe(403);
    }
    expect(website).not.toHaveBeenCalled();

    // The desktop app's click, once, and a signed-in phone.
    const click = { [HUMAN_CLICK_HEADER]: signer.sign("POST", TEAM_KEY) ?? "" };
    expect((await post(TEAM_KEY, click, copy)).status).toBe(200);
    expect((await post(TEAM_KEY, click, copy)).status).toBe(403);
    expect((await post(TEAM_KEY, PHONE, copy)).status).toBe(200);
    expect(website.mock.calls).toEqual([[copy], [copy]]);
  });

  it("takes the user's own click to answer or edit the team's setup script, on routes of their own (#5872)", async () => {
    const { harness, post, signer } = await start();
    const sandboxes = cloudroom(harness.deps).sandboxes;
    const answer = vi.spyOn(sandboxes, "teamScript").mockResolvedValue({ ok: true });
    const org = vi.spyOn(sandboxes, "org").mockResolvedValue({ ok: true });
    const yes = { id: "script-1", approve: true }, setup = { setup: "pip install -q duckdb" };
    const edit = { action: "settings", change: { action: "environment", ...setup } };

    // An agent: not on the old route, nor on their own, nor with a click on something else.
    const elsewhere = { [HUMAN_CLICK_HEADER]: signer.sign("POST", TEAM_KEY) ?? "" };
    for (const [path, body] of [[ORG, { action: "script", ...yes }], [ORG, edit], [TEAM_SCRIPT, yes], [TEAM_SETUP, setup]] as const) {
      expect((await post(path, {}, body)).status, path).toBe(403);
      expect((await post(path, elsewhere, body)).status, path).toBe(403);
    }
    expect(answer).not.toHaveBeenCalled();
    expect(org).not.toHaveBeenCalled();

    // The app's own click, and a signed-in phone. The answer goes to the website's own route, not /api/desktop/org.
    const click = (path: string) => ({ [HUMAN_CLICK_HEADER]: signer.sign("POST", path) ?? "" });
    expect((await post(TEAM_SCRIPT, click(TEAM_SCRIPT), yes)).status).toBe(200);
    expect((await post(TEAM_SCRIPT, PHONE, yes)).status).toBe(200);
    expect(answer.mock.calls).toEqual([[yes], [yes]]);
    expect((await post(TEAM_SETUP, click(TEAM_SETUP), setup)).status).toBe(200);
    expect((await post(TEAM_SETUP, PHONE, setup)).status).toBe(200);

    // The rest of Settings, and an environment change without the script, still need no click.
    const key = { action: "settings", change: { action: "environment", key: { name: "OPENAI_API_KEY" } } };
    expect((await post(ORG, {}, key)).status).toBe(200);
    expect(org.mock.calls).toEqual([[edit], [edit], [key]]);
  });

  it("refuses forged Origin and remote-machine answers to a GPU approval card, and accepts a desktop click or signed-in phone", async () => {
    const { app, harness, post, signer } = await start();
    const { thread } = seedThreadFixture(harness);
    const origin = `http://127.0.0.1:${harness.config.serverPort}`;

    // Obtain a real non-internal caller-proof token, like a local agent or curl.
    const started = (await (
      await app.request("/api/v1/caller-proofs", { method: "POST" })
    ).json()) as { claim: string; directory: string; id: string };
    await writeFile(join(started.directory, started.id), started.id);
    const { token: localAgentToken } = (await (
      await app.request(`/api/v1/caller-proofs/${started.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim: started.claim }),
      })
    ).json()) as { token: string };
    expect(localAgentToken).toBeTruthy();

    const openGpuCard = () => {
      const pending = harness.deps.pendingInteractions.requestPluginInteraction(
        {
          pluginId: "gpu",
          rendererId: "gpu-approval",
          threadId: thread.id,
          title: "Use a GPU?",
          payload: { max_credits: 320_000 },
          timeoutMs: 60_000,
        },
      );
      const [interaction] =
        harness.deps.pendingInteractions.listPendingThreadInteractions(
          thread.id,
        );
      expect(interaction).toBeDefined();
      return {
        pending,
        path: `/api/v1/threads/${thread.id}/interactions/${interaction!.id}/respond`,
      };
    };

    const first = openGpuCard();
    // Local agent forging a trusted Origin header (with or without a spoofed gate-auth header).
    expect(
      (
        await post(
          first.path,
          { [CALLER_TOKEN_HEADER]: localAgentToken, origin },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          first.path,
          {
            [CALLER_TOKEN_HEADER]: localAgentToken,
            "x-bb-gate-auth": "session",
            origin,
          },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(403);
    // Remote Connect machine (internal relay token) forging a trusted Origin header.
    expect(
      (
        await post(
          first.path,
          { "x-bb-gate-auth": "machine", origin },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(403);
    // Wrong-path signature and another key's signature are refused.
    const elsewhere = signer.sign("POST", MAC_ACCESS) ?? "";
    const otherKey = createHumanClickSigner().sign("POST", first.path) ?? "";
    for (const header of [elsewhere, otherKey]) {
      expect(
        (
          await post(
            first.path,
            {
              [CALLER_TOKEN_HEADER]: localAgentToken,
              [HUMAN_CLICK_HEADER]: header,
              origin,
            },
            { value: { approve: true } },
          )
        ).status,
      ).toBe(403);
    }
    // Card is still pending until a real human click answers it.
    expect(
      harness.deps.pendingInteractions.listPendingThreadInteractions(thread.id),
    ).toHaveLength(1);

    const click = signer.sign("POST", first.path) ?? "";
    expect(click).not.toBe("");
    expect(
      (
        await post(
          first.path,
          { [HUMAN_CLICK_HEADER]: click, origin },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(200);
    expect(await first.pending).toEqual({
      outcome: "submitted",
      value: { approve: true },
    });
    // Replaying the same signature is refused with 403 before interaction resolution.
    expect(
      (
        await post(
          first.path,
          {
            [CALLER_TOKEN_HEADER]: localAgentToken,
            [HUMAN_CLICK_HEADER]: click,
            origin,
          },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(403);

    // Signed-in Connect phone (internal relay token + session gate) can approve a GPU card.
    const second = openGpuCard();
    expect(
      (
        await post(
          second.path,
          { ...PHONE, origin },
          { value: { approve: true } },
        )
      ).status,
    ).toBe(200);
    expect(await second.pending).toEqual({
      outcome: "submitted",
      value: { approve: true },
    });

    // Computer-use cards also require a real human click (agents cannot self-approve over localhost).
    const computerUse = harness.deps.pendingInteractions.requestPluginInteraction({
      pluginId: "computer-use",
      rendererId: "computer-use-approval",
      threadId: thread.id,
      title: "Allow this thread to use Computer Use?",
      payload: {},
      timeoutMs: 60_000,
    });
    const [cuItem] =
      harness.deps.pendingInteractions.listPendingThreadInteractions(thread.id);
    const cuPath = `/api/v1/threads/${thread.id}/interactions/${cuItem!.id}/respond`;
    expect(
      (
        await post(
          cuPath,
          { [CALLER_TOKEN_HEADER]: localAgentToken, origin },
          { value: { decision: "thread" } },
        )
      ).status,
    ).toBe(403);
    const cuClick = signer.sign("POST", cuPath) ?? "";
    expect(
      (
        await post(
          cuPath,
          { [HUMAN_CLICK_HEADER]: cuClick, origin },
          { value: { decision: "thread" } },
        )
      ).status,
    ).toBe(200);
    expect(await computerUse).toEqual({
      outcome: "submitted",
      value: { decision: "thread" },
    });

    // Ordinary plugin interactions (outside APP_ONLY_PLUGINS) still accept unsigned CLI responses.
    const ordinary = harness.deps.pendingInteractions.requestPluginInteraction({
      pluginId: "ask-user-question",
      rendererId: "question",
      threadId: thread.id,
      title: "Pick one",
      payload: {},
      timeoutMs: 60_000,
    });
    const [ordinaryItem] =
      harness.deps.pendingInteractions.listPendingThreadInteractions(thread.id);
    expect(
      (
        await post(
          `/api/v1/threads/${thread.id}/interactions/${ordinaryItem!.id}/respond`,
          { [CALLER_TOKEN_HEADER]: localAgentToken },
          { value: { answer: "yes" } },
        )
      ).status,
    ).toBe(200);
    expect(await ordinary).toEqual({
      outcome: "submitted",
      value: { answer: "yes" },
    });
  });

  it("still refuses remote-machine GPU approvals even when no human-click key is configured", async () => {
    harness = await createTestAppHarness();
    const { thread } = seedThreadFixture(harness);
    const origin = `http://127.0.0.1:${harness.config.serverPort}`;
    const pending = harness.deps.pendingInteractions.requestPluginInteraction({
      pluginId: "gpu",
      rendererId: "gpu-approval",
      threadId: thread.id,
      title: "Use a GPU?",
      payload: { max_credits: 320_000 },
      timeoutMs: 60_000,
    });
    const [interaction] =
      harness.deps.pendingInteractions.listPendingThreadInteractions(thread.id);
    const path = `/api/v1/threads/${thread.id}/interactions/${interaction!.id}/respond`;
    const respond = (headers: Record<string, string>) =>
      harness!.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ value: { approve: true } }),
      });

    expect(
      (await respond({ "x-bb-gate-auth": "machine", origin })).status,
    ).toBe(403);
    expect((await respond({})).status).toBe(403);
    expect((await respond({ origin })).status).toBe(200);
    expect(await pending).toEqual({
      outcome: "submitted",
      value: { approve: true },
    });
  });

  it("gates and dedupes VPS changes, warns when replacing, and allows desktop and phone sessions", async () => {
    const { app, harness, post, signed, signer } = await start();
    const vps = vi
      .spyOn(cloudroom(harness.deps).sandboxes, "vps")
      .mockImplementation(async (body) => {
        if (body.action === "status") {
          return {
            connected: true,
            name: "srv1",
            useForCloud: true,
            fallback: true,
            busy: null,
            health: null,
          };
        }
        if (body.action === "code") {
          return {
            code: "ABCD-EFGH",
            expiresAt: 1,
            command: "curl -fsSL https://www.cloudroom.dev/vps | sudo sh -s ABCD-EFGH",
          };
        }
        return { ok: true };
      });

    // Bad payload is refused with 422 before queuing.
    expect((await post(CLOUD_VPS, {}, { action: "settings" })).status).toBe(422);

    // Unsigned ask queues one popup with the replaced VPS name, and retries reuse its ID.
    const first = await post(CLOUD_VPS, {}, { action: "code" });
    const second = await post(CLOUD_VPS, {}, { action: "code" });
    const firstBody = (await first.json()) as { code: string; requestId: string };
    const secondBody = (await second.json()) as { requestId: string };
    expect(first.status).toBe(403);
    expect(firstBody.code).toBe(HUMAN_CLICK_REQUIRED_CODE);
    expect(secondBody.requestId).toBe(firstBody.requestId);

    const waiting = (await (await app.request("/api/v1/human-clicks")).json()) as {
      requests: Array<{ id: string; title: string; verb: string; rows: Array<{ label: string; value: string }> }>;
    };
    expect(waiting.requests).toHaveLength(1);
    expect(waiting.requests[0]).toMatchObject({
      id: firstBody.requestId,
      title: "Connect a VPS?",
      verb: "Allow",
      rows: [{ label: "replaces", value: "srv1" }],
    });

    // Approving replays the request and returns the pairing command.
    const approved = await signed(`/api/v1/human-clicks/${firstBody.requestId}/approve`);
    expect(approved.status).toBe(200);
    expect((await approved.json()) as { response: { status: number; body: { code: string } } }).toMatchObject({
      response: { status: 200, body: { code: "ABCD-EFGH" } },
    });

    // Signed desktop clicks and signed-in phone sessions run directly.
    const click = signer.sign("POST", CLOUD_VPS) ?? "";
    expect(
      (await post(CLOUD_VPS, { [HUMAN_CLICK_HEADER]: click }, { action: "disconnect" })).status,
    ).toBe(200);
    expect(
      (await post(CLOUD_VPS, PHONE, { action: "code" })).status,
    ).toBe(200);
    expect(vps).toHaveBeenCalledWith({ action: "disconnect" });
  });
});
