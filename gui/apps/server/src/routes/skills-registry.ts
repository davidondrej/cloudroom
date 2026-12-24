import type { Hono } from "hono";
import {
  findMalware,
  removeFakeSkills,
} from "../services/skills/skill-safety.js";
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
}
