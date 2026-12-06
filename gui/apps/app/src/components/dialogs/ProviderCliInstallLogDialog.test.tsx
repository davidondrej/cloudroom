// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderCliInstallLogDialog,
  type ProviderCliInstallLogDialogState,
} from "./ProviderCliInstallLogDialog";

const codexLog: ProviderCliInstallLogDialogState = {
  displayName: "Codex",
  title: "Codex update log",
  message: "Command exited with code 1",
  log: "$ npm install -g @openai/codex\npermission denied",
};

const claudeLog: ProviderCliInstallLogDialogState = {
  displayName: "Claude Code",
  title: "Claude Code install log",
  message: "Command exited after signal SIGTERM",
  log: "$ npm install -g @anthropic-ai/claude-code\nterminated",
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ProviderCliInstallLogDialog", () => {
  it("renders log details, updates immediately on new state, and notifies on close", () => {
    const onClose = vi.fn();
    const view = render(
      <ProviderCliInstallLogDialog state={codexLog} onClose={onClose} />,
    );

    expect(screen.getByText(codexLog.title)).not.toBeNull();
    expect(screen.getByText(codexLog.message)).not.toBeNull();
    expect(screen.getByText(/permission denied/)).not.toBeNull();

    view.rerender(
      <ProviderCliInstallLogDialog state={claudeLog} onClose={onClose} />,
    );
    expect(screen.getByText(claudeLog.title)).not.toBeNull();
    expect(screen.getByText(/terminated/)).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("retains the latest non-null log while closing in a persistent compact drawer", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    const view = render(
      <ProviderCliInstallLogDialog state={null} onClose={vi.fn()} />,
    );
    expect(screen.queryByText(codexLog.title)).toBeNull();

    view.rerender(
      <ProviderCliInstallLogDialog state={codexLog} onClose={vi.fn()} />,
    );
    expect(await screen.findByText(codexLog.title)).not.toBeNull();

    view.rerender(
      <ProviderCliInstallLogDialog state={claudeLog} onClose={vi.fn()} />,
    );
    expect(screen.getByText(claudeLog.title)).not.toBeNull();
    expect(screen.getByText(/terminated/)).not.toBeNull();

    view.rerender(
      <ProviderCliInstallLogDialog state={null} onClose={vi.fn()} />,
    );
    const drawer = document.querySelector("[data-persistent-drawer-content]");
    expect(drawer?.getAttribute("data-state")).toBe("closed");
    expect(drawer?.textContent).toContain(claudeLog.title);
    expect(drawer?.textContent).toContain("terminated");
    expect(drawer?.textContent).not.toContain(codexLog.title);
  });
});
