import {
  ResourceCreateButton,
  type ResourceCreateTemplate,
} from "@cloudroom/shared-ui/resource-list";
import { CREATE_SKILL_PROMPT } from "@cloudroom/client-core";

const SKILL_EXAMPLES: readonly ResourceCreateTemplate[] = (
  [
    {
      label: "PR review",
      icon: "GitPullRequest",
      description:
        "reviews a GitHub PR, checks changed files, runs focused tests, and returns blocking findings first",
    },
    {
      label: "Release notes",
      icon: "FileText",
      description:
        "turns merged PRs into concise customer-facing release notes with links and risk notes",
    },
    {
      label: "Incident debug",
      icon: "Bug",
      description:
        "collects logs, recent deploys, and failing checks before proposing the smallest fix",
    },
  ] as const
).map((example) => ({
  ...example,
  prompt: `${CREATE_SKILL_PROMPT}${example.description}.`,
}));

export function CreateWithTemplatesButton({
  label,
  onCreate,
}: {
  label: string;
  onCreate: (prompt?: string) => void;
}) {
  return (
    <ResourceCreateButton
      label={label}
      templates={SKILL_EXAMPLES}
      onCreate={onCreate}
    />
  );
}
