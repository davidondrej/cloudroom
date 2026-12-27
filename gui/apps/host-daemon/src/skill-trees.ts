import type { HostDaemonSkillTree } from "@cloudroom/host-daemon-contract";

export type FetchSkillTree = (hash: string) => Promise<HostDaemonSkillTree>;
