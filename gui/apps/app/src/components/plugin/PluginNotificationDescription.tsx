import type { ReactNode } from "react";
import { Link } from "react-router";
import { appToast } from "@/components/ui/app-toast";
import {
  getPluginConfigurationRoutePath,
  getPluginDetailRoutePath,
} from "@cloudroom/client-core";

interface PluginToastTarget {
  id: string;
  name: string | null;
}

type PluginDestinationView = "catalog" | "installed";
type ToastSeverity = "error" | "message" | "success";

function resolvePluginRoute(
  pluginId: string,
  destination: PluginDestinationView,
): string {
  return destination === "installed"
    ? getPluginConfigurationRoutePath({ pluginId })
    : getPluginDetailRoutePath({ pluginId });
}

export function pluginNotificationDescription(
  plugin: PluginToastTarget,
  view: PluginDestinationView,
  detail?: ReactNode,
): ReactNode {
  const route = resolvePluginRoute(plugin.id, view);
  return (
    <>
      <Link
        to={route}
        className="rounded-sm underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {plugin.name ?? plugin.id}
      </Link>
      {detail !== undefined ? <> — {detail}</> : null}
    </>
  );
}

function buildToastEmitter(severity: ToastSeverity) {
  return (
    heading: ReactNode,
    plugin: PluginToastTarget,
    view: PluginDestinationView,
    detail?: ReactNode,
  ) =>
    appToast[severity](heading, {
      description: pluginNotificationDescription(plugin, view, detail),
    });
}

export const pluginToast = {
  error: buildToastEmitter("error"),
  message: buildToastEmitter("message"),
  success: buildToastEmitter("success"),
};
