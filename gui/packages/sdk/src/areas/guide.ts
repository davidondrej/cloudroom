import { templateDefinitions, type TemplateId } from "@cloudroom/templates/generated";

export interface GuideRenderArgs {
  chapter?: string;
}

export interface GuideRenderResult {
  chapter?: string;
  content: string;
}

export interface GuideArea {
  render(args?: GuideRenderArgs): GuideRenderResult;
}

const CHAPTER_TEMPLATES: Record<string, TemplateId> = {
  threads: "roomGuideThreads",
  environments: "roomGuideEnvironments",
  "agent-configuration": "roomGuideAgentConfiguration",
  providers: "roomGuideProviders",
  projects: "roomGuideProjects",
  machines: "roomGuideMachines",
  terminals: "roomGuideTerminals",
  browser: "roomGuideBrowser",
  customization: "roomGuideCustomization",
  plugins: "roomGuidePlugins",
  automations: "roomGuideAutomations",
};

const TEMPLATE_TEXT = new Map(templateDefinitions.map((t) => [t.id, t.body]));

function loadTemplate(id: TemplateId): string {
  const text = TEMPLATE_TEXT.get(id);
  if (text === undefined) throw new Error(`Template '${id}' is unavailable.`);
  return text;
}

export function createGuideArea(): GuideArea {
  return {
    render({ chapter } = {}) {
      if (!chapter) return { content: loadTemplate("roomGuideOverview") };
      const templateId = CHAPTER_TEMPLATES[chapter];
      if (!templateId) {
        throw new Error(
          `Unknown guide chapter '${chapter}'. Available: ${Object.keys(CHAPTER_TEMPLATES).join(", ")}.`,
        );
      }
      return { chapter, content: loadTemplate(templateId) };
    },
  };
}
