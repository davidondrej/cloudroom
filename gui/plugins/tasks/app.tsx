import { definePluginApp } from "@cloudroom/plugin-sdk/app";
import {
  TaskDirectiveCard,
  TaskEmbedPanel,
  TasksAppShell,
  TasksNavigationPanel,
  TasksSidebarAccessory,
} from "./src/ui/shell.js";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "tasks",
    title: "Tasks",
    icon: "ListTodo",
    path: "tasks",
    component: TasksAppShell,
    experimental_sidebarAccessory: TasksSidebarAccessory,
    fixedTabs: [
      {
        panelId: "tasks",
        id: "navigation",
        title: "Navigation",
        icon: "ListView",
        component: TasksNavigationPanel,
        layout: "flush",
      },
    ],
  });
  app.slots.threadPanelAction({
    id: "task",
    title: "Task",
    icon: "ListTodo",
    component: TaskEmbedPanel,
  });
  app.slots.messageDirective({
    id: "task",
    component: TaskDirectiveCard,
  });
});
