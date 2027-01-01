import { useEffect } from "react";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useLocation } from "react-router";
import {
  isTeamSkillWaiting,
  useTeamSkills,
} from "@/hooks/queries/skills-queries";
import { isSkillsRoutePath } from "@/lib/links/routes";
import { createLocalStorageSyncStorage } from "@/lib/settings/storage";
import { SIDEBAR_SUCCESS_STATUS_DOT_CLASS } from "../sidebarRowClasses";

const seenAtom = atomWithStorage(
  "cloudroom.teamSkills.seen",
  "",
  createLocalStorageSyncStorage<string>({
    parse: (value) => value ?? "",
    serialize: String,
  }),
  { getOnInit: true },
);

/** On Skills in the sidebar while something new waits. Opening Skills clears it. */
export function TeamSkillsDot() {
  const waiting = useTeamSkills().skills.filter(isTeamSkillWaiting);
  const open = isSkillsRoutePath(useLocation().pathname);
  const [seen, setSeen] = useAtom(seenAtom);
  const keys = waiting.map((skill) => `${skill.name}@${skill.hash}`);
  const all = keys.join(" ");
  const known = seen.split(" ");
  const fresh = keys.some((key) => !known.includes(key));
  useEffect(() => {
    if (open && fresh) setSeen(all);
  }, [open, fresh, all, setSeen]);
  if (open || !fresh) return null;
  return (
    <span className="mr-1.5 ml-auto flex size-4 shrink-0 items-center justify-center">
      <span
        className={SIDEBAR_SUCCESS_STATUS_DOT_CLASS}
        aria-label="A teammate shared a skill"
      />
    </span>
  );
}
