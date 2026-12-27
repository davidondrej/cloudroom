import { describe, expect, it, vi } from "vitest";
import type {
  PluginAppBuilder,
  PluginCommandRegistration,
} from "../app-contract.js";
import { collectPluginAppRegistrations } from "./plugin-app-collector.js";

const entryPoints = ["commands", "legacy"] as const;

function register(
  app: PluginAppBuilder,
  entryPoint: (typeof entryPoints)[number],
  command: PluginCommandRegistration,
) {
  if (entryPoint === "commands") app.commands.register(command);
  else app.slots.commandPaletteAction(command);
}

describe("app.commands.register", () => {
  it("normalizes shortcut modifiers and drops only unsafe or malformed defaults", () => {
    const rejected: string[] = [];
    const collect = (
      defaultShortcut: PluginCommandRegistration["defaultShortcut"],
    ) =>
      collectPluginAppRegistrations(
        {
          __bbPluginApp: true,
          setup(app) {
            app.commands.register({
              id: "open",
              title: "Open",
              defaultShortcut,
              run() {},
            });
            app.contentScripts.register({ id: "after", mount() {} });
          },
        },
        undefined,
        (reason) => rejected.push(reason),
      );
    expect(
      collect({ key: "i", mod: true }).commandPaletteActions[0]
        ?.defaultShortcut,
    ).toEqual({
      key: "i",
      mod: true,
      meta: false,
      control: false,
      alt: false,
      shift: false,
    });
    expect(
      collect(undefined).commandPaletteActions[0]?.defaultShortcut,
    ).toBeNull();
    expect(rejected).toEqual([]);
    for (const keys of [
      { key: "K", shift: true },
      { key: "i" },
      { key: "" },
      { key: "Shift", mod: true },
    ]) {
      const collected = collect(keys);
      expect(collected.commandPaletteActions).toMatchObject([
        { id: "open", defaultShortcut: null },
      ]);
      expect(collected.contentScripts).toHaveLength(1);
    }
    expect(rejected).toHaveLength(4);
    expect(rejected[0]).toBe(
      '"Open" has no default shortcut. Use Command, Control, or Alt with a key, or a function key. It is still in the command palette.',
    );
  });

  it.each(entryPoints)(
    "preserves callbacks through the %s entry point",
    (entryPoint) => {
      const run = vi.fn();
      const isAvailable = vi.fn(() => true);
      const collected = collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          register(app, entryPoint, {
            id: "open-issue",
            title: "Open issue",
            run,
            isAvailable,
          });
        },
      });
      const context = {
        threadId: "thread-1",
        projectId: "project-1",
        openPanel: vi.fn(() => true),
      };
      const command = collected.commandPaletteActions[0]!;
      if (command.target !== "app") throw new Error("expected an app command");
      expect(command.isAvailable?.(context)).toBe(true);
      command.run(context);
      expect(isAvailable).toHaveBeenCalledWith(context);
      expect(run).toHaveBeenCalledWith(context);
      expect(collected.commandPaletteActions).toHaveLength(1);
    },
  );

  it.each(
    entryPoints.flatMap((first) =>
      entryPoints.map((second) => [first, second] as const),
    ),
  )("rejects duplicate IDs registered through %s then %s", (first, second) => {
    expect(() =>
      collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          const command = {
            id: "open-issue",
            title: "Open issue",
            run: vi.fn(),
          };
          register(app, first, command);
          register(app, second, command);
        },
      }),
    ).toThrow(/duplicate/i);
  });

  it("collects composer commands in the shared command namespace", () => {
    const run = vi.fn();
    const collected = collectPluginAppRegistrations({
      __bbPluginApp: true,
      setup(app) {
        app.composer.experimental_registerCommand({
          id: "search",
          title: "Search prompts",
          defaultShortcut: { key: "r", control: true },
          run,
        });
      },
    });
    expect(collected.commandPaletteActions).toEqual([
      {
        target: "composer",
        id: "search",
        title: "Search prompts",
        defaultShortcut: {
          key: "r",
          mod: false,
          meta: false,
          control: true,
          alt: false,
          shift: false,
        },
        run,
      },
    ]);
    expect(() =>
      collectPluginAppRegistrations({
        __bbPluginApp: true,
        setup(app) {
          app.commands.register({ id: "search", title: "Search", run() {} });
          app.composer.experimental_registerCommand({
            id: "search",
            title: "Search prompts",
            run() {},
          });
        },
      }),
    ).toThrow(/duplicate/i);
  });

  it.each(entryPoints)(
    "validates IDs and titles through the %s entry point",
    (entryPoint) => {
      for (const command of [
        { id: "invalid/id", title: "Open issue", run: vi.fn() },
        { id: "open-issue", title: "", run: vi.fn() },
      ]) {
        expect(() =>
          collectPluginAppRegistrations({
            __bbPluginApp: true,
            setup: (app) => register(app, entryPoint, command),
          }),
        ).toThrow();
      }
    },
  );
});
