/** Which shell a command is written for. Claude's Bash tool and Pi use Git Bash; Claude's PowerShell tool and Codex use PowerShell. */
export type WindowsShell = "bash" | "powershell";

/**
 * Command Guard on Windows, after the shared rules in core/src/runtime/command-guard.mjs, which only know macOS and
 * Linux paths. Like them it prevents accidents and is no sandbox: variables, pipelines and scripts pass.
 *
 * Most agents that wiped a Windows drive meant one folder: `cmd /c "rd /s /q \"D:\My app\dist\""`. PowerShell ends the
 * string at `\"`, so rd gets a lone `\`, the root of the drive.
 *
 * Embedded elsewhere with .toString(), so it uses nothing from outside and names no inner function (esbuild's
 * `keepNames` would add `__name(...)`). Keep `windows_wipe` in core/src/preview/client.py the same.
 *
 * `shared`, the shared rules, comes with PowerShell (#302). Both then read `text`: the command with comments,
 * here-strings and quoted text turned to spaces, so a match keeps its place. A string that may hold a path keeps its
 * text but loses ; & | ( ) < > and line breaks. A call that could run text as code keeps the raw command: a shell (not
 * a file like docs\powershell.md), iex, Start-Process, Git's runners (`git -C dir rebase -x '…'`), .Run( ), & or .
 * before a string or variable, a script by path, $( ) in a string, or anything left open. Text is only blanked and a
 * block needs the raw command to block too, so nothing new is blocked.
 */
export function checkWindowsCommand(
  command: string,
  shell: WindowsShell,
  shared?: (command: string) => string | null,
): string | null {
  if (shell === "powershell" && shared) {
    const token =
      /`[\s\S]|(?<![^\s;|&(){}])<#|(?<![^\s;|&(){}])#[^\n]*|@(['"])[ \t]*\r?\n|'(?:''|[^'])*'|"(?:`[\s\S]|""|[^"`])*"|['"]/g;
    let text = "";
    let raw = false;
    for (let from = 0, found; !raw; from = token.lastIndex) {
      found = token.exec(command);
      text += command.slice(from, found?.index);
      if (!found) break;
      let part = found[0];
      // A here-string ends at '@ or "@ that starts a line, a block comment at #>.
      if (part === "<#" || found[1]) {
        const end = command.indexOf(
          found[1] ? `\n${found[1]}@` : "#>",
          token.lastIndex - (found[1] ? 1 : 0),
        );
        token.lastIndex = end + (found[1] ? 3 : 2);
        part = command.slice(found.index, token.lastIndex);
        raw = end < 0;
      }
      raw ||=
        part === "'" ||
        part === '"' ||
        (/^@?"/.test(part) && part.includes("$("));
      const edge = part[0] === "@" ? 2 : 1;
      text +=
        part[0] === "`"
          ? part
          : part[0] === "#" || part[0] === "<"
            ? part.replace(/[^\n]/g, " ")
            : /^['"]\s*(?:[a-z]:|[\\/~$%])/i.test(part)
              ? part.replace(/[;&|()<>\r\n]/g, " ")
              : part.slice(0, edge) +
                " ".repeat(Math.max(0, part.length - 2 * edge)) +
                part.slice(-edge);
    }
    // Only treat a quoted, absolute .exe path as a known tool. Check the raw command if it names the file again
    // or names more than 20 tools. A file type in a search like `rg -t sh` is not a shell.
    const tools: string[] = [];
    const plain = text
      .replace(
        /((?:^|[;|&({}=\n])[^\S\n]*)&[^\S\n]*(["'])[a-z]:[\\/](?:[\w .\\/-]*[\w-][\\/])?(python[\d.]*|pythonw|py|pip[\d.]*|pytest|uvx?|node|npx|npm|pnpm|yarn|bunx?|deno|tsx|tsc|vitest|jest|ruby|perl|php|java|go|cargo|git|gh|rg|[efz]?grep|ast-grep|ag|ack|fd|fdfind|bat|batcat)\.exe\2(?=[\s;|&(){}]|$)/gim,
        (_, lead: string, _quote: string, name: string) => (
          tools.push(name.toLowerCase()),
          lead + name.toLowerCase()
        ),
      )
      .replace(
        /(?:^|[;|&({}\n])[^\S\n]*(?:rg|[efz]?grep|ast-grep|ag|ack|fd|fdfind|bat|batcat|git[^\S\n]+grep)(?:\.exe)?(?![^\s;|&(){}])(?:`(?:\r?\n|[\s\S])|[^;|&(){}\n`])*/gim,
        (found) =>
          found
            .replace(
              /((?:^|\s)(?:-[egltTs]|--(?:ext(?:ension)?|i?glob|include|exclude|lang(?:uage)?|shell|syntax|type(?:-not)?))(?:=|(?:[^\S\n]|`\r?\n)+))(?!-)[^\s;&|()<>]+/g,
              (all, flag: string) => flag.padEnd(all.length),
            )
            // A line after a ` goes on, so no command starts there (after `` one does).
            .replace(/`\r?\n/g, (line) => "`".padEnd(line.length)),
      );
    raw ||=
      new Set(tools).size > 20 ||
      [...new Set(tools)].some(
        (name) =>
          (command.match(
            new RegExp(
              String.raw`(?<![\w-])${name.replaceAll(".", "\\.")}(?:\.\w+)?(?![\w.\\/-])`,
              "gi",
            ),
          )?.length ?? 0) > tools.filter((other) => other === name).length,
      ) ||
      // `start` runs a program only as a command, not in `git bisect start`.
      /(?<![\w.-])(?:iex|invoke-(?:expression|command|item)|icm|ii|saps|sajb|start-(?:process|job)|cmd|powershell|pwsh|wsl|(?:ba|da|k|z|fi|tc|c|a)?sh|ssh|[cw]script|scriptblock|gsudo|diskpart)(?:\.exe)?(?![\w.\\/-])|(?<![\w.-])(?:room-cli|cloudroom)(?:\.exe)?(?:\s+[\w-]+)?\s+(?:run|exec)(?![\w.-])|\.(?:run|exec|invoke\w*)\s*\(|(?:^|[;|&({}=\n])[^\S\n]*(?:[&.][^\S\n]*[$'"]|(?:[&.][^\S\n]+)?[^\s;|&(){}='"]*[\\/]|(?:\.[^\S\n]+)?start(?![\w.\\/-]))/im.test(
        plain,
      ) ||
      /(?<![\w.-])git(?:\.exe)?(?:[^\S\n]+(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))[^\S\n]+(?!-)(?:'[^'\n]*'|"[^"\n]*"|[^\s;&|()'"]+)|[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+(?:rebase(?:[^\S\n]+(?!rebase\s)[^\s;&|()<>]+)*?[^\S\n]+(?:-[a-zA-Z]*x|--exec)(?![^\s=])|bisect[^\S\n]+run|submodule(?:[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+foreach|filter-branch)(?![\w.-])/m.test(
        plain,
      );
    if (raw) text = command;
    const reason = shared(text) ?? checkWindowsCommand(text, shell);
    return reason &&
      text !== command &&
      !(shared(command) ?? checkWindowsCommand(command, shell))
      ? null
      : reason;
  }
  // Escapes the shell removes itself. An escaped line break joins lines, and an escaped space belongs to a name.
  let text =
    shell === "bash"
      ? command
          .replace(/(?<!\\)\\(?:\r?\n|$)/g, " ")
          // Comments go first: their apostrophes are not quotes.
          .replace(
            /(?<!\S)#[^\n]*|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]/g,
            (part) =>
              part.startsWith("#")
                ? ""
                : part.startsWith("'")
                  ? part
                  : part.replace(/\\(["'$`\\ ])/g, (_, next: string) =>
                      next === " " ? "\0" : next,
                    ),
          )
      : command.replace(
          /`(\r?\n|["'$` ])/g,
          (_, next: string) => next.trim() || (next === " " ? "\0" : " "),
        );
  // The slip above: any \" left right after a space or quote is a lone \.
  const misquoted = /(?:^|[\s"'])\\+"/.test(text);
  text = text
    .replace(/(^|[\s"'])\\+"/g, "$1\\ ")
    .replace(/\$\{([^{}\s]*)\}/g, "$$$1")
    .replace(/\{[^{}\s]*,[^{}\s]*\}/g, "_");

  // A call that may run cmd, also through a batch file or ssh to a Windows host. A script's variable named cmd is no
  // call: `cmd = [`, `cmd += x`, `cmd.append(`, `cmd[0]`, `run(cmd, …)`, `run(cmd)` (#302). `cmd = /c …` and `cmd.exe = x`
  // still are.
  const viaCmd =
    /\bcmd\.(?:exe|com)\b|\bcmd(?=[\s;&|<>()'"`]|$)(?![^\S\n]*\+?=(?!=)[^\S\n]*[^-/\s])(?!(?<=\w\(cmd)\))|\bssh\b|comspec|\.bat\b/i.test(
      command,
    );
  const groups: string[] = [];
  for (let depth = 0; depth < 10; depth++) {
    text = text
      // "C:\Users\Ann Lee\app" is one path, not C:\Users\Ann. \0 holds its spaces, shown again in the reason.
      .replace(/(["'])(?=[a-z]:|[\\/~$%])(?:(?!\1)[^()\r\n])*\1/gi, (path) =>
        path.replace(/\s/g, "\0"),
      )
      // (…) runs on its own. Only a lone path keeps its place, also behind a command that returns it or its parent:
      // (Split-Path $HOME), $(cygpath -u 'C:\'). A built path does not: (Join-Path $HOME 'app').
      .replace(/\$?\(([^()]*)\)/g, (_, inner: string) => {
        groups.push(inner);
        const words = inner
          .trim()
          .split(/\s+/)
          .filter((word) => !/^-\w+$/.test(word));
        if (
          words.length === 2 &&
          /^(?:split-path|resolve-path|get-item|cygpath|dirname|realpath)$/i.test(
            words[0]!,
          )
        )
          words.shift();
        return words.length === 1 ? words[0]! : "_";
      });
  }

  for (const statement of [text, ...groups].join("\n").split(/[;&|{}\r\n]+/)) {
    const words = statement
      .replace(/["']/g, "")
      .split(/[\s,<>()]+/)
      .filter(Boolean);
    for (let at = 0; at < words.length; at++) {
      const word = words[at]!;
      const before = words[at - 1] ?? "";
      const name = word
        .toLowerCase()
        .replace(/^.*[\\/]/, "")
        .replace(/\.(?:exe|com)$/, "");
      let reason = "";

      if (/^(?:rm|rmdir|rd|del|erase|ri|remove-item)$/.test(name)) {
        const args = words.slice(at + 1);
        // -Include and -Filter pick single files, and -WhatIf deletes nothing.
        if (args.some((arg) => /^-(?:inc|fil|wh)/i.test(arg))) break;
        // Codex can run Git Bash too, where a \ that ends a line of rm only joins it with the next.
        if (name === "rm" && args.at(-1) === "\\") args.pop();
        // `rd = lambda p: …` in a script sets a variable (#302). Git Bash and PowerShell pass = on as a word, so with no
        // flag (-r, /s; none starts with a digit, so not -1) a lone p: or / after the next word is code. cmd reads = like
        // a space, so not when it may run.
        const assigned =
          args[0] === "=" &&
          !args.some((arg) => /^[-/](?!-?(?:$|\d))/.test(arg)) &&
          !viaCmd;
        for (const [index, arg] of args.entries()) {
          if (assigned && index > 1 && /^(?:[a-z]:|[\\/])$/i.test(arg))
            continue;
          const path = arg
            .replace(/^-\w+:/, "")
            // Git Bash's /c is C:, but /s and /q are flags of cmd's rd and del.
            .replace(
              name === "rm" ? /^\/(?:cygdrive\/|mnt\/)?([a-z])(?=\/|$)/i : /^$/,
              "$1:",
            )
            .replace(/\//g, "\\");
          if (
            !/^(?:\\\\[?.]\\)?(?:(?:[a-z]:|~|\$+(?:env:)?(?:home|userprofile|homedrive|homepath|systemdrive)|%(?:userprofile|homedrive|homepath|systemdrive)%)+|(?=\\))(?:\\+users(?:\\+[^\\]+)?)?[\\.*]*$/i.test(
              path,
            )
          )
            continue;
          if (misquoted && /^\\+$/.test(path))
            return `Blocked by Cloudroom Command Guard: this would delete the whole drive, not your folder. PowerShell ends a string at \\", so the delete gets a lone \\, the root of the drive. Use Remove-Item -LiteralPath 'FOLDER' -Recurse -Force, or cmd /c 'rd /s /q "FOLDER"' with single quotes outside.`;
          reason = "deleting a whole drive or home folder";
          break;
        }
      } else if (
        name === "format"
          ? words.slice(at + 1).some((arg) => /^[a-z]:[\\/]*$/i.test(arg))
          : /^(?:format-volume|clear-disk|remove-partition)$/.test(name) ||
            (name === "diskpart" && /\bclean\b/i.test(command))
      ) {
        reason = "erasing or formatting a disk";
      } else if (
        // What may stand before a command: another shell, a wrapper, a flag and its value, a variable, a number.
        /^(?:cmd|powershell|pwsh|(?:ba|da|z)?sh|wsl|sudo|gsudo|winpty|env|command|builtin|exec|nohup|time|nice|timeout|xargs|start|start-process|saps|call|invoke-expression|iex|invoke-command|icm|if|not|exist|then|do|else|return)$/.test(
          name,
        ) ||
        /^(?:[-$@!=[]|\/{1,2}\w+(?::\w*)?$|\d+$|\w+=)/.test(word) ||
        before.toLowerCase() === "exist" ||
        /^-(?!-?$|[a-z]{0,2}c$|com)/i.test(before)
      ) {
        continue;
      }

      if (reason)
        return `Blocked by Cloudroom Command Guard: ${reason}. It matched ${JSON.stringify(statement.trim().replace(/\s+/g, " ").replaceAll("\0", " ").slice(0, 80))}. Do not retry or work around this block. Explain it to the user. The user can disable Cloudroom Command Guard in Settings for a new session; personal guards remain separate.`;
      break;
    }
  }
  return null;
}
