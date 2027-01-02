/// The same layout as the Local CLI's help (ADR 20261110-235800).
#[cfg(unix)]
const HELP: &str = "Usage: room-cli [command]

Cloudroom CLI in a Cloud thread: this thread, its children, and this sandbox

Commands:
  status        Show this thread and its children
  thread        Manage this thread and its child threads
  project       List projects you can start threads in
  provider      List the agents and models a child thread can use
  loop          Schedule work for this thread (alias: automation)
  wake          Set a timer or reminder: wakes this thread once with a prompt
  mac           Run commands and copy files on the user's computer
  secret        Ask the user for API keys
  snippets      Manage synced personal and Organization snippets
  director      Director commands (from the Director's own Cloud thread)
  files         Wait for the project's files
  preview       Show a web app through the user's browser
  computer-use  Control this sandbox's screen
  gpu           Rent a GPU box
  macos         Use a Mac for Xcode and the iOS Simulator
  deploy        Deploy a static or full-stack app to *.cloudroom.page
  app           Manage full-stack hosted apps
  storage       Upload and manage hosted app files
  decide        Ask questions about many files without reading them
  connectors    Discover and call authenticated Cloudroom Connectors (MCP)
  usage         Show the account's Cloud Credits
  feedback      Send Cloudroom a bug, friction, or idea

Add --help to any command. Other threads, projects, settings and plugins live in the Cloudroom app on the user's computer: see the room-cli skill.";

/// Windows has only the commands the app itself runs: its Git panel, files and talk bar (see lib.rs).
#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    match args.first().map(String::as_str) {
        Some("git") => std::process::exit(cloudroom::git::cli(&args[1..])),
        Some("fs") => std::process::exit(cloudroom::fs::cli(&args[1..])),
        Some("talk-key") => std::process::exit(cloudroom::talk_key::cli(&args[1..])),
        Some("--version") => println!("cloudroom {} ({})", cloudroom::VERSION, cloudroom::COMMIT),
        _ => {
            eprintln!(
                "On Windows, this build has only `cloudroom git`, `cloudroom fs` and `cloudroom talk-key`."
            );
            std::process::exit(2);
        }
    }
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `std::env::args()` panics on an argument that isn't UTF-8 (#705).
    let mut args = Vec::new();
    for (index, arg) in std::env::args_os().enumerate().skip(1) {
        match arg.into_string() {
            Ok(arg) => args.push(arg),
            Err(arg) => {
                eprintln!(
                    "Argument {index} isn't valid UTF-8: {}. Pass text; send bytes on stdin instead (room-cli mac run --stdin).",
                    arg.to_string_lossy()
                );
                std::process::exit(2);
            }
        }
    }
    if args.first().map(String::as_str) == Some("--version") {
        println!("cloudroom {} ({})", cloudroom::VERSION, cloudroom::COMMIT);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--features") {
        println!("{}", cloudroom::FEATURES.join("\n"));
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("git") {
        std::process::exit(cloudroom::git::cli(&args[1..]));
    }
    if args.first().map(String::as_str) == Some("fs") {
        std::process::exit(cloudroom::fs::cli(&args[1..]));
    }
    #[cfg(target_os = "macos")]
    if args.first().map(String::as_str) == Some("talk-key") {
        std::process::exit(cloudroom::talk_key::cli(&args[1..]));
    }
    if args.first().map(String::as_str) == Some("terminal") {
        std::process::exit(cloudroom::runtime::terminal::local_cli(&args[1..]));
    }
    if args.first().map(String::as_str) == Some("--compute-exec") {
        std::process::exit(cloudroom::compute::cli_exec(&args[1..]));
    }
    if args.first().map(String::as_str) == Some("--compute-file") {
        std::process::exit(cloudroom::compute::cli_file(&args[1..]));
    }
    // Agent commands exit quietly when `| head -c 100` closes stdout; the service and app modes keep the panic (#5697).
    let agent = args.first().is_some_and(|command| {
        command != "helper"
            && (!command.starts_with('-') || matches!(command.as_str(), "--help" | "-h"))
    });
    if agent {
        let panic = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if !closed_stdout(info.payload()) {
                panic(info);
            }
        }));
    }
    // Everything else runs on the async runtime; the short commands above, which the app runs often, skip its start.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    // The panic still unwinds, so temp files and child processes are cleaned up as on any panic.
    let ran =
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.block_on(run(args))));
    drop(runtime);
    match ran {
        Ok(result) => result,
        // 141 is the shell's code for a SIGPIPE exit.
        Err(payload) if agent && closed_stdout(&*payload) => std::process::exit(141),
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

/// `println!`'s panic once the reader is gone; EPIPE is 32 on Linux and macOS.
#[cfg(unix)]
fn closed_stdout(payload: &(dyn std::any::Any + Send)) -> bool {
    payload.downcast_ref::<String>().map(String::as_str)
        == Some("failed printing to stdout: Broken pipe (os error 32)")
}

#[cfg(unix)]
async fn run(args: Vec<String>) -> Result<(), Box<dyn std::error::Error>> {
    if args.first().map(String::as_str) == Some("helper") {
        if let Err(error) = cloudroom::helper::cli(&args[1..]).await {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("preview") {
        cloudroom::preview::cli(&args[1..]).await?;
        return Ok(());
    }
    // `local` is the new name of `mac`; both work forever (docs/adr/20261220-120000-room-cli-mac-becomes-local.md).
    if matches!(args.first().map(String::as_str), Some("local" | "mac")) {
        match cloudroom::mac::cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if args.first().map(String::as_str) == Some("secret") {
        match cloudroom::secrets::cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if args.first().map(String::as_str) == Some("snippets") {
        match cloudroom::session::snippets::cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if args.first().map(String::as_str) == Some("thread") {
        match cloudroom::session::thread::cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if matches!(
        args.first().map(String::as_str),
        Some("status" | "provider" | "project")
    ) {
        let result = match args[0].as_str() {
            "status" => cloudroom::session::info::status_cli(&args[1..]).await,
            "project" => cloudroom::session::info::project_cli(&args[1..]).await,
            _ => cloudroom::session::info::provider_cli(&args[1..]).await,
        };
        match result {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if matches!(
        args.first().map(String::as_str),
        Some("feedback" | "report")
    ) {
        match cloudroom::session::report::cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if args.first().map(String::as_str) == Some("usage") {
        match cloudroom::session::report::usage_cli(&args[1..]).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    if matches!(
        args.first().map(String::as_str),
        Some("automation" | "loop" | "wake" | "wait")
    ) {
        // `room-cli wake` and `room-cli wait` route through `automation::cli`.
        let rest = if matches!(args[0].as_str(), "wake" | "wait") {
            &args[..]
        } else {
            &args[1..]
        };
        match cloudroom::session::automation::cli(rest).await {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    let ran = match args.first().map(String::as_str) {
        Some("files") => Some(cloudroom::workspace::files::cli(&args[1..]).await),
        Some("computer-use") => Some(
            cloudroom::computer_use::cli(&args[1..])
                .await
                .map_err(|e| std::io::Error::other(e.to_string())),
        ),
        Some("director") => Some(cloudroom::session::director::cli(&args[1..]).await),
        Some("deepapi-consent") => Some(cloudroom::session::thread::consent_cli(&args[1..]).await),
        Some("gpu") => Some(cloudroom::gpu::cli(&args[1..]).await),
        Some("macos") => Some(cloudroom::gpu::cli(&args).await),
        Some("sandbox") => Some(cloudroom::sandbox::cli(&args[1..]).await),
        Some("app") => Some(cloudroom::hosting::cli_app(&args[1..]).await),
        Some("deploy") => Some(cloudroom::hosting::cli_deploy(&args[1..]).await),
        Some("storage") => Some(cloudroom::hosting::cli_storage(&args[1..]).await),
        Some("decide") => Some(cloudroom::decide::cli(&args[1..]).await),
        Some("connectors") => Some(cloudroom::connectors::cli(&args[1..]).await),
        _ => None,
    };
    match ran {
        Some(Ok(code)) => std::process::exit(code),
        Some(Err(error)) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
        None => {}
    }
    if args.first().map(String::as_str) == Some("--gpu-skill") {
        print!("{}", cloudroom::gpu::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--macos-skill") {
        print!("{}", cloudroom::gpu::MACOS_SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--hosting-skill") {
        print!("{}", cloudroom::hosting::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--director-scan-skill") {
        print!("{}", cloudroom::session::director::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--computer-use-skill") {
        print!("{}", cloudroom::computer_use::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--secrets-skill") {
        print!("{}", cloudroom::secrets::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--mac-skill") {
        print!("{}", cloudroom::mac::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--mac-skill-stub") {
        print!("{}", cloudroom::mac::SKILL_STUB);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--room-cli-skill") {
        print!("{}", cloudroom::mac::ROOM_CLI_SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--preview-skill") {
        print!("{}", cloudroom::preview::SKILL);
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--preview-authorized-keys") {
        if args.len() != 4 || args[3] != "cloudroom-preview" {
            return Err("invalid preview key lookup".into());
        }
        cloudroom::preview::authorized_keys(std::path::Path::new(&args[1]), args[2].parse()?)?;
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--cursor-driver") {
        let binary = args.get(1).ok_or("missing Cursor binary")?;
        cloudroom::runtime::cursor_print::run(binary)?;
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--clean-npm-cache") {
        let root = std::env::args_os().nth(2).ok_or("missing cache root")?;
        let groups = std::env::args_os()
            .nth(3)
            .ok_or("missing workload groups")?;
        cloudroom::workspace::storage::clean_npm_cache(
            std::path::Path::new(&root),
            std::path::Path::new(&groups),
        )?;
        return Ok(());
    }
    // The service starts without arguments; anything else is a mistyped agent command.
    if let Some(command) = args.first() {
        if matches!(command.as_str(), "--help" | "-h" | "help") {
            println!("{HELP}");
            return Ok(());
        }
        if cloudroom::session::info::LOCAL_ONLY.contains(&command.as_str()) {
            eprintln!("{}", cloudroom::session::info::on_computer(command));
        } else {
            eprintln!("Unknown command {command}.\n\n{HELP}");
        }
        std::process::exit(2);
    }
    cloudroom::serve(cloudroom::config::Config::from_env()?).await
}
