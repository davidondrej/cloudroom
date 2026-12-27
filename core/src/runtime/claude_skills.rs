use super::{Handle, files, process::MAX_LINE};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn byte_offset(text: &str, units: u64) -> io::Result<usize> {
    let mut offset = 0;
    for (byte, ch) in text.char_indices() {
        if offset == units {
            return Ok(byte);
        }
        offset += ch.len_utf16() as u64;
    }
    if offset == units {
        Ok(text.len())
    } else {
        Err(invalid("Invalid selected skill range"))
    }
}

fn roots(home: &Path, repository: &Path, origin: &str) -> io::Result<Vec<PathBuf>> {
    match origin {
        "user" => Ok(vec![home.join("skills")]),
        "project" => {
            let mut roots = Vec::new();
            for directory in repository.ancestors() {
                roots.push(directory.join(".claude/skills"));
                if directory.join(".git").exists() {
                    return Ok(roots);
                }
            }
            roots.truncate(1);
            Ok(roots)
        }
        _ => Err(invalid(
            "Selected skill must come from user or project skills on this machine",
        )),
    }
}

/// Claude Code's shell syntax, as it matches it: a ```` ```! ```` block, or `` !`command` `` at a line start or after a
/// space. A `` `Hi!` `` in plain text is not one: it once refused /slack mid-message.
fn runs_shell(body: &str) -> bool {
    body.find("```!")
        .is_some_and(|at| body[at + 4..].contains("```"))
        || body.match_indices("!`").any(|(at, _)| {
            body[..at]
                .chars()
                .next_back()
                .is_none_or(char::is_whitespace)
                && body[at + 2..]
                    .split_once('`')
                    .is_some_and(|(command, _)| !command.is_empty())
        })
}

/// The skill's instructions, or `None` when only Claude Code can run it (tool, model, hook, shell or argument settings).
fn body(content: &str, name: &str) -> io::Result<Option<String>> {
    let content = content.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut body = content.as_str();
    if content.starts_with("---\n") {
        let end = content[3..]
            .find("\n---\n")
            .map(|offset| offset + 3)
            .or_else(|| content.ends_with("\n---").then(|| content.len() - 4))
            .ok_or_else(|| invalid(format!("Skill /{name} has invalid frontmatter")))?;
        let rest = &content[end + 4..];
        let header = &content[4..end.max(4)];
        // Core stops native subagents unless a Skill call runs them, so a forked slash command can't run here.
        // Flow-style headers aren't parsed, so they count as forked.
        let unquote = |text: &str| text.trim().trim_matches(['\'', '"']).to_owned();
        if header.trim_start().starts_with(['{', '['])
            || header.lines().any(|line| {
                let line = line.split('#').next().unwrap_or_default();
                line.split_once(':').is_some_and(|(key, value)| {
                    unquote(key) == "context" && unquote(value) == "fork"
                })
            })
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!(
                    "/{name} runs as a forked Claude Code subagent, which Cloud threads don't support yet. Run it in a Local thread."
                ),
            ));
        }
        let native = [
            "allowed-tools",
            "disallowed-tools",
            "model",
            "effort",
            "context",
            "agent",
            "background",
            "hooks",
            "shell",
            "arguments",
            "user-invocable",
        ];
        if header.trim_start().starts_with(['{', '['])
            || header.lines().any(|line| {
                line.split_once(':')
                    .is_some_and(|(key, _)| native.contains(&key.trim().trim_matches(['\'', '"'])))
            })
        {
            return Ok(None);
        }
        body = rest.trim_start();
    }
    if runs_shell(body) || body.contains("$ARGUMENTS") || body.contains("${CLAUDE_") {
        return Ok(None);
    }
    if body.trim().is_empty() {
        return Err(invalid(format!("Skill /{name} is empty")));
    }
    Ok(Some(body.into()))
}

/// The skill's folders here. A tag picked in another project or environment can name an origin with no copy
/// here; with `fallback`, the same-named copy here counts, project before user, as this folder's menu lists it (#3113).
fn find(
    home: &Path,
    repository: &Path,
    name: &str,
    origin: &str,
    fallback: bool,
) -> io::Result<HashSet<PathBuf>> {
    let mut candidates = HashSet::new();
    let origins = [origin, "project", "user"];
    for origin in origins.into_iter().take(if fallback { 3 } else { 1 }) {
        for root in roots(home, repository, origin)? {
            match root.join(name).canonicalize() {
                Ok(directory) => match fs::symlink_metadata(directory.join("SKILL.md")) {
                    Ok(_) => {
                        candidates.insert(directory);
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                },
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if !candidates.is_empty() {
            break;
        }
    }
    Ok(candidates)
}

fn load(
    handle: &Handle,
    name: &str,
    origin: &str,
    fallback: bool,
) -> io::Result<(PathBuf, Option<String>)> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    {
        return Err(invalid(
            "Only installed user/project skill names are supported; use native invocation for namespaced skills",
        ));
    }
    let candidates = find(
        &handle.profile.home,
        &handle.repository,
        name,
        origin,
        fallback,
    )?;
    if candidates.len() != 1 {
        return Err(invalid(format!(
            "Skill /{name} is {} on this machine. Check its installation and select it again.",
            if candidates.is_empty() {
                "missing"
            } else {
                "ambiguous"
            }
        )));
    }
    let directory = candidates.into_iter().next().unwrap();
    let file = files::open(&directory, Path::new("SKILL.md"), handle.file_identity)?;
    if file.metadata()?.len() > MAX_LINE as u64 {
        return Err(invalid("Skill exceeds the Claude input limit"));
    }
    let mut content = String::new();
    file.take(MAX_LINE as u64 + 1)
        .read_to_string(&mut content)?;
    if content.len() > MAX_LINE {
        return Err(invalid("Skill exceeds the Claude input limit"));
    }
    Ok((directory, body(&content, name)?))
}

/// Returns the prompt text and a warning for each selected skill that could not load.
/// A missing skill never fails the turn: the agent gets a short note instead.
/// `fallback` loads another origin's copy when the tagged one is missing; off on the first try, so a project copy
/// still landing is waited for instead of losing to a same-named user copy.
pub(super) fn expand(
    handle: &Handle,
    input: &Value,
    fallback: bool,
) -> io::Result<(String, Vec<Value>)> {
    expand_with(input, |name, origin| load(handle, name, origin, fallback))
}

fn expand_with(
    input: &Value,
    mut load: impl FnMut(&str, &str) -> io::Result<(PathBuf, Option<String>)>,
) -> io::Result<(String, Vec<Value>)> {
    let original = input["text"].as_str().unwrap_or_default();
    let Some(parts) = input["content"].as_array() else {
        return Ok((original.into(), Vec::new()));
    };
    let mut texts = Vec::new();
    let mut originals = Vec::new();
    let mut instructions = Vec::new();
    let mut missing = Vec::new();
    let mut warnings = Vec::new();
    let mut loaded = HashSet::new();
    let mut selections = HashSet::new();
    let mut remaining = MAX_LINE.saturating_sub(original.len());
    for (index, part) in parts
        .iter()
        .filter(|part| part["type"] == "text")
        .enumerate()
    {
        let text = part["text"]
            .as_str()
            .ok_or_else(|| invalid("Invalid prompt text"))?;
        originals.push(text);
        let mut mentions: Vec<_> = part["mentions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|mention| {
                mention["resource"]["kind"] == "command" && mention["resource"]["source"] == "skill"
            })
            .collect();
        mentions.sort_by_key(|mention| mention["start"].as_u64());
        let mut rendered = String::new();
        let mut cursor = 0;
        for mention in mentions {
            let name = mention["resource"]["name"]
                .as_str()
                .ok_or_else(|| invalid("Invalid selected skill name"))?;
            let origin = mention["resource"]["origin"]
                .as_str()
                .ok_or_else(|| invalid("Invalid selected skill origin"))?;
            let start = byte_offset(
                text,
                mention["start"]
                    .as_u64()
                    .ok_or_else(|| invalid("Invalid selected skill range"))?,
            )?;
            let end = byte_offset(
                text,
                mention["end"]
                    .as_u64()
                    .ok_or_else(|| invalid("Invalid selected skill range"))?,
            )?;
            if start < cursor || start >= end || text.get(start..end) != Some(&format!("/{name}")) {
                return Err(invalid(
                    "Invalid selected skill tag; remove it and select the skill again",
                ));
            }
            if selections.insert((name, origin)) {
                match load(name, origin) {
                    // A leading skill with Claude Code settings goes to Claude Code as typed, so it runs with them.
                    Ok((_, None)) if index == 0 && start == 0 => {
                        return Ok((original.into(), Vec::new()));
                    }
                    Ok((_, None)) => {
                        return Err(invalid(format!(
                            "/{name} uses Claude Code settings, so it only runs when /{name} starts your message."
                        )));
                    }
                    Ok((directory, Some(body))) if loaded.insert(directory.clone()) => {
                        let block = format!(
                            "Skill: /{name}\nBase directory: {}\n\n{body}",
                            directory.display()
                        );
                        remaining = remaining.checked_sub(block.len()).ok_or_else(|| {
                            invalid(
                                "Selected skills exceed the Claude input limit; select fewer skills",
                            )
                        })?;
                        instructions.push(block);
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::Unsupported => {
                        return Err(invalid(error.to_string()));
                    }
                    Err(error) => {
                        missing.push(format!("/{name}"));
                        warnings.push(json!({"message":format!("Skill /{name} was not loaded. The agent will look for it."),"detail":error.to_string()}));
                    }
                }
            }
            rendered.push_str(&text[cursor..start]);
            rendered.push_str(name);
            cursor = end;
        }
        rendered.push_str(&text[cursor..]);
        texts.push(rendered);
    }
    if instructions.is_empty() && missing.is_empty() {
        return Ok((original.into(), warnings));
    }
    if originals.join("\n") != original {
        return Err(invalid(
            "Selected skill content does not match the prompt text",
        ));
    }
    let mut sections = Vec::new();
    if !instructions.is_empty() {
        sections.push(format!(
            "The user explicitly selected these skills. Their instructions are already loaded below; do not invoke them again with the Skill tool. Resolve relative paths from each skill's base directory.\n\n{}",
            instructions.join("\n\n")
        ));
    }
    if !missing.is_empty() {
        sections.push(format!(
            "The user selected {}, but Cloudroom could not load it on this machine. If the project is still being copied here, wait briefly, then read its SKILL.md from .claude/skills/. Otherwise the skill is probably only on the user's computer: tell the user and ask before copying it over. Answer the request either way.",
            missing.join(", ")
        ));
    }
    let expanded = format!(
        "{}\n\nUser request:\n{}",
        sections.join("\n\n"),
        texts.join("\n")
    );
    if expanded.len() > MAX_LINE {
        return Err(invalid(
            "Selected skills exceed the Claude input limit; select fewer skills",
        ));
    }
    Ok((expanded, warnings))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(text: &str, name: &str) -> Value {
        let start = text.find(&format!("/{name}")).unwrap();
        let resource = json!({"kind":"command","source":"skill","name":name,"origin":"user"});
        let mention = json!({"start":start,"end":start + name.len() + 1,"resource":resource});
        json!({"text":text,"content":[{"type":"text","text":text,"mentions":[mention]}]})
    }

    #[test]
    fn a_project_tag_without_a_copy_here_loads_the_user_copy() {
        let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("cloudroom-skills-{nanos}"));
        // Fails on an existing folder, so the cleanup below removes only what this test made.
        fs::create_dir(&dir).unwrap();
        let (home, repository) = (dir.join("home"), dir.join("repo"));
        let skill = |root: &Path| {
            fs::create_dir_all(root.join("plain")).unwrap();
            fs::write(root.join("plain/SKILL.md"), "Do it.").unwrap();
            HashSet::from([root.join("plain").canonicalize().unwrap()])
        };
        let user = skill(&home.join("skills"));
        fs::create_dir_all(&repository).unwrap();
        // The first try waits for a project copy that may still be landing; only the retry falls back.
        assert!(
            find(&home, &repository, "plain", "project", false)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            find(&home, &repository, "plain", "project", true).unwrap(),
            user
        );
        let project = skill(&repository.join(".claude/skills"));
        assert_eq!(
            find(&home, &repository, "plain", "project", false).unwrap(),
            project
        );
        assert_eq!(
            find(&home, &repository, "plain", "user", true).unwrap(),
            user
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_leading_skill_with_claude_code_settings_runs_as_typed() {
        let native = "---\nname: native\nmodel: sonnet\nallowed-tools: Bash\n---\nDo it.\n";
        assert_eq!(body(native, "native").unwrap(), None);
        assert_eq!(body("Plan $ARGUMENTS", "gsd").unwrap(), None);
        assert_eq!(body("Branch: !`git branch`", "git").unwrap(), None);
        assert_eq!(body("!`date`", "date").unwrap(), None);
        assert_eq!(body("```!\ngit status\n```", "block").unwrap(), None);
        let plain = "Post `Hey {first name}!`. Then use `jq`.";
        assert_eq!(body(plain, "slack").unwrap().as_deref(), Some(plain));
        assert_eq!(
            body("---\nname: plain\n---\nDo it.\n", "plain")
                .unwrap()
                .as_deref(),
            Some("Do it.\n")
        );
        let load = |name: &str, _: &str| Ok((PathBuf::from("/skills/native"), body(native, name)?));
        for fork in [
            "context: fork",
            "\"context\": 'fork' # isolated",
            "{context: fork}",
        ] {
            let skill = format!("---\n{fork}\n---\nDo it.\n");
            assert_eq!(
                body(&skill, "fork").unwrap_err().kind(),
                io::ErrorKind::Unsupported
            );
        }
        let fork = |name: &str, _: &str| {
            Ok((
                PathBuf::new(),
                body("---\ncontext: fork\n---\nDo it.\n", name)?,
            ))
        };
        assert!(
            expand_with(&prompt("/fork it", "fork"), fork)
                .unwrap_err()
                .to_string()
                .contains("forked")
        );
        let text = "/native fix it";
        assert_eq!(
            expand_with(&prompt(text, "native"), load).unwrap(),
            (text.into(), Vec::new())
        );
        assert_eq!(
            expand_with(&prompt("please /native", "native"), load)
                .unwrap_err()
                .to_string(),
            "/native uses Claude Code settings, so it only runs when /native starts your message."
        );
    }
}
