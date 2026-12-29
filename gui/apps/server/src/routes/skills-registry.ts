import {
  teamSkillAddSchema,
  teamSkillNameSchema,
  teamSkillShareSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { assertUserClick } from "../human-click.js";
import {
  findMalware,
  removeFakeSkills,
} from "../services/skills/skill-safety.js";
import {
  addTeamSkill,
  readTeamSkill,
  shareTeamSkill,
  stopTeamSkill,
  teamSkills,
} from "../services/skills/team-skills.js";
import type { AppDeps } from "../types.js";
import { SkillsRegistryController } from "./skills-registry/handlers.js";

export function registerSkillsRegistryRoutes(app: Hono, deps: AppDeps): void {
  const controller = new SkillsRegistryController(deps);

  app.get("/skills-registry", (c) => controller.list(c));
  app.get("/skills-registry/entry", (c) => controller.lookupSingle(c));
  app.post("/skills-registry/entries", (c) => controller.lookupBatch(c));
  app.get("/skills-registry/repository-stars", (c) =>
    controller.repositoryStars(c),
  );
  app.get("/skills-registry/detail", (c) => controller.detail(c));
  app.post("/skills-registry/install", (c) => controller.install(c));
  app.get("/skills-registry/malware", async (c) =>
    c.json(await findMalware(deps)),
  );
  app.post("/skills-registry/malware/remove", async (c) => {
    await removeFakeSkills(deps);
    return c.json(await findMalware(deps));
  });

  // Team skills (docs/scopes/organizations.md#team-skills). Agents may share the user's own; adding a teammate's takes
  // the user's click, as it puts someone else's words in front of every agent here.
  app.get("/team-skills", (c) => c.json(teamSkills(deps)));
  app.get("/team-skills/text", async (c) =>
    c.json(
      await readTeamSkill(
        deps,
        teamSkillNameSchema.parse({ name: c.req.query("name") }).name,
      ),
    ),
  );
  app.post("/team-skills/share", async (c) =>
    c.json(
      await shareTeamSkill(deps, teamSkillShareSchema.parse(await c.req.json())),
    ),
  );
  app.post("/team-skills/stop", async (c) =>
    c.json(
      await stopTeamSkill(
        deps,
        teamSkillNameSchema.parse(await c.req.json()).name,
      ),
    ),
  );
  app.post("/team-skills/add", async (c) => {
    assertUserClick(deps, c);
    const { name, hash } = teamSkillAddSchema.parse(await c.req.json());
    return c.json(await addTeamSkill(deps, name, hash));
  });
}
