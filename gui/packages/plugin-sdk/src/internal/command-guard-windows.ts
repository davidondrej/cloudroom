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
 */
export function checkWindowsCommand(
  command: string,
  shell: WindowsShell,
): string | null {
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
        for (const arg of args) {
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
