// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ResourceActionButton,
  ResourceCreateButton,
  ResourceFilterMenu,
  ResourceListPanel,
  ResourceListState,
  ResourceMultiSelectMenu,
  ResourceOverflowMenu,
  ResourceRow,
  ResourceRowDetailChevron,
  ResourceSortMenu,
  ResourceToolbar,
  targetsResourceAction,
} from "@cloudroom/shared-ui/resource-list";
import {
  ResourceTabDescription,
  type ResourceFilterGroup,
} from "../../../../../packages/shared-ui/src/components/ui/resource/toolbar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openRadixMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
}

describe("resource row, actions, overflow menu, and states", () => {
  it("identifies action targets via targetsResourceAction", () => {
    const { container } = render(
      <div>
        <a href="#top">
          <span>Link text</span>
        </a>
        <button type="button">
          <span>Btn text</span>
        </button>
        <span data-row-action>
          <em>Action text</em>
        </span>
        <p>Plain text</p>
      </div>,
    );
    expect(targetsResourceAction(container.querySelector("a span")!)).toBe(
      true,
    );
    expect(targetsResourceAction(container.querySelector("button span")!)).toBe(
      true,
    );
    expect(targetsResourceAction(container.querySelector("em")!)).toBe(true);
    expect(targetsResourceAction(container.querySelector("p")!)).toBe(false);
    expect(targetsResourceAction(new EventTarget())).toBe(false);
  });

  it("opens ResourceRow once from title or body clicks, and ignores action and portaled menu clicks", () => {
    const onOpen = vi.fn();
    const onAction = vi.fn();
    const onMenuSelect = vi.fn();

    const { container } = render(
      <ResourceListPanel>
        <ResourceRow
          leading={<span>L</span>}
          title="Nightly build"
          titleMeta="cron"
          description="Runs at 02:00 UTC"
          openLabel="Open Nightly build"
          onOpen={onOpen}
          trailingMeta={<a href="#docs">Docs</a>}
          actions={
            <>
              <ResourceActionButton
                label="Run now"
                icon="Play"
                onClick={onAction}
              />
              <ResourceOverflowMenu
                label="Nightly build actions"
                items={[{ label: "Duplicate", onSelect: onMenuSelect }]}
              />
            </>
          }
          trailingVisual={<ResourceRowDetailChevron />}
        />
      </ResourceListPanel>,
    );

    const row = container.querySelector("[data-resource-row]") as HTMLElement;
    expect(row.className).toContain("grid-cols-[1.5rem_minmax(0,1fr)_auto]");

    fireEvent.click(screen.getByRole("button", { name: "Open Nightly build" }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Runs at 02:00 UTC"));
    expect(onOpen).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("link", { name: "Docs" }));
    expect(onOpen).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(2);

    openRadixMenu(
      screen.getByRole("button", { name: "Nightly build actions" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    expect(onMenuSelect).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("opens ResourceRow when rendered inside another window's document (cross-realm Node)", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    try {
      const foreignDoc = iframe.contentDocument!;
      const mount = foreignDoc.createElement("div");
      foreignDoc.body.appendChild(mount);

      const onOpen = vi.fn();
      const onAction = vi.fn();
      const { container } = render(
        <ResourceRow
          title="Cross-window item"
          description="Foreign realm body"
          actions={
            <button type="button" onClick={onAction}>
              Foreign action
            </button>
          }
          onOpen={onOpen}
        />,
        { container: mount },
      );

      const foreignNode = (iframe.contentWindow as unknown as typeof globalThis)
        .Node;
      const description = within(container).getByText("Foreign realm body");
      expect(description instanceof window.Node).toBe(false);
      expect(description instanceof foreignNode).toBe(true);
      fireEvent.click(description);
      expect(onOpen).toHaveBeenCalledTimes(1);

      const actionBtn = within(container).getByRole("button", {
        name: "Foreign action",
      });
      expect(targetsResourceAction(actionBtn)).toBe(true);
      fireEvent.click(actionBtn);
      expect(onAction).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledTimes(1);

      // Also verify an adopted row subtree moved from the main document into the iframe still opens.
      const hostMount = document.createElement("div");
      document.body.appendChild(hostMount);
      const onAdoptedOpen = vi.fn();
      const adopted = render(
        <ResourceRow
          title="Adopted item"
          description="Adopted body"
          onOpen={onAdoptedOpen}
        />,
        { container: hostMount },
      );
      foreignDoc.body.appendChild(hostMount);
      const adoptedDesc = within(adopted.container).getByText("Adopted body");
      expect(adoptedDesc instanceof window.Node).toBe(true);
      expect(adoptedDesc instanceof foreignNode).toBe(false);
      fireEvent.click(adoptedDesc);
      expect(onAdoptedOpen).toHaveBeenCalledTimes(1);
    } finally {
      iframe.remove();
    }
  });

  it("handles leading={0}, absent leading, muted state, and always-visible actions in ResourceRow", () => {
    const { container, rerender } = render(
      <ResourceRow
        leading={0}
        title="Zero lead"
        muted
        actionsVisibility="always"
        actions={<button type="button">Edit</button>}
        onOpen={() => {}}
      />,
    );
    let row = container.querySelector("[data-resource-row]") as HTMLElement;
    expect(row.className).toContain("grid-cols-[1.5rem_minmax(0,1fr)_auto]");
    expect(row.className).toContain("opacity-60");
    expect(
      (container.querySelector("[data-row-action]") as HTMLElement).className,
    ).not.toContain("opacity-0");

    rerender(<ResourceRow leading={false} title="No lead" onOpen={() => {}} />);
    row = container.querySelector("[data-resource-row]") as HTMLElement;
    expect(row.className).toContain("grid-cols-[minmax(0,1fr)_auto]");
  });

  it("handles disabled, soft-disabled with disabledReason, and enabled items in ResourceOverflowMenu", () => {
    const onEnabled = vi.fn();
    const onHardDisabled = vi.fn();
    const onSoftDisabled = vi.fn();

    render(
      <ResourceOverflowMenu
        label="Item actions"
        items={[
          {
            label: "Edit",
            icon: "Edit",
            disabled: false,
            disabledReason: "Should not disable when disabled=false",
            onSelect: onEnabled,
          },
          { kind: "separator" },
          {
            label: "Locked",
            disabled: true,
            disabledReason: "Built-in item",
            onSelect: onSoftDisabled,
          },
          {
            label: "Delete",
            tone: "destructive",
            disabled: true,
            onSelect: onHardDisabled,
          },
        ]}
      />,
    );

    openRadixMenu(screen.getByRole("button", { name: "Item actions" }));

    const editItem = screen.getByRole("menuitem", { name: "Edit" });
    expect(editItem.className).not.toContain("cursor-not-allowed");
    expect(editItem.getAttribute("aria-disabled")).toBeNull();

    const lockedItem = screen.getByRole("menuitem", { name: "Locked" });
    expect(lockedItem.getAttribute("aria-disabled")).toBe("true");
    expect(lockedItem.hasAttribute("data-disabled")).toBe(false);
    expect(lockedItem.className).toContain("cursor-not-allowed");
    fireEvent.click(lockedItem);
    expect(onSoftDisabled).not.toHaveBeenCalled();

    const deleteItem = screen.getByRole("menuitem", { name: "Delete" });
    expect(deleteItem.getAttribute("aria-disabled")).toBe("true");
    expect(deleteItem.hasAttribute("data-disabled")).toBe(true);
    fireEvent.click(deleteItem);
    expect(onHardDisabled).not.toHaveBeenCalled();

    fireEvent.click(editItem);
    expect(onEnabled).toHaveBeenCalledTimes(1);
  });

  it("preserves ResourceOverflowMenu item identity and focus when earlier items are inserted", () => {
    const { rerender } = render(
      <ResourceOverflowMenu
        label="Stable actions"
        items={[{ label: "Delete", onSelect: () => {} }]}
      />,
    );

    openRadixMenu(screen.getByRole("button", { name: "Stable actions" }));
    const deleteBefore = screen.getByRole("menuitem", { name: "Delete" });
    deleteBefore.focus();
    expect(document.activeElement).toBe(deleteBefore);

    rerender(
      <ResourceOverflowMenu
        label="Stable actions"
        items={[
          { label: "Rename", onSelect: () => {} },
          { label: "Delete", onSelect: () => {} },
        ]}
      />,
    );

    const deleteAfter = screen.getByRole("menuitem", { name: "Delete" });
    expect(deleteAfter).toBe(deleteBefore);
    expect(document.activeElement).toBe(deleteBefore);
  });

  it("handles loading, hard-disabled, and soft-disabled ResourceActionButton states", () => {
    const onRowClick = vi.fn();
    const onClick = vi.fn();

    const { rerender } = render(
      <div onClick={onRowClick}>
        <ResourceActionButton
          label="Sync"
          icon="RefreshCw"
          loading
          onClick={onClick}
        />
      </div>,
    );

    const btn = screen.getByRole("button", { name: "Sync" });
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(btn.querySelector("[data-icon='Loading']")).not.toBeNull();

    rerender(
      <div onClick={onRowClick}>
        <ResourceActionButton
          label="Sync"
          icon="RefreshCw"
          disabled
          disabledReason="Offline"
          onClick={onClick}
        />
      </div>,
    );
    const softBtn = screen.getByRole("button", {
      name: "Sync",
    }) as HTMLButtonElement;
    expect(softBtn.disabled).toBe(false);
    expect(softBtn.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(softBtn);
    expect(onClick).not.toHaveBeenCalled();
    expect(onRowClick).not.toHaveBeenCalled();

    rerender(
      <div onClick={onRowClick}>
        <ResourceActionButton
          label="Sync"
          icon="RefreshCw"
          disabled
          onClick={onClick}
        />
      </div>,
    );
    expect(
      (screen.getByRole("button", { name: "Sync" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("renders ResourceListState loading, empty, error with retry, and detail wrapper", () => {
    const onRetry = vi.fn();
    const { container, rerender } = render(
      <ResourceListState
        state="loading"
        message="Loading items"
        loadingRows={3}
        layout="detail"
        maxWidthClassName="max-w-4xl"
      />,
    );
    const detailWrap = container.querySelector(
      "[data-resource-detail-state]",
    ) as HTMLElement;
    expect(detailWrap).not.toBeNull();
    expect(detailWrap.className).toContain("max-w-4xl");
    expect(screen.getByRole("status").textContent).toBe("Loading items");
    expect(
      container.querySelectorAll("[aria-hidden='true'] > div"),
    ).toHaveLength(3);

    rerender(<ResourceListState state="empty" message="Nothing here" />);
    expect(container.querySelector("[data-resource-detail-state]")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Nothing here");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    rerender(
      <ResourceListState
        state="error"
        message="Request failed"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Request failed");
    const retryBtn = screen.getByRole("button", {
      name: "Retry",
    }) as HTMLButtonElement;
    expect(retryBtn.type).toBe("button");
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("resource toolbar, filter, multi-select, sort, and create menus", () => {
  it("renders ResourceToolbar search wiring and optional slots", () => {
    const onSearchChange = vi.fn();
    const onSearchBlur = vi.fn();

    render(
      <>
        <ResourceToolbar
          searchValue="abc"
          searchPlaceholder="Search skills"
          searchLabel="Filter skills"
          onSearchChange={onSearchChange}
          onSearchBlur={onSearchBlur}
          leading={<span>Lead</span>}
          controls={<span>Controls</span>}
          action={<button type="button">Create</button>}
        />
        <ResourceTabDescription>Browse installed tools.</ResourceTabDescription>
      </>,
    );

    const input = screen.getByLabelText("Filter skills") as HTMLInputElement;
    expect(input.value).toBe("abc");
    fireEvent.change(input, { target: { value: "xyz" } });
    fireEvent.blur(input);
    expect(onSearchChange).toHaveBeenCalledWith("xyz");
    expect(onSearchBlur).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Lead")).toBeTruthy();
    expect(screen.getByText("Controls")).toBeTruthy();
    expect(screen.getByText("Browse installed tools.")).toBeTruthy();
  });

  it("counts only known options and toggles values in ResourceMultiSelectMenu", () => {
    const onChange = vi.fn();
    render(
      <ResourceMultiSelectMenu
        label="Providers"
        icon="SlidersHorizontal"
        selectedValues={["claude", "stale-unknown"]}
        options={[
          { id: "claude", label: "Claude" },
          { id: "codex", label: "Codex" },
          { id: "off", label: "Disabled", disabled: true },
        ]}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Providers: 1 selected",
    });
    openRadixMenu(trigger);

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Codex" }));
    expect(onChange).toHaveBeenCalledWith(["claude", "stale-unknown", "codex"]);

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Disabled" }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("skips empty groups, summarizes active filters, and preserves group receiver on onChange", () => {
    const receivedGroupIds: string[] = [];
    const onTypeChange = vi.fn();
    const typeGroupConfig: ResourceFilterGroup = {
      id: "type",
      label: "Type",
      options: [
        { id: "official", label: "Official" },
        { id: "user", label: "User" },
      ],
      selectedValues: ["official"],
      onChange(this: ResourceFilterGroup, values: string[]) {
        receivedGroupIds.push(this.id);
        onTypeChange(values);
      },
    };

    render(
      <ResourceFilterMenu
        compact
        groups={[
          {
            id: "empty",
            label: "Empty",
            options: [],
            selectedValues: ["ignored"],
            onChange: vi.fn(),
          },
          typeGroupConfig,
          {
            id: "provider",
            label: "Provider",
            options: [{ id: "codex", label: "Codex", description: "CLI" }],
            selectedValues: ["codex"],
            onChange: vi.fn(),
          },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Filters: Type: Official; Provider: Codex",
    });
    openRadixMenu(trigger);

    expect(screen.queryByText("Empty")).toBeNull();
    expect(screen.getByRole("separator")).toBeTruthy();
    const typeGroup = screen.getByRole("group", { name: "Type" });
    fireEvent.click(
      within(typeGroup).getByRole("menuitemcheckbox", { name: "Official" }),
    );
    expect(receivedGroupIds).toEqual(["type"]);
    expect(onTypeChange).toHaveBeenCalledWith([]);
  });

  it("reads group.selectedValues live on rapid multi-click toggles before re-render", () => {
    let liveSelected: string[] = [];
    const seenCalls: string[][] = [];
    const liveGroup: ResourceFilterGroup = {
      id: "tags",
      label: "Tags",
      options: [
        { id: "a", label: "Alpha" },
        { id: "b", label: "Beta" },
      ],
      get selectedValues() {
        return liveSelected;
      },
      onChange(this: ResourceFilterGroup, values: string[]) {
        expect(this.id).toBe("tags");
        liveSelected = values;
        seenCalls.push(values);
      },
    };

    render(<ResourceFilterMenu groups={[liveGroup]} />);
    openRadixMenu(screen.getByRole("button", { name: "Filters" }));

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Alpha" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Beta" }));
    expect(seenCalls).toEqual([["a"], ["a", "b"]]);

    // Closing and reopening before the parent rerenders must reflect the live selection
    // on both the trigger label and checkbox state, and allow clearing Alpha.
    fireEvent.keyDown(document, { key: "Escape" });
    const reopenedTrigger = screen.getByRole("button", {
      name: "Filters: Tags: Alpha, Beta",
    });
    openRadixMenu(reopenedTrigger);
    const alphaCheckbox = screen.getByRole("menuitemcheckbox", {
      name: "Alpha",
    });
    expect(alphaCheckbox.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(alphaCheckbox);
    expect(seenCalls).toEqual([["a"], ["a", "b"], ["b"]]);
  });

  it("supports sort labels, direction, omitDirection, and onClear in ResourceSortMenu", () => {
    const onChange = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      <ResourceSortMenu
        value={null}
        direction="asc"
        placeholderLabel="Default"
        options={[
          { id: "name", label: "Name" },
          { id: "manual", label: "Manual", omitDirection: true },
          { id: "locked", label: "Locked", disabled: true },
        ]}
        onChange={onChange}
        onClear={onClear}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Sort: Default" });
    openRadixMenu(trigger);
    expect(
      screen
        .getByRole("menuitemradio", { name: "Default" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Name" }));
    expect(onChange).toHaveBeenCalledWith("name");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Locked" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });

    rerender(
      <ResourceSortMenu
        value="name"
        direction="desc"
        placeholderLabel="Default"
        options={[
          { id: "name", label: "Name" },
          { id: "manual", label: "Manual", omitDirection: true },
        ]}
        onChange={onChange}
        onClear={onClear}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Sort: Name, descending" }),
    ).toBeTruthy();

    rerender(
      <ResourceSortMenu
        value="manual"
        direction="desc"
        options={[
          { id: "name", label: "Name" },
          { id: "manual", label: "Manual", omitDirection: true },
        ]}
        onChange={onChange}
        onClear={onClear}
      />,
    );
    const manualTrigger = screen.getByRole("button", { name: "Sort: Manual" });
    openRadixMenu(manualTrigger);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Sort" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("fires bare create, menu actions, and grouped template prompts in ResourceCreateButton", () => {
    const onCreate = vi.fn();
    const onImport = vi.fn();

    render(
      <ResourceCreateButton
        label="New skill"
        templates={[
          { label: "Fallback", description: "Unused", prompt: "fallback" },
        ]}
        menuActions={[
          { label: "Import from disk", icon: "Folder", onSelect: onImport },
        ]}
        templateGroups={[
          {
            label: "Examples",
            templates: [
              {
                label: "PR review",
                description: "Reviews PRs",
                prompt: "Create PR review skill",
                icon: "GitPullRequest",
              },
            ],
          },
          {
            label: "Capabilities",
            templates: [
              {
                label: "CLI tool",
                description: "Adds CLI",
                prompt: "Create CLI skill",
              },
            ],
          },
        ]}
        onCreate={onCreate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "New skill" }));
    expect(onCreate).toHaveBeenCalledWith();

    openRadixMenu(screen.getByRole("button", { name: "New skill options" }));
    expect(screen.getAllByRole("separator")).toHaveLength(2);
    fireEvent.click(screen.getByRole("menuitem", { name: "Import from disk" }));
    expect(onImport).toHaveBeenCalledTimes(1);

    openRadixMenu(screen.getByRole("button", { name: "New skill options" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "PR review: Reviews PRs" }),
    );
    expect(onCreate).toHaveBeenCalledWith("Create PR review skill");
  });
});
