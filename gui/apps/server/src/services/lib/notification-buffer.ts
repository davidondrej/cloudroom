import type { DbNotifier } from "@cloudroom/db";
import type {
  EnvironmentChangeKind,
  HostChangeKind,
  ProjectChangeKind,
  SystemChangeKind,
  ThreadChangeKind,
  ThreadChangeMetadata,
} from "@cloudroom/domain";

type QueuedCall =
  | readonly ["notifyThread", string, ThreadChangeKind[], ThreadChangeMetadata?]
  | readonly ["notifyProject", string, ProjectChangeKind[]]
  | readonly ["notifyEnvironment", string, EnvironmentChangeKind[]]
  | readonly ["notifyHost", string, HostChangeKind[]]
  | readonly ["notifySystem", SystemChangeKind[]];

export class NotificationBuffer implements DbNotifier {
  private readonly queue: QueuedCall[] = [];

  notifyThread(
    threadId: string,
    changes: ThreadChangeKind[],
    metadata?: ThreadChangeMetadata,
  ): void {
    this.queue.push(["notifyThread", threadId, [...changes], metadata]);
  }

  notifyProject(projectId: string, changes: ProjectChangeKind[]): void {
    this.queue.push(["notifyProject", projectId, [...changes]]);
  }

  notifyEnvironment(
    environmentId: string,
    changes: EnvironmentChangeKind[],
  ): void {
    this.queue.push(["notifyEnvironment", environmentId, [...changes]]);
  }

  notifyHost(hostId: string, changes: HostChangeKind[]): void {
    this.queue.push(["notifyHost", hostId, [...changes]]);
  }

  notifySystem(changes: SystemChangeKind[]): void {
    this.queue.push(["notifySystem", [...changes]]);
  }

  flushInto(notifier: DbNotifier): void {
    for (const entry of this.queue) {
      switch (entry[0]) {
        case "notifyThread":
          notifier.notifyThread(entry[1], [...entry[2]], entry[3]);
          break;
        case "notifyProject":
          notifier.notifyProject(entry[1], [...entry[2]]);
          break;
        case "notifyEnvironment":
          notifier.notifyEnvironment(entry[1], [...entry[2]]);
          break;
        case "notifyHost":
          notifier.notifyHost(entry[1], [...entry[2]]);
          break;
        case "notifySystem":
          notifier.notifySystem([...entry[1]]);
          break;
      }
    }
  }
}
