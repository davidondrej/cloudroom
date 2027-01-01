import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { getSkillsRoutePath } from "@cloudroom/client-core";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { SkillSummary, TeamSkill } from "@cloudroom/server-contract";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@cloudroom/shared-ui/avatar";
import {
  ResourceBrowseCard,
  ResourceBrowseGrid,
  ResourceInstallControl,
  ResourceInstalledControl,
  ResourceListState,
  ResourceShelfSeeAllAction,
  ResourceSourceShelf,
  type ResourceOverflowMenuItem,
} from "@cloudroom/shared-ui/resource-list";
import { SkillDetailView } from "@/components/tools/SkillDetailView";
import { appToast } from "@/components/ui/app-toast";
import { invalidateProjectSkillsMutationQueries } from "@/hooks/cache-owners/skills-cache-effects";
import { teamSkillsQueryKey } from "@/hooks/queries/query-keys";
import {
  isTeamSkillWaiting,
  useTeamSkills,
} from "@/hooks/queries/skills-queries";
import { sdk } from "@/lib/net/sdk";
import { formatRelativeTime } from "@/lib/threads/time";

// Team skills (docs/scopes/organizations.md#team-skills): one line in a skill's menu, a small tag, a "From your team"
// row on Browse, and a dot in the sidebar (TeamSkillsDot.tsx). People without a team see none of it.
const ROW = 3;
const errorText = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^HTTP \d+: /, "")
    : "Try again.";

/** The tag next to a skill's name. */
export function teamSkillBadge(skills: readonly TeamSkill[], name: string) {
  const skill = skills.find((item) => item.name === name);
  if (skill?.mine) {
    return skill.problem
      ? { label: "Edit not shared", tooltip: skill.problem }
      : { label: "Team", tooltip: "You share this skill with your team" };
  }
  return skill && (skill.status === "added" || skill.status === "update")
    ? { label: `From ${skill.who}`, tooltip: `Shared by ${skill.email}` }
    : undefined;
}

/** The one line in a skill's own menu, or null when sharing it makes no sense. */
export function useTeamSkillMenuItem(
  skill: SkillSummary | null,
  files: readonly string[],
): ResourceOverflowMenuItem | null {
  const { inTeam, skills } = useTeamSkills();
  const queryClient = useQueryClient();
  if (
    !inTeam ||
    skill === null ||
    !["room-user", "provider-user", "shared-user"].includes(skill.scope)
  ) {
    return null;
  }
  const { id, name } = skill;
  const shared = skills.find((item) => item.name === name);
  if (shared && !shared.mine && shared.status !== "own") return null;
  const run = (change: Promise<unknown>, done: string, failed: string) =>
    void change.then(
      () => {
        void queryClient.invalidateQueries({ queryKey: teamSkillsQueryKey() });
        appToast.success(done);
      },
      (error: unknown) =>
        appToast.error(failed, {
          description: errorText(error),
        }),
    );
  if (shared?.mine) {
    return {
      label: "Stop sharing",
      icon: "UserRound",
      onSelect: () =>
        run(
          sdk.skills.team.stop({ name }),
          `Stopped sharing ${name}`,
          `Couldn't stop sharing ${name}`,
        ),
    };
  }
  const blocked = shared
    ? `${shared.who} already shares a skill called ${name}`
    : files.some((file) => file !== "SKILL.md")
      ? "Only one-file skills can be shared for now"
      : undefined;
  return {
    label: "Share with team",
    icon: "UserRoundPlus",
    disabled: blocked !== undefined,
    disabledReason: blocked,
    onSelect: () =>
      run(
        sdk.skills.team.share({ skillId: id }),
        `Shared ${name} with your team`,
        `Couldn't share ${name}`,
      ),
  };
}

/** Adds a teammate's skill or its newest text. `hash` is the text on screen. */
function useAddTeamSkill() {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState<string | null>(null);
  const add = async (skill: TeamSkill, hash: string) => {
    if (adding !== null) return;
    setAdding(skill.name);
    const update = skill.status === "update";
    try {
      const { cloudSkippedOwner } = await sdk.skills.team.add({
        name: skill.name,
        hash,
      });
      appToast.success(
        `${update ? "Updated" : "Added"} ${skill.name}`,
        cloudSkippedOwner
          ? {
              description: `On this computer only — Cloud skills sync from ${cloudSkippedOwner}.`,
            }
          : undefined,
      );
    } catch (error) {
      appToast.error(`Couldn't ${update ? "update" : "add"} ${skill.name}`, {
        description: errorText(error),
      });
    } finally {
      invalidateProjectSkillsMutationQueries({
        projectId: PERSONAL_PROJECT_ID,
        queryClient,
      });
      setAdding(null);
    }
  };
  return { add, adding };
}

function AddControl({
  skill,
  adding,
  onAdd,
}: {
  skill: TeamSkill;
  adding: boolean;
  onAdd: () => void;
}) {
  if (!isTeamSkillWaiting(skill)) {
    return (
      <ResourceInstalledControl
        label="Added"
        accessibleLabel={`${skill.name} is added`}
      />
    );
  }
  const update = skill.status === "update";
  return (
    <ResourceInstallControl
      accessibleLabel={`${update ? "Update" : "Add"} ${skill.name}`}
      label={update ? "Update" : "Add"}
      icon={update ? "Download" : "Plus"}
      pendingLabel={update ? "Updating" : "Adding"}
      pending={adding}
      presentation="label"
      className={
        update
          ? "min-w-0 px-2.5"
          : "min-w-0 border-primary bg-primary px-2.5 text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
      }
      onAction={onAdd}
    />
  );
}

/** Browse, above the Starter pack: only while a teammate's skill waits. */
export function TeamSkillsShelf() {
  const waiting = useTeamSkills().skills.filter(isTeamSkillWaiting);
  const { add, adding } = useAddTeamSkill();
  const navigate = useNavigate();
  const [all, setAll] = useState(false);
  if (waiting.length === 0) return null;
  return (
    <ResourceSourceShelf
      label={
        <span className="font-medium text-foreground">From your team</span>
      }
      browseAction={
        waiting.length > ROW && !all ? (
          <ResourceShelfSeeAllAction onClick={() => setAll(true)} />
        ) : undefined
      }
    >
      <ResourceBrowseGrid className="grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))]">
        {(all ? waiting : waiting.slice(0, ROW)).map((skill) => {
          const when = formatRelativeTime({
            timestamp: Date.parse(skill.at),
            now: Date.now(),
          });
          return (
            <ResourceBrowseCard
              key={skill.name}
              leading={
                <Avatar className="size-8 rounded-md border border-border bg-muted">
                  {skill.photo ? (
                    <AvatarImage
                      src={skill.photo}
                      alt=""
                      referrerPolicy="no-referrer"
                    />
                  ) : null}
                  <AvatarFallback
                    aria-hidden
                    className="rounded-[inherit] text-xs font-semibold text-subtle-foreground"
                  >
                    {skill.who.charAt(0).toLocaleUpperCase()}
                  </AvatarFallback>
                </Avatar>
              }
              leadingClassName="size-8"
              title={
                <span className="font-mono text-[13px] font-medium tracking-tight">
                  <span aria-hidden className="text-primary/80">
                    /
                  </span>
                  {skill.name}
                </span>
              }
              description={skill.description}
              byline={`${skill.who} · ${skill.status === "update" ? "changed " : ""}${when}`}
              openLabel={`Read ${skill.name}`}
              onOpen={() =>
                void navigate(
                  `${getSkillsRoutePath()}?${new URLSearchParams({ team: skill.name })}`,
                )
              }
              headerAction={
                <AddControl
                  skill={skill}
                  adding={adding === skill.name}
                  onAdd={() => void add(skill, skill.hash)}
                />
              }
            />
          );
        })}
      </ResourceBrowseGrid>
    </ResourceSourceShelf>
  );
}

/** A teammate's skill, to read before adding it. */
export function TeamSkillPage({ name }: { name: string }) {
  const skill = useTeamSkills().skills.find((item) => item.name === name);
  const { add, adding } = useAddTeamSkill();
  const text = useQuery({
    queryKey: ["team-skill-text", name, skill?.hash],
    queryFn: ({ signal }) => sdk.skills.team.text({ name, signal }),
    enabled: skill !== undefined,
    retry: false,
  });
  if (!skill) {
    return (
      <ResourceListState
        state="empty"
        message="Your team no longer shares this skill."
        layout="detail"
      />
    );
  }
  return (
    <SkillDetailView
      title={skill.name}
      titleBadge={{
        label: `From ${skill.who}`,
        tooltip: `Shared by ${skill.email}`,
      }}
      path={`${skill.email}/${skill.name}`}
      headerActions={
        text.data ? (
          <AddControl
            skill={skill}
            adding={adding === name}
            onAdd={() => void add(skill, text.data.hash)}
          />
        ) : undefined
      }
      files={["SKILL.md"]}
      selectedPath="SKILL.md"
      onSelectFile={() => {}}
      contentState={
        text.data
          ? { kind: "ready", content: text.data.content }
          : text.isError
            ? {
                kind: "error",
                message: errorText(text.error),
                onRetry: () => void text.refetch(),
              }
            : { kind: "loading" }
      }
    />
  );
}
