import { lazy } from "react";

export const LazyViewingMacBar = lazy(() =>
  import("@/components/settings/YourComputers").then((m) => ({
    default: m.ViewingMacBar,
  })),
);

export const LazySidebarUpdatesBadge = lazy(() =>
  import("../SidebarUpdatesBadge").then((m) => ({
    default: m.SidebarUpdatesBadge,
  })),
);

export const LazyMacAccessChip = lazy(() =>
  import("../MacAccessChip").then((m) => ({ default: m.MacAccessChip })),
);

export const LazyPlanCard = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({ default: m.PlanCard })),
);

export const LazyCloudQueueChip = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({
    default: m.CloudQueueChip,
  })),
);

export const LazyCloudCapacityChip = lazy(() =>
  import("@/components/CloudQueue").then((m) => ({
    default: m.CloudCapacityChip,
  })),
);

export const LazySidebarArchived = lazy(() =>
  import("../SidebarArchived").then((m) => ({ default: m.SidebarArchived })),
);

export const LazyGhostChats = lazy(() =>
  import("../GhostChats").then((m) => ({ default: m.GhostChats })),
);

export const LazyPluginThreadList = lazy(() =>
  import("../PluginThreadList").then((m) => ({ default: m.PluginThreadList })),
);
