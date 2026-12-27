interface PluginPagePanelStateArgs {
  panelPath: string;
  paneId?: string;
  pluginId: string;
}

export function getPluginPagePanelStateId(
  args: PluginPagePanelStateArgs,
): string {
  const surface = args.paneId ?? "standalone";
  return `plugin-panel:${args.pluginId}:${args.panelPath}:${surface}`;
}
