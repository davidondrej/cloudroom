import type { SkillSummary } from "@cloudroom/server-contract";
import { RESOURCE_GRID_PAGE_SIZE } from "@cloudroom/shared-ui/resource-pagination";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchRegistryRepositoryStars,
  fetchRegistrySkillDetail,
  fetchRegistrySkillEntry,
  fetchRegistrySkills,
  formatInstallCount,
  formatRegistrySource,
  isRegistrySkillAdded,
  REGISTRY_PAGE_SIZE,
  registryRepositoryKey,
  resolveInstalledRegistrySkill,
} from "./skills-registry";
import type { RegistrySkill } from "./skills-registry";

const registrySkill: RegistrySkill = {
  id: "owner/repo/useful-skill",
  source: "owner/repo",
  skillId: "useful-skill",
  name: "Useful skill",
  installs: 1_234,
  stars: 56,
  installUrl: null,
  url: "https://skills.sh/owner/repo/useful-skill",
  topic: "Development",
  summary: "A useful skill.",
};

function installedSkill(overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    id: `skill_${"a".repeat(64)}`,
    name: "useful-skill",
    description: "A useful skill.",
    provider: null,
    scope: "room-user",
    pluginId: null,
    filePath: "/home/u/.bb/skills/useful-skill/SKILL.md",
    manageable: true,
    registrySkillId: registrySkill.id,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubJsonResponse(body: unknown, status = 200) {
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestPath(input: RequestInfo | URL): string {
  const url = new URL(String(input), "http://localhost");
  return `${url.pathname}${url.search}`;
}

describe("registry skill contracts", () => {
  it("uses the shared page and entry schemas at the HTTP boundary", async () => {
    const page = {
      skills: [registrySkill],
      pagination: { page: 0, perPage: 12, total: 1, hasMore: false },
      ranking: "all-time" as const,
    };
    const pageFetch = stubJsonResponse(page);
    await expect(fetchRegistrySkills({ query: "", page: 0 })).resolves.toEqual(
      page,
    );
    expect(requestPath(pageFetch.mock.calls[0]![0])).toBe(
      "/api/v1/skills-registry?page=0&perPage=12",
    );

    const entryFetch = stubJsonResponse({
      ...registrySkill,
      stars: undefined,
    });
    await expect(fetchRegistrySkillEntry(registrySkill.id)).rejects.toThrow(
      "stars",
    );
    expect(requestPath(entryFetch.mock.calls[0]![0])).toBe(
      "/api/v1/skills-registry/entry?id=owner%2Frepo%2Fuseful-skill",
    );
  });

  it("uses the shared detail schema at the HTTP boundary", async () => {
    const detail = {
      id: registrySkill.id,
      source: registrySkill.source,
      skillId: registrySkill.skillId,
      hash: null,
      files: [{ path: "SKILL.md", contents: "# Useful skill" }],
    };
    stubJsonResponse(detail);
    await expect(
      fetchRegistrySkillDetail({
        source: registrySkill.source,
        skillId: registrySkill.skillId,
      }),
    ).resolves.toEqual(detail);
  });

  it("loads repository stars through the shared schema", async () => {
    const starsFetch = stubJsonResponse({ stars: 27_053 });

    await expect(
      fetchRegistryRepositoryStars("github.com/owner/repo"),
    ).resolves.toBe(27_053);
    expect(requestPath(starsFetch.mock.calls[0]![0])).toBe(
      "/api/v1/skills-registry/repository-stars?source=github.com%2Fowner%2Frepo",
    );
  });
});

describe("registry skill matching", () => {
  it("matches only manageable bb-user skills with exact registry provenance", () => {
    const exactMatch = installedSkill();
    const candidates = [
      installedSkill({
        id: `skill_${"b".repeat(64)}`,
        registrySkillId: "other/repo/useful-skill",
      }),
      exactMatch,
    ];

    expect(resolveInstalledRegistrySkill(registrySkill, candidates)).toBe(
      exactMatch,
    );
    expect(
      resolveInstalledRegistrySkill(registrySkill, [
        installedSkill({ manageable: false }),
        installedSkill({ scope: "provider-user" }),
        installedSkill({ provider: "codex" }),
      ]),
    ).toBeNull();
  });
  it("treats matching user or built-in skills as added without matching a different registry entry", () => {
    expect(
      isRegistrySkillAdded(registrySkill, [
        installedSkill({
          scope: "provider-user",
          provider: "claude-code",
          registrySkillId: null,
        }),
      ]),
    ).toBe(true);
    expect(
      isRegistrySkillAdded(registrySkill, [
        installedSkill({
          scope: "room-builtin",
          manageable: false,
          registrySkillId: null,
        }),
      ]),
    ).toBe(true);
    expect(
      isRegistrySkillAdded(registrySkill, [
        installedSkill({ registrySkillId: "other/repo/useful-skill" }),
      ]),
    ).toBe(false);
  });
});

describe("registry skill formatting", () => {
  it("formats sources and compact install counts at the existing thresholds", () => {
    expect(formatRegistrySource("github.com/owner/repo")).toBe("owner/repo");
    expect(formatRegistrySource("owner/repo")).toBe("owner/repo");
    expect(registryRepositoryKey("https://github.com/Owner/Repo")).toBe(
      "owner/repo",
    );
    expect(registryRepositoryKey("github.com/OWNER/REPO")).toBe("owner/repo");
    expect(registryRepositoryKey("Owner/Repo")).toBe("owner/repo");
    expect(formatInstallCount(999)).toBe("999");
    expect(formatInstallCount(1_000)).toBe("1.0K");
    expect(formatInstallCount(1_250_000)).toBe("1.3M");
  });

  it("uses the shared resource grid page size", () => {
    expect(REGISTRY_PAGE_SIZE).toBe(RESOURCE_GRID_PAGE_SIZE);
  });
});
