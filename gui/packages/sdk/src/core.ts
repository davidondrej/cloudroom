import { createCloudroomArea, type CloudroomArea } from "./areas/cloudroom.js";
import { createPluginsArea, createSkillsArea, type PluginsArea, type SkillsArea } from "./areas/extensions.js";
import type { GuideArea } from "./areas/guide.js";
import {
  createDesktopBrowsersArea,
  createHostsArea,
  createProvidersArea,
  createStatusArea,
  createSystemArea,
  createThemeArea,
  type ExperimentalDesktopBrowsersArea,
  type HostsArea,
  type ProvidersArea,
  type StatusArea,
  type SystemArea,
  type ThemeArea,
} from "./areas/platform.js";
import { createThreadSectionsArea, createThreadsArea, type ThreadSectionsArea, type ThreadsArea } from "./areas/threads.js";
import {
  createEnvironmentsArea,
  createFilesArea,
  createProjectsArea,
  createTerminalsArea,
  type EnvironmentsArea,
  type FilesArea,
  type ProjectsArea,
  type TerminalsArea,
} from "./areas/workspace.js";
import type { RoomSdkContext, RoomSdkTransport } from "./http.js";
import { createRoomRealtimeClient, type RoomRealtime } from "./ws-realtime.js";

export type * from "./public-types.js";
export { createBuiltinPlanCommandTextInput } from "@cloudroom/domain";

export interface CreateRoomSdkArgs {
  context?: RoomSdkContext;
  transport: RoomSdkTransport;
}

export interface CreateRoomSdkWithGuideArgs extends CreateRoomSdkArgs {
  guide: GuideArea;
}

export interface RoomSdkAreas extends RoomRealtime {
  cloudroom: CloudroomArea;
  experimental_desktopBrowsers: ExperimentalDesktopBrowsersArea;
  environments: EnvironmentsArea;
  files: FilesArea;
  hosts: HostsArea;
  projects: ProjectsArea;
  plugins: PluginsArea;
  providers: ProvidersArea;
  skills: SkillsArea;
  status: StatusArea;
  system: SystemArea;
  terminals: TerminalsArea;
  theme: ThemeArea;
  threadSections: ThreadSectionsArea;
  threads: ThreadsArea;
}

export interface RoomSdk extends RoomSdkAreas {
  guide: GuideArea;
}

export function createRoomSdk(args: CreateRoomSdkWithGuideArgs): RoomSdk;
export function createRoomSdk(args: CreateRoomSdkArgs): RoomSdkAreas;
export function createRoomSdk(args: CreateRoomSdkArgs | CreateRoomSdkWithGuideArgs): RoomSdkAreas | RoomSdk {
  const areaCtx = { transport: args.transport };
  const realtime = createRoomRealtimeClient(areaCtx);
  const areas: RoomSdkAreas = {
    cloudroom: createCloudroomArea(areaCtx),
    experimental_desktopBrowsers: createDesktopBrowsersArea(areaCtx),
    environments: createEnvironmentsArea(areaCtx),
    files: createFilesArea(areaCtx),
    hosts: createHostsArea(areaCtx),
    subscribe: (subArgs) => realtime.subscribe(subArgs),
    projects: createProjectsArea(areaCtx),
    plugins: createPluginsArea(areaCtx),
    providers: createProvidersArea(areaCtx),
    skills: createSkillsArea(areaCtx),
    status: createStatusArea(areaCtx),
    system: createSystemArea(areaCtx),
    terminals: createTerminalsArea(areaCtx),
    theme: createThemeArea(areaCtx),
    threadSections: createThreadSectionsArea(areaCtx),
    threads: createThreadsArea(areaCtx),
  };
  return "guide" in args ? { ...areas, guide: args.guide } : areas;
}
