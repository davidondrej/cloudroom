import type { BbPluginApi, PluginCliRegistration } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import hostingPlugin from "./server.js";

function fixture(): PluginCliRegistration {
  let registration: PluginCliRegistration | undefined;
  hostingPlugin({
    cli: { register(value: PluginCliRegistration) { registration = value; } },
    // An accidental runtime call cannot silently pass: this fixture provides
    // no provider, transport, database, process, or SDK.
  } as BbPluginApi);
  if (!registration) throw new Error("Hosting CLI was not registered");
  return registration;
}

describe("Hosting CLI capability metadata and fail-closed runtime", () => {
  it("registers only read-only commands through the existing CLI spec", async () => {
    const cli = fixture();
    expect(cli.name).toBe("hosting");
    expect(cli.commands?.map((command) => command.name)).toEqual([
      "capabilities",
      "describe",
      "publication",
      "status",
      "list",
    ]);
    const result = await cli.run(["capabilities", "--json"], {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!)).toMatchObject({
      ok: true,
      version: 1,
      capabilities: [
        { id: "hosting.capabilities", readOnly: true, scope: "plugin", availability: "available" },
        { id: "hosting.describe", readOnly: true, scope: "plugin", availability: "available" },
        { id: "hosting.publication", readOnly: true, scope: "managed-project", availability: "blocked" },
        { id: "hosting.status", readOnly: true, scope: "managed-project", availability: "blocked" },
        { id: "hosting.list", readOnly: true, scope: "managed-project", availability: "blocked" },
      ],
    });
    const described = await cli.run(["describe", "hosting.status", "--json"], {});
    expect(JSON.parse(described.stdout!)).toMatchObject({
      ok: true,
      capability: { id: "hosting.status", readOnly: true, availability: "blocked", version: 1 },
    });
  });

  it.each(["publication", "status", "list"] as const)(
    "%s does not accept caller-provided context as a managed tenant grant",
    async (command) => {
      const cli = fixture();
      const expected = await cli.run([command, "--json"], {});
      expect(expected.exitCode).toBe(2);
      const receipt = JSON.parse(expected.stdout!);
      expect(receipt).toMatchObject({
        ok: false,
        command: `hosting.${command}`,
        plugin: { installed: true, enabled: true, registration: "running" },
        authorization: "unverified",
        providerConnection: "unverified",
        paidEntitlement: "unverified",
        hostingRuntime: "blocked",
        error: { code: "managed_scope_unavailable" },
      });
      expect(receipt).not.toHaveProperty("sites");
      expect(receipt).not.toHaveProperty("hostname");
      expect(receipt).not.toHaveProperty("publication");
      for (const context of [
        { projectId: "fictional-own-project", cwd: "/fictional/workspace" },
        { projectId: "fictional-foreign-project", threadId: "fictional-thread" },
        { cwd: "/root", threadId: "fictional-cross-tenant-thread" },
      ]) {
        expect(await cli.run([command, "--json"], context)).toEqual(expected);
      }
      expect((await cli.run([command], {})).exitCode).toBe(2);
    },
  );

  it.each([
    { argv: ["deploy", "--json"] },
    { argv: ["publication", "--site", "fictional-foreign-site", "--json"] },
    { argv: ["publication", "--token", "not-a-credential", "--json"] },
    { argv: ["list", "--project", "fictional-foreign-project", "--json"] },
    { argv: ["status", "--workspace", "fictional-foreign-workspace", "--json"] },
    { argv: ["status", "fictional-site", "--json"] },
    { argv: ["describe", "hosting.delete", "--json"] },
  ])("rejects unsupported operations or selectors: $argv", async ({ argv }) => {
    const result = await fixture().run(argv, {});
    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout!)).toMatchObject({ ok: false });
  });
});
