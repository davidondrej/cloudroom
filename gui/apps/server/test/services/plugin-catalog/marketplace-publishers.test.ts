import { describe, expect, it } from "vitest";
import {
  marketplacePublisherLabel,
  pluginPublisherLabel,
} from "../../../src/services/plugin-catalog/marketplace-publishers.js";
import { BUNDLED_CURATED_MARKETPLACE } from "../../../src/services/plugin-catalog/curated-marketplace.js";

function publisherLabels(
  marketplaces: Array<{ marketplaceName: string; displayName: string }>,
): Map<string, string> {
  return new Map(
    marketplaces.map((marketplace) => [
      marketplace.marketplaceName,
      marketplacePublisherLabel(marketplace),
    ]),
  );
}

describe("marketplace publisher labels", () => {
  it("names each marketplace by its own display name", () => {
    const labels = publisherLabels([
      { marketplaceName: "bb-community", displayName: "BB Community" },
      { marketplaceName: "acme", displayName: "Acme Plugins" },
    ]);

    expect(
      pluginPublisherLabel({
        sourceKind: "git",
        provenance: "catalog",
        catalogMarketplaceName: "bb-community",
        labels,
      }),
    ).toBe("BB Marketplace");
    expect(
      pluginPublisherLabel({
        sourceKind: "npm",
        provenance: "catalog",
        catalogMarketplaceName: "acme",
        labels,
      }),
    ).toBe("Acme Plugins");
  });

  it("refuses a reserved label to a marketplace that is not its publisher's", () => {
    const labels = publisherLabels([
      { marketplaceName: "acme", displayName: "BB Official" },
    ]);

    expect(
      pluginPublisherLabel({
        sourceKind: "git",
        provenance: "catalog",
        catalogMarketplaceName: "acme",
        labels,
      }),
    ).toBe("acme");
    for (const displayName of [
      "Bundled with bapX",
      "Cloudroom Official",
      "BB Official",
      "BB Community",
    ]) {
      expect(
        marketplacePublisherLabel({ marketplaceName: "acme", displayName }),
      ).toBe("acme");
    }
    expect(
      marketplacePublisherLabel({
        marketplaceName: "bb-community",
        displayName: "BB Community",
      }),
    ).toBe("BB Marketplace");
    for (const marketplaceName of ["acme", "bb-community"]) {
      expect(
        marketplacePublisherLabel({
          marketplaceName,
          displayName: "BB Marketplace",
        }),
      ).toBe(marketplaceName === "bb-community" ? "BB Marketplace" : "acme");
    }
  });

  it("keeps a store-installed bundled plugin on Bundled with bapX", () => {
    const labels = publisherLabels([
      { marketplaceName: "bb-community", displayName: "BB Community" },
    ]);

    expect(
      pluginPublisherLabel({
        sourceKind: "builtin",
        provenance: "catalog",
        catalogMarketplaceName: "bb-community",
        labels,
      }),
    ).toBe("Bundled with bapX");
  });

  it("badges bundled plugins Bundled with bapX and user installs not at all", () => {
    const labels = publisherLabels([]);

    expect(
      marketplacePublisherLabel({
        marketplaceName: "bb-official",
        displayName: "BB Official",
      }),
    ).toBe("Bundled with bapX");

    expect(
      pluginPublisherLabel({
        sourceKind: "builtin",
        provenance: "builtin",
        catalogMarketplaceName: null,
        labels,
      }),
    ).toBe("Bundled with bapX");
    expect(
      pluginPublisherLabel({
        sourceKind: "git",
        provenance: "direct",
        catalogMarketplaceName: null,
        labels,
      }),
    ).toBeNull();
  });

  it("does not reuse Bundled with bapX for the marketplace BB curates", () => {
    expect(BUNDLED_CURATED_MARKETPLACE.displayName).toBe("BB Marketplace");
  });
});
