import type { HostDaemonRpcCommand } from "@cloudroom/host-daemon-contract";

export function hostCommandMayWake(command: HostDaemonRpcCommand): boolean {
  switch (command.type) {
    case "environment.hook.run":
      return command.kind !== "teardown";

    case "thread.rewind.discard":
    case "thread.stop":
    case "thread.storage.delete":
    case "thread.goal.clear":
    case "thread.goal.set":
    case "thread.plan.cancel":
    case "thread.rename":
    case "thread.archive":
    case "thread.processes.stop":
    case "thread.unarchive":
    case "interactive.resolve":
    case "environment.attach.cancel":
    case "desktop.browser.close_tab":
    case "desktop.browser.release_control":
    case "environment.hook.cancel":
    case "plugin.host.cancel":
    case "plugin.host.dispose":
    case "terminal.list":
    case "terminal.open":
    case "terminal.read":
      return false;

    case "thread.rewind.prepare":
    case "thread.start":
    case "turn.submit":
    case "thread.teleport":
    case "environment.attach":
    case "project.clone":
    case "workspace.commit":
    case "workspace.pull_request_action":
    case "desktop.browser.list_instances":
    case "desktop.browser.list_tabs":
    case "desktop.browser.create_tab":
    case "desktop.browser.reveal_tab":
    case "desktop.browser.capture_tab":
    case "desktop.browser.acquire_control":
    case "desktop.browser.open_connection":
    case "desktop.browser.list_import_sources":
    case "desktop.browser.import_cookies":
    case "host.list_files":
    case "host.list_paths":
    case "host.mkdir":
    case "host.run_script":
    case "claude.setup_token":
    case "host.move_path":
    case "host.remove_path":
    case "host.browse_directory":
    case "host.paths_exist":
    case "project.inspect":
    case "project.clone_default_path":
    case "host.pick_folder":
    case "plugin.host.call":
    case "connect-tunnel.ensure-identity":
    case "host.list_commands":
    case "host.list_skills":
    case "host.delete_skill":
    case "host.write_skill":
    case "host.install_global_skills":
    case "host.global_skills_status":
    case "host.inspect_git_source":
    case "host.list_branch_options":
    case "host.real_folder":
    case "host.file_metadata":
    case "host.read_file":
    case "host.read_file_relative":
    case "host.write_file":
    case "provider.list_models":
    case "provider.health":
    case "provider.installation.status":
    case "provider.installation.run":
    case "provider.usage":
    case "workspace.status":
    case "workspace.diff":
    case "workspace.diffFiles":
    case "workspace.diffPatch":
    case "workspace.pull_request":
      return true;

    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}
