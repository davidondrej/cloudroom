import { createHash } from "node:crypto";

/** Best-effort accident prevention for catastrophic shell commands, not a sandbox. Never block logins or credential copies.
 * `windows`, when given, checks the same text the rules read (Git Bash's rules in command-guard-windows.ts). */
export function checkCommand(command, windows) {
  if (typeof command !== "string") throw new Error("Invalid shell command");
  // Harmless prefixes before the command, each eating its own spaces: an assignment, a wrapper with its flags,
  // `sh -c '`, or `room-cli local|mac run` with the flags Core takes (core/src/mac/mod.rs). A flag's value never
  // starts another prefix, so each command has one reading and checks stay linear.
  const word = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()'"]+)`;
  const path = String.raw`(?:[^\s;&|()'"]*/)?`;
  const wrapper = String.raw`(?:sudo|doas|command|builtin|exec|env|nohup|setpriv|time|nice|timeout|stdbuf|ionice|xargs|watch|then|do|else)`;
  const [shell, cli] = [String.raw`(?:ba|da|k|z)?sh`, String.raw`(?:room-cli|cloudroom)`];
  const value = String.raw`[^\S\n]+(?![-\d]|\w+=|${path}(?:${wrapper}|${shell}|${cli})(?=\s))${word}`;
  const prefix = String.raw`(?:\w+=${word}?[^\S\n]+` +
    String.raw`|${path}${wrapper}(?:[^\S\n]+(?:-(?![vV](?:\s|$))[^\s;&|()'"]*(?:${value})?|\d[\w.]*))*[^\S\n]+` +
    String.raw`|${path}${shell}(?:[^\S\n]+-[a-zA-Z]+)*[^\S\n]+['"][^\S\n]*` +
    String.raw`|${path}${cli}[^\S\n]+(?:local|mac)[^\S\n]+run(?:[^\S\n]+(?:--cwd[^\S\n]+${word}|--stdin|--write))*(?:[^\S\n]+--)?[^\S\n]+(?:['"][^\S\n]*)?)`;
  const start = String.raw`(?:^|[;&|()\n])[^\S\n]*${prefix}*(?:/(?:[^\s/]+/)*|)(?:`;
  const end = String.raw`)(?=\s|$)`;
  const home = String.raw`(?:/+(?:\*)?|~/?(?:\*)?|\$(?:HOME|\{HOME\})/?(?:\*)?|/(?:Users|home)(?:/[^/\s"']+)?/?(?:\*)?|/root/?(?:\*)?)`;
  const rules = [
    ["deleting the root or a home directory", new RegExp(start + String.raw`rm` + end + String.raw`[^;&|\n]*\s+["']?` + home + String.raw`["']*(?=\s|[;&|)]|$)`, "m")],
    ["disabling root-deletion protection", new RegExp(start + String.raw`rm` + end + String.raw`[^;&|\n]*--no-preserve-root`, "m")],
    ["formatting a disk", new RegExp(start + String.raw`(?:mkfs(?:\.[\w]+)?|mke2fs)` + end, "m")],
    ["erasing or repartitioning a disk", new RegExp(start + String.raw`diskutil` + end + String.raw`\s+(?:erase\w*|partitionDisk|zeroDisk|secureErase|apfs\s+(?:delete|erase)\w*)\b`, "m")],
    ["writing directly to a disk", new RegExp(start + String.raw`dd` + end + String.raw`[^;&|\n]*\bof=["']?/dev/(?:r?disk|sd[a-z]|xvd[a-z]|nvme|vd[a-z]|hd[a-z]|mmcblk[0-9]+)`, "m")],
    ["writing directly to a disk", />\s*["']?\/dev\/(?:r?disk|sd[a-z]|xvd[a-z]|nvme|vd[a-z]|hd[a-z]|mmcblk[0-9]+)/m],
    ["deleting a hosted repository", new RegExp(start + String.raw`gh` + end + String.raw`\s+repo\s+delete(?=\s|$)`, "m")],
    ["starting a fork bomb", /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/m],
  ];
  // The rules read `text`: the command with text no shell runs as code turned to spaces, so a match keeps its place
  // (#302). That is comments, quoted heredoc bodies (<<'EOF') and ; & | ( ) < > or line breaks in quotes. Text is only
  // blanked and a rule must match the raw command too, so nothing is blocked that the raw command would not block. A
  // call with a word that runs text as shell code outside quotes and heredoc bodies (bash, ssh, eval, `| sh`, a script
  // run by path or `source`), or with syntax this pass can't follow, keeps the raw command. All in here for
  // codexHookSource().
  const scan = command.split(""), code = command.split(""), stack = [], heredocs = [];
  let open = false, escaped = false;
  for (let at = 0; at < command.length && !open; at++) {
    const char = command[at], top = stack.at(-1), sub = command.startsWith("$(", at), prevEscaped = escaped;
    escaped = false;
    if (top?.close === '"' && char !== '"' && char !== "`" && !sub) {
      // Inside double quotes. `code` loses the text, an escape and its character included.
      code[at] = " ";
      if (char === "\\" && at + 1 < command.length) code[++at] = " ";
    } else if (char === "\\") {
      // After a continuation, # may start a comment whose final backslash cannot join another line.
      if (command.startsWith("\n#", at + 1)) open = true;
      at++;
      escaped = true;
    } else if (char === '"' && top?.close === '"') {
      // A string with no $( ) or backtick in it is only text.
      stack.pop();
      if (!top.sub) for (let i = top.start; i < at; i++) if (/[;&|()<>\n]/.test(command[i])) scan[i] = " ";
    } else if (char === '"') {
      stack.push({ close: char, start: at, sub: false });
    } else if (char === "`") {
      // Backticks run code whose end this pass doesn't follow.
      open = true;
    } else if (sub || char === "(") {
      if (top) top.sub = true;
      stack.push({ close: ")", math: command[at + (sub ? 2 : 1)] === "(" || top?.math });
      if (sub) at++;
    } else if (char === ")") {
      if (top?.close === ")") stack.pop();
    } else if (char === "'") {
      const quote = !prevEscaped && command[at - 1] === "$" ? /'(?:\\[\s\S]|[^\\'])*'/y : /'[^']*'/y;
      quote.lastIndex = at;
      if (!quote.exec(command)) open = true;
      for (let i = at; i < quote.lastIndex; i++) [code[i], scan[i]] = [" ", /[;&|()<>\n]/.test(command[i]) ? " " : command[i]];
      at = Math.max(at, quote.lastIndex - 1);
    } else if (!prevEscaped && char === "#" && /^[\s;&|()]?$/.test(command[at - 1] ?? "")) {
      const end = command.indexOf("\n", at) < 0 ? command.length : command.indexOf("\n", at);
      code.fill(" ", at, end);
      scan.fill(" ", at, end);
      at = end - 1;
    } else if (command.startsWith("<<<", at)) {
      at += 2;
    } else if (command.startsWith("<<", at) && !top?.math) {
      const opener = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\\\n]*"|\\.|[^\s;&|()<>'"\\`])+)/y;
      opener.lastIndex = at;
      const found = opener.exec(command);
      if (found) heredocs.push([found[2].replace(/'([^'\n]*)'|"([^"\\\n]*)"|\\(.)/g, (_, s, d, e) => s ?? d ?? e), /['"\\]/.test(found[2]), found[1]]);
      if (found) code.fill(" ", opener.lastIndex - found[2].length, opener.lastIndex);
      at = found ? opener.lastIndex - 1 : at + 1;
    } else if (char === "\n" && heredocs.length) {
      // Bodies start on the next line, one after another. Bash also ends one inside $( ) at a line like `EOF)`.
      let from = at + 1;
      for (const [index, [delimiter, quoted, tabs]] of heredocs.entries()) {
        let [line, close] = [from, -1];
        while (close < 0 && line < command.length) {
          const stop = command.indexOf("\n", line) < 0 ? command.length : command.indexOf("\n", line);
          const body = command.slice(line, stop).replace(tabs ? /^\t*/ : /^/, "");
          const rest = body.startsWith(delimiter) ? body.slice(delimiter.length) : null;
          if (rest === "" || rest === "\r" || (stack.length && /^[ \t]*\)/.test(rest ?? ""))) close = stop - rest.length;
          else line = stop + 1;
        }
        if (close < 0) {
          open = true;
          break;
        }
        scan.fill(" ", quoted ? from : line, close);
        code.fill(" ", from, close);
        from = index < heredocs.length - 1 ? (command.indexOf("\n", close) + 1 || command.length) : close;
      }
      heredocs.length = 0;
      at = from - 1;
    }
  }
  // Words that run text as shell code, however attached (`bash<<'EOF'`, `|sh`, `cmd.exe`), and `case`, whose ) this
  // pass can't follow, but not a glob (`ls /bin/*sh`) or the file type, language or glob a search tool's statement
  // picks files with (`rg -t sh`, `fd -e sh`, `bat -l bash`, `grep --include=*.sh`), also by path or over lines. `runs`:
  // Git's and script's forms that run a quoted command (`git -C dir rebase -ix '…'`, `script -qc '…'`). Then a command
  // run by path, by `source` or `.`, from a variable, or a quoted shell. A known tool by path runs like one by name,
  // unless its folder is . or .. or the call names that file again, as when it writes it. So does a file sourced by its
  // own name, not under dev/ or proc/, unless the call names it again anywhere, even in quotes. `test -x FILE` and
  // `[ -f FILE ]` only look, so they don't count. A quoted path crosses no ; & | ( ) < >, so the quote that closes
  // `"$(date)"` can't hide `; ./s.sh` in one. Over 20 sourced files keep the raw command too, so checks stay fast.
  // On Windows, a call that names a batch file, which cmd runs (`start x.cmd`), keeps only the exceptions from before
  // #302 (`fresh`). A name inside quoted text or a heredoc body counts only right before a quote (`"x.cmd"`), not in
  // a message like 'Fix build.bat; …'.
  const fresh = !windows || ![...command.matchAll(/\.(?:bat|cmd)(?![\w.-])/gi)].some(found => code[found.index] !== " " || /["']/.test(command[found.index + 4] ?? ""));
  const shells = String.raw`(?:(?:ba|da|k|z|fi|tc|c|a|mk)?sh|ssh|su|eval|trap|watch|xargs|parallel|flock|runuser|busybox|tmux|screen|cmd|powershell|pwsh|wsl|iex|invoke-expression|invoke-command|diskpart|case)`;
  const reader = new RegExp(String.raw`(?:^|[^\w.${fresh ? "*?" : ""}-])${shells}(?:\.exe)?(?![\w./-])|(?:sudo|doas)\s+-[a-zA-Z]*[is](?![\w-])|${cli}(?:\s+[\w-]+)?\s+(?:run|exec)(?![\w.-])|\$\{?(?:SHELL|BASH)(?!\w)`, "i");
  const runs = new RegExp(String.raw`(?<![\w.-])git(?:\.exe)?(?:[^\S\n]+(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))[^\S\n]+(?!-)${word}|[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+(?:rebase(?:[^\S\n]+(?!rebase\s)[^\s;&|()<>]+)*?[^\S\n]+(?:-[a-zA-Z]*x|--exec)(?![^\s=])|bisect[^\S\n]+run|submodule(?:[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+foreach|filter-branch)(?![\w.-])|(?:^|[;&|()\n])[^\S\n]*${prefix}*${path}script(?:[^\S\n]+(?!script\s)[^\s;&|()<>]+)*?[^\S\n]+(?:-[a-zA-Z]*c|--command)(?![^\s=])`, "m");
  const searcher = String.raw`(?:rg|[efz]?grep|ast-grep|ag|ack|fd|fdfind|bat|batcat)`;
  const search = new RegExp(String.raw`(?:^|[;&|()\n])[^\S\n]*(?:${prefix}|(?:if|elif|while|until|!|\{)[^\S\n]+)*(?:${fresh ? path : ""}${searcher}|git(?:[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+grep)(?:\.exe)?(?![^\s;&|()<>])(?:\\\\|${fresh ? "" : "(?!)"}\\\n|[^;&|()\n])*`, "gm");
  const tool = String.raw`(?:python[\d.]*|pythonw|py|pip[\d.]*|pytest|uvx?|node|npx|npm|pnpm|yarn|bunx?|deno|tsx|tsc|vitest|jest|ruby|perl|php|java|go|cargo|git|gh${fresh ? "|" + searcher : ""})`;
  const run = new RegExp(String.raw`(?:^|[;&|()\n])[^\S\n]*(?:${prefix}|(?:if|elif|while|until|!|\{)[^\S\n]+)*(?:(?:"[^"\n;&|()<>]*|'[^'\n;&|()<>]*|(?!\w+=)[^\s;&|()<>'"]*)[^\s"'./\\][/\\](${tool})(?:\.exe)?["']?(?=[\s;&|()<>]|$)|${fresh ? "" : "(?!)"}(?:source|\.)[^\S\n]+["']?(?![\w./-]*\b(?:dev|proc)/)(?:[\w./-]*/)?([\w.-]+)["']?(?=[\s;&|()<>]|$)|["']?(?:\$|(?!\w+=)[^\s;&|()<>'"]*[/\\]|(?:source|\.|${shells})["']?(?![\w./-])))`, "gmi");
  let text = scan.join("");
  const looks = /(?:^|[;&|()\n])[^\S\n]*(?:(?:if|elif|while|until|!)[^\S\n]+)*(?:test|\[\[?)(?:[^\S\n]+!)?[^\S\n]+-[a-zA-Z]+[^\S\n]+(?:"[^"()\n]*"|'[^'\n]*'|[^\s;&|()<>'"]+)/gm;
  const [named, sourced] = [text, command.replace(/["'\\]/g, "")].map(string => fresh ? string.replace(looks, found => " ".repeat(found.length)) : string);
  // A search tool's file type is no shell, also on the line after a \ (`rg -t \` then `sh`), where no command starts
  // (after \\ one does, so the search reads \\ pairs first).
  // Named inner functions can add esbuild helpers that are missing from the standalone hook.
  const [typedText, typedCode] = [text, code.join("")].map(string =>
    string.replace(search, found => found.replace(new RegExp(String.raw`((?:^|\s)(?:-[${fresh ? "e" : ""}gltTs]|--(?:ext(?:ension)?|i?glob|include|exclude|lang(?:uage)?|shell|syntax|type(?:-not)?))(?:=|(?:[^\S\n]|\\\n)+))(?!-)[^\s;&|()<>]+`, "g"), (all, flag) => flag.padEnd(all.length)).replace(/(?<!\\)((?:\\\\)*)\\\n/g, "$1\\ ")));
  const tools = [...typedText.matchAll(run)].map(found => found[2] === undefined ? found[1]?.toLowerCase() ?? "" : "\0" + found[2].replace(/(?<=.)\.[^.]*$/, ""));
  if (open || stack.length || heredocs.length || runs.test(code.join("")) ||
    reader.test(typedCode) ||
    new Set(tools.filter(name => name[0] === "\0")).size > 20 || [...new Set(tools)].some(name => !name || ((name[0] === "\0" ? sourced.match(new RegExp(String.raw`(?<![\w-])${name.slice(1).replaceAll(".", "\\.")}(?![\w-])`, "gi")) : named.match(new RegExp(String.raw`(?:[/\\]|>[^\S\n]*["']?)${name.replaceAll(".", "\\.")}(?:\.\w+)?(?![\w./\\-])`, "gi")))?.length ?? Infinity) > tools.filter(other => other === name).length)) text = command;
  for (const [reason, pattern] of rules) {
    const found = pattern.exec(text);
    if (found && (text === command || pattern.test(command))) {
      const matched = command.slice(found.index, found.index + found[0].length).replace(/^[\s;&|()]+/, "").replace(/\s+/g, " ").slice(0, 80);
      return `Blocked by Cloudroom Command Guard: ${reason}. It matched ${JSON.stringify(matched)}. Do not retry or work around this block. Explain it to the user. The user can disable Cloudroom Command Guard in Settings for a new session; personal guards remain separate.`;
    }
  }
  const reason = windows ? windows(text) : null;
  return reason && text !== command && !windows(command) ? null : reason;
}

export function codexHookSource() {
  return `import { readFileSync } from "node:fs";
const inspectCloudroomCommand = (${checkCommand.toString()});
let reason;
try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  reason = inspectCloudroomCommand(input.tool_input.command);
} catch {}
if (reason) console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:reason}}));
`;
}

export function codexGuardConfig(command) {
  // On a busy Windows machine, starting PowerShell plus the app as Node alone can pass 10s.
  // A timed-out guard only warns and lets the command run, so give Windows more room.
  const timeout = process.platform === "win32" ? 30 : 10;
  const hook = { async: false, command, timeout, type: "command" };
  const identity = { event_name: "pre_tool_use", hooks: [hook], matcher: "Bash" };
  const hash = "sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  // Codex uses a fixed synthetic root (C:\ on Windows, / on Unix), regardless of cwd.
  const path = process.platform === "win32"
    ? String.raw`C:\<session-flags>\config.toml`
    : "/<session-flags>/config.toml";
  return {
    "hooks.PreToolUse": [{ matcher: "Bash", hooks: [hook] }],
    "hooks.state": {
      [`${path}:pre_tool_use:0:0`]: {
        enabled: true,
        trusted_hash: hash,
      },
    },
  };
}

export function commandGuardBlockReason(params) {
  if (params?.run?.status !== "blocked" || !Array.isArray(params.run.entries)) return null;
  const reasons = params.run.entries
    .map(entry => entry?.text)
    .filter(text => typeof text === "string" &&
      (text.startsWith("Blocked by Cloudroom Command Guard:") || text.startsWith("Cloudroom Command Guard ")));
  return reasons.length ? reasons.join("\n") : null;
}

export function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
