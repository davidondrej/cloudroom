import { checkCommandSource } from "@cloudroom/plugin-sdk/internal/command-guard";
import { fitImages, summarizeFromCache } from "../../../../../core/src/runtime/pi-requests.mjs";

/** Pi's extension registerProvider() ignores top-level compat; each model must carry it.
 *  Returns `${provider.id}/${model.id}` keys whose window was shrunk mid-thread (#4372). */
export function registerLocalProviders(
  pi: { registerProvider?: (name: string, config: Record<string, unknown>) => void },
  rawLocalProviders: string | undefined,
): Set<string> {
  const reducedWindowModels = new Set<string>();
  if (!rawLocalProviders || typeof pi.registerProvider !== "function")
    return reducedWindowModels;
  try {
    const providers = JSON.parse(rawLocalProviders);
    if (!Array.isArray(providers)) return reducedWindowModels;
    const defaultCompat = {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
    };
    for (const provider of providers) {
      if (
        provider &&
        typeof provider.id === "string" &&
        typeof provider.baseUrl === "string" &&
        Array.isArray(provider.models) &&
        provider.models.length > 0
      ) {
        pi.registerProvider(provider.id, {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey || "local",
          api: "openai-completions",
          compat: defaultCompat,
          models: provider.models.map((model: unknown) => {
            if (!model || typeof model !== "object") return model;
            const { windowReduced, ...rest } = model as {
              id?: unknown;
              windowReduced?: unknown;
              compat?: unknown;
              reasoning?: unknown;
            };
            if (windowReduced === true && typeof rest.id === "string") {
              reducedWindowModels.add(`${provider.id}/${rest.id}`);
            }
            const own = rest.compat;
            // Ollama reads reasoning_effort "none" as think=false (#4111). Compaction skips before_provider_request,
            // so Pi itself must send it right. With "baseten", Pi 0.84 and 1.x send the off value for None, and a
            // level mapped to false stays selectable but sends nothing, keeping the model's default (#5151).
            const ollamaThinking =
              provider.id === "ollama" && rest.reasoning === true;
            return {
              ...rest,
              ...(ollamaThinking
                ? {
                    thinkingLevelMap: {
                      off: "none",
                      minimal: false,
                      low: false,
                      medium: false,
                      high: false,
                    },
                  }
                : {}),
              compat: {
                ...defaultCompat,
                ...(ollamaThinking
                  ? {
                      supportsReasoningEffort: true,
                      thinkingFormat: "baseten",
                    }
                  : {}),
                ...(own && typeof own === "object" ? own : {}),
              },
            };
          }),
        });
      }
    }
  } catch {
    // Malformed local provider env: ignore rather than failing Pi startup.
  }
  return reducedWindowModels;
}

/** Registers Cloudroom Inference in Pi when Cloudroom passes ROOM_PI_CLOUDROOM_PROVIDER. */
export function registerCloudroomProvider(
  pi: { registerProvider?: (name: string, config: Record<string, unknown>) => void },
  rawCloudroomProvider: string | undefined,
): void {
  if (!rawCloudroomProvider || typeof pi.registerProvider !== "function") return;
  try {
    const provider = JSON.parse(rawCloudroomProvider);
    if (
      provider &&
      typeof provider === "object" &&
      typeof provider.id === "string" &&
      typeof provider.baseUrl === "string" &&
      typeof provider.apiKey === "string" &&
      Array.isArray(provider.models) &&
      provider.models.length > 0
    ) {
      pi.registerProvider(provider.id, {
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        api: typeof provider.api === "string" ? provider.api : "anthropic-messages",
        models: provider.models,
      });
    }
  } catch {
    // Malformed Cloudroom provider env: ignore rather than failing Pi startup.
  }
}

/** A loopback URL can proxy a hosted API. Apply engine workarounds only to recognized providers. */
export function isLocalPiModel(model: unknown): boolean {
  const provider = (model as { provider?: unknown } | null)?.provider;
  if (typeof provider !== "string") return false;
  const head = provider.trim().toLowerCase().replace(/^custom:/u, "").split(/[:/]/u)[0] ?? "";
  return ["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "vllm", "mlx", "localai", "local"].includes(head);
}

function isLoopbackEndpoint(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    const host = new URL(baseUrl.includes("://") ? baseUrl : `http://${baseUrl}`).hostname.toLowerCase();
    return host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "[::1]" || host.startsWith("127.") || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** Drops reasoning_effort for local servers, whose templates reject values like "medium"; Ollama and LM Studio keep "none" (thinking off). */
export function stripLocalReasoningEffort(
  payload: unknown,
  model: unknown,
): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const body = payload as Record<string, unknown>;
  if (
    body.reasoning_effort === "none" &&
    ["ollama", "lmstudio", "lm-studio"].includes(
      String((model as { provider?: unknown } | null)?.provider),
    )
  )
    return;
  delete body.reasoning_effort;
}

/** Pi keeps 4,096 tokens free for the reply, so a local server with an 8k context got max_tokens 1 (#3978).
 *  llama.cpp, LM Studio and Ollama stop or shift at their own context, so they get the model's cap back.
 *  vLLM fills exactly what is left when max_tokens is unset. MLX and custom servers keep Pi's value.
 *  For llama.cpp reasoning models, also cap thinking at ~45% of max_tokens so tool calls and answers fit. */
export function fitLocalMaxTokens(payload: unknown, model: unknown): void {
  const body = payload as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { provider, maxTokens, reasoning } = (model ?? {}) as {
    provider?: unknown;
    maxTokens?: unknown;
    reasoning?: unknown;
  };
  if (
    typeof body.max_tokens === "number" &&
    typeof maxTokens === "number" &&
    body.max_tokens < maxTokens
  ) {
    if (provider === "vllm") {
      delete body.max_tokens;
    } else if (["llamacpp", "lmstudio", "ollama"].includes(String(provider))) {
      body.max_tokens = maxTokens;
    }
  }
  if (
    provider === "llamacpp" &&
    reasoning === true &&
    body.reasoning_budget_tokens === undefined
  ) {
    const cap =
      typeof body.max_tokens === "number"
        ? body.max_tokens
        : typeof maxTokens === "number"
          ? maxTokens
          : 0;
    if (cap >= 512) {
      body.reasoning_budget_tokens = Math.floor(cap * 0.45);
      body.reasoning_budget_message ??= "\n\nI have enough to act now.\n";
    }
  }
}

export const MAX_LOCAL_LENGTH_CONTINUES = 2;
export const LOCAL_LENGTH_CONTINUE_PROMPT =
  "Your previous response hit the output token limit. Continue right where you stopped, keep each step short, and split large file writes into smaller tool calls.";

/** Auto-continue a genuine local output-limit cutoff when the model made visible progress.
 *  Skips context-clamped stops (Pi compacts those itself). "answer": it only thought, so it gets one try without thinking. */
export function shouldContinueLocalLength(
  messages: unknown,
  model: unknown,
  continuesSoFar: number,
  hasPendingMessages: boolean,
): boolean | "answer" {
  if (continuesSoFar >= MAX_LOCAL_LENGTH_CONTINUES || hasPendingMessages) {
    return false;
  }
  if (!isLocalPiModel(model) || !Array.isArray(messages)) return false;
  let last: Record<string, unknown> | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (
      msg &&
      typeof msg === "object" &&
      (msg as { role?: unknown }).role === "assistant"
    ) {
      last = msg as Record<string, unknown>;
      break;
    }
  }
  if (!last || last.stopReason !== "length") return false;
  const maxTokens = (model as { maxTokens?: unknown }).maxTokens;
  const output = (last.usage as { output?: unknown } | undefined)?.output;
  if (
    typeof maxTokens === "number" &&
    maxTokens > 0 &&
    typeof output === "number" &&
    output < maxTokens
  ) {
    return false;
  }
  const content = Array.isArray(last.content) ? last.content : [];
  return content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const block = part as { type?: unknown; text?: unknown };
    return (
      (block.type === "text" &&
        typeof block.text === "string" &&
        block.text.trim().length > 0) ||
      block.type === "toolCall"
    );
  }) || (continuesSoFar === 0 && "answer");
}

/** Small-context local models (e.g. 32k llama.cpp/Ollama) can overflow on turn 1 when a user has
 *  many skills or symlink-duplicated AGENTS.md files. Deduplicates identical context files and
 *  trims visible skills to keep the serialized system prompt under ~45% of the model's context
 *  window. Avoids inner named functions because this function is embedded via `.toString()` into
 *  `ROOM_PI_EXTENSION_SOURCE` (esbuild `keepNames` / `tsx` would otherwise emit `__name(...)`). */
export function fitLocalSystemPrompt(
  systemPromptOptions: unknown,
  model: unknown,
  event?: unknown,
): { systemPrompt: string } | undefined {
  if (!systemPromptOptions || typeof systemPromptOptions !== "object") return;
  const opts = systemPromptOptions as {
    cwd?: unknown;
    customPrompt?: unknown;
    forceSystemPrompt?: unknown;
    appendSystemPrompt?: unknown;
    sections?: unknown;
    contextFiles?: unknown;
    skills?: unknown;
  };
  const contextWindow = (model as { contextWindow?: unknown } | null)
    ?.contextWindow;
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return;
  }

  // Pi 0.86+ exposes a live `event.systemPrompt` getter backed by a cloned `event.systemPromptOptions`
  // whose mutations rebuild structured sections cleanly unless an earlier handler set `forceSystemPrompt`.
  // Pi 0.84-0.85 passes a static `event.systemPrompt` string alongside the shared `_baseSystemPromptOptions`
  // and only honors a returned `{ systemPrompt }`.
  let hasLivePrompt = false;
  if (event && typeof event === "object") {
    let cursor: object | null = event;
    while (cursor) {
      const desc = Object.getOwnPropertyDescriptor(cursor, "systemPrompt");
      if (desc) {
        hasLivePrompt = typeof desc.get === "function";
        break;
      }
      cursor = Object.getPrototypeOf(cursor);
    }
  }
  const forcedPrompt =
    typeof opts.forceSystemPrompt === "string" ? opts.forceSystemPrompt : null;
  const staticPrompt =
    forcedPrompt === null &&
    !hasLivePrompt &&
    event &&
    typeof event === "object" &&
    typeof (event as { systemPrompt?: unknown }).systemPrompt === "string"
      ? (event as { systemPrompt: string }).systemPrompt
      : null;
  const stringPrompt = forcedPrompt ?? staticPrompt;
  const canMutateOpts = staticPrompt === null;
  let prompt = stringPrompt ?? "";

  const origContextFiles = Array.isArray(opts.contextFiles)
    ? opts.contextFiles
    : null;
  let dedupedContextFiles = origContextFiles;
  if (origContextFiles && origContextFiles.length > 1) {
    const seen = new Set<string>();
    dedupedContextFiles = origContextFiles.filter((file) => {
      const content =
        typeof (file as { content?: unknown } | null)?.content === "string"
          ? (file as { content: string }).content.trim()
          : "";
      if (!content) return true;
      if (seen.has(content)) return false;
      seen.add(content);
      return true;
    });
    if (dedupedContextFiles.length < origContextFiles.length) {
      if (stringPrompt === null) {
        opts.contextFiles = dedupedContextFiles;
      } else {
        for (const [prefix, sep, suffix] of [
          [
            "<project_context>\nProject-specific instructions and guidelines:\n\n",
            "\n\n",
            "\n</project_context>",
          ],
          [
            "\n\n<project_context>\n\nProject-specific instructions and guidelines:\n\n",
            "\n\n",
            "\n\n</project_context>\n",
          ],
        ] as const) {
          const [origCtxBlock, nextCtxBlock] = [
            origContextFiles,
            dedupedContextFiles,
          ].map(
            (files) =>
              prefix +
              files
                .map((file) => {
                  const f = file as {
                    path?: unknown;
                    content?: unknown;
                  } | null;
                  return `<project_instructions path="${String(f?.path ?? "")}">\n${String(f?.content ?? "")}\n</project_instructions>`;
                })
                .join(sep) +
              suffix,
          );
          const ctxIdx =
            origCtxBlock === undefined ? -1 : prompt.lastIndexOf(origCtxBlock);
          if (
            ctxIdx !== -1 &&
            origCtxBlock !== undefined &&
            nextCtxBlock !== undefined
          ) {
            prompt =
              prompt.slice(0, ctxIdx) +
              nextCtxBlock +
              prompt.slice(ctxIdx + origCtxBlock.length);
            if (canMutateOpts) opts.contextFiles = dedupedContextFiles;
            break;
          }
        }
      }
    }
  }

  if (!Array.isArray(opts.skills) || opts.skills.length === 0) {
    if (stringPrompt !== null && prompt !== stringPrompt) {
      if (forcedPrompt !== null) opts.forceSystemPrompt = prompt;
      return { systemPrompt: prompt };
    }
    return;
  }

  const maxSystemChars = Math.floor(contextWindow * 1.8);
  let livePromptLen = 0;
  if (stringPrompt !== null) {
    if (prompt.length <= maxSystemChars) {
      if (prompt !== stringPrompt) {
        if (forcedPrompt !== null) opts.forceSystemPrompt = prompt;
        return { systemPrompt: prompt };
      }
      return;
    }
  } else if (hasLivePrompt) {
    const currentPrompt = (event as { systemPrompt?: unknown }).systemPrompt;
    if (
      typeof currentPrompt !== "string" ||
      currentPrompt.length <= maxSystemChars
    ) {
      return;
    }
    livePromptLen = currentPrompt.length;
  }

  // Skills with `disableModelInvocation` are omitted from Pi's system prompt (0 chars serialized).
  const visibleSkills: unknown[] = [];
  const hiddenSkills: unknown[] = [];
  for (const skill of opts.skills) {
    if (
      (skill as { disableModelInvocation?: unknown } | null)
        ?.disableModelInvocation
    ) {
      hiddenSkills.push(skill);
    } else {
      visibleSkills.push(skill);
    }
  }
  if (visibleSkills.length === 0) {
    if (stringPrompt !== null && prompt !== stringPrompt) {
      if (forcedPrompt !== null) opts.forceSystemPrompt = prompt;
      return { systemPrompt: prompt };
    }
    return;
  }

  let liveNonSkillLen = 0;
  let liveSkillsSectionLen = 0;
  let fallbackNonSkillLen = 0;
  if (stringPrompt === null && hasLivePrompt) {
    const originalSkills = opts.skills;
    liveNonSkillLen = livePromptLen;
    try {
      opts.skills = [];
      const withoutSkills = (event as { systemPrompt?: unknown }).systemPrompt;
      if (typeof withoutSkills === "string")
        liveNonSkillLen = withoutSkills.length;
    } finally {
      opts.skills = originalSkills;
    }
    liveSkillsSectionLen = livePromptLen - liveNonSkillLen;
    if (liveSkillsSectionLen <= 0) return;
    if (liveNonSkillLen >= maxSystemChars) {
      opts.skills = [...hiddenSkills];
      return;
    }
  } else if (stringPrompt === null) {
    fallbackNonSkillLen =
      typeof opts.customPrompt === "string" && opts.customPrompt.length > 0
        ? opts.customPrompt.length + 100
        : 3_000;
    if (typeof opts.appendSystemPrompt === "string") {
      fallbackNonSkillLen += opts.appendSystemPrompt.length;
    }
    if (
      opts.sections &&
      typeof opts.sections === "object" &&
      !Array.isArray(opts.sections)
    ) {
      for (const [key, value] of Object.entries(
        opts.sections as Record<string, unknown>,
      )) {
        if (typeof value === "string" && value.length > 0) {
          fallbackNonSkillLen += value.length + key.length * 2 + 10;
        }
      }
    }
    if (dedupedContextFiles && dedupedContextFiles.length > 0) {
      fallbackNonSkillLen += 80;
      for (const file of dedupedContextFiles) {
        const f = file as { path?: unknown; content?: unknown } | null;
        fallbackNonSkillLen +=
          (typeof f?.path === "string" ? f.path.length : 0) +
          (typeof f?.content === "string" ? f.content.length : 0) +
          60;
      }
    }
    if (fallbackNonSkillLen + 340 >= maxSystemChars) {
      opts.skills = [...hiddenSkills];
      return;
    }
  }

  const xmlEntries: { skill: unknown; size: number; xml: string }[] = [];
  let totalVisibleEntriesChars = 0;
  for (const skill of visibleSkills) {
    const s = skill as {
      name?: unknown;
      description?: unknown;
      filePath?: unknown;
    } | null;
    const [escName, escDesc, escPath] = [
      typeof s?.name === "string" ? s.name : "",
      typeof s?.description === "string" ? s.description : "",
      typeof s?.filePath === "string" ? s.filePath : "",
    ].map((value) =>
      value
        .replace(/&/gu, "&amp;")
        .replace(/</gu, "&lt;")
        .replace(/>/gu, "&gt;")
        .replace(/"/gu, "&quot;")
        .replace(/'/gu, "&apos;"),
    );
    const xml = `  <skill>\n    <name>${escName}</name>\n    <description>${escDesc}</description>\n    <location>${escPath}</location>\n  </skill>`;
    const size = xml.length + 1;
    xmlEntries.push({ skill, size, xml });
    totalVisibleEntriesChars += size;
  }

  let skillBudgetChars = 0;
  let blockStart = -1;
  let blockEnd = -1;
  let xmlIdx = -1;
  let xmlEnd = -1;
  let hasSkillsWrapper = false;

  if (stringPrompt === null && hasLivePrompt) {
    const wrapperChars = Math.max(
      0,
      liveSkillsSectionLen - totalVisibleEntriesChars,
    );
    skillBudgetChars = Math.max(
      0,
      maxSystemChars - liveNonSkillLen - wrapperChars,
    );
  } else if (stringPrompt !== null) {
    const origSkillsXml = `<available_skills>\n${xmlEntries.map((entry) => entry.xml).join("\n")}\n</available_skills>`;
    xmlIdx = prompt.lastIndexOf(origSkillsXml);
    if (xmlIdx === -1) {
      if (prompt !== stringPrompt) {
        if (forcedPrompt !== null) opts.forceSystemPrompt = prompt;
        return { systemPrompt: prompt };
      }
      return;
    }
    xmlEnd = xmlIdx + origSkillsXml.length;
    blockStart = xmlIdx;
    blockEnd = xmlEnd;
    const skillsOpen = "<skills>\n";
    const skillsClose = "\n</skills>";
    const introHead =
      "The following skills provide specialized instructions for specific tasks.\n";
    const introIdx = prompt.lastIndexOf(introHead, xmlIdx);
    if (introIdx !== -1 && xmlIdx - introIdx <= 500) {
      const introBody = prompt.slice(introIdx, xmlIdx);
      if (
        introBody.endsWith("\n\n") &&
        !introBody.includes("<") &&
        !introBody.slice(0, -2).includes("\n\n") &&
        introBody.toLowerCase().includes("load a skill's file")
      ) {
        if (
          prompt.startsWith(skillsClose, xmlEnd) &&
          introIdx >= skillsOpen.length &&
          prompt.slice(introIdx - skillsOpen.length, introIdx) === skillsOpen
        ) {
          blockStart = introIdx - skillsOpen.length;
          blockEnd = xmlEnd + skillsClose.length;
          hasSkillsWrapper = true;
        } else if (
          introIdx >= 2 &&
          prompt.slice(introIdx - 2, introIdx) === "\n\n"
        ) {
          blockStart = introIdx - 2;
        } else if (introIdx === 0) {
          blockStart = 0;
        }
      }
    }
    if (
      !hasSkillsWrapper &&
      blockStart === xmlIdx &&
      prompt.startsWith(skillsClose, xmlEnd) &&
      xmlIdx >= skillsOpen.length &&
      prompt.slice(xmlIdx - skillsOpen.length, xmlIdx) === skillsOpen
    ) {
      blockStart = xmlIdx - skillsOpen.length;
      blockEnd = xmlEnd + skillsClose.length;
      hasSkillsWrapper = true;
    }
    const actualSkillsSectionLen = blockEnd - blockStart;
    const nonSkillLen = prompt.length - actualSkillsSectionLen;
    const wrapperChars = Math.max(
      0,
      actualSkillsSectionLen - totalVisibleEntriesChars,
    );
    skillBudgetChars = Math.max(0, maxSystemChars - nonSkillLen - wrapperChars);
  } else {
    const wrapperChars = 340;
    if (
      fallbackNonSkillLen + wrapperChars + totalVisibleEntriesChars <=
      maxSystemChars
    ) {
      return;
    }
    skillBudgetChars = Math.max(
      0,
      maxSystemChars - fallbackNonSkillLen - wrapperChars,
    );
  }

  const cwdPrefix =
    typeof opts.cwd === "string" && opts.cwd.length > 0
      ? opts.cwd.replace(/[\\/]+$/u, "").replace(/\\/gu, "/") + "/"
      : "";
  const buckets: [typeof xmlEntries, typeof xmlEntries, typeof xmlEntries] = [
    [],
    [],
    [],
  ];
  for (const entry of xmlEntries) {
    const raw = (entry.skill as { filePath?: unknown } | null)?.filePath;
    let rank: 0 | 1 | 2 = 2;
    if (typeof raw === "string") {
      const norm = raw.replace(/\\/gu, "/");
      if (
        norm.includes("/global-skills/") ||
        norm.includes("/shared-skills/")
      ) {
        rank = 0;
      } else if (cwdPrefix && norm.startsWith(cwdPrefix)) {
        rank = 1;
      }
    }
    buckets[rank].push(entry);
  }
  const keptEntries: typeof xmlEntries = [];
  let used = 0;
  for (const bucket of buckets) {
    for (const entry of bucket) {
      if (used + entry.size > skillBudgetChars) continue;
      keptEntries.push(entry);
      used += entry.size;
    }
  }

  if (stringPrompt !== null) {
    if (keptEntries.length > 0) {
      prompt =
        prompt.slice(0, xmlIdx) +
        `<available_skills>\n${keptEntries.map((entry) => entry.xml).join("\n")}\n</available_skills>` +
        prompt.slice(xmlEnd);
    } else {
      let dropStart = blockStart;
      let dropEnd = blockEnd;
      if (hasSkillsWrapper) {
        if (
          dropStart >= 2 &&
          prompt.slice(dropStart - 2, dropStart) === "\n\n"
        ) {
          dropStart -= 2;
        } else if (dropStart === 0 && prompt.startsWith("\n\n", dropEnd)) {
          dropEnd += 2;
        }
      }
      prompt = prompt.slice(0, dropStart) + prompt.slice(dropEnd);
    }
    if (canMutateOpts) {
      opts.skills = [
        ...keptEntries.map((entry) => entry.skill),
        ...hiddenSkills,
      ];
    }
    if (prompt !== stringPrompt) {
      if (forcedPrompt !== null) opts.forceSystemPrompt = prompt;
      return { systemPrompt: prompt };
    }
    return;
  }
  opts.skills = [...keptEntries.map((entry) => entry.skill), ...hiddenSkills];
  return;
}

/** Keeps local compaction prompts inside the model's context window (e.g. after a
 *  llama.cpp window step-down, #4372) by dropping oldest messages and trimming any
 *  oversized boundary message. Avoids inner named functions so `.toString()` embeds
 *  into `ROOM_PI_EXTENSION_SOURCE` without esbuild `__name(...)`. */
export function fitLocalCompaction(
  preparation: unknown,
  model: unknown,
  customInstructions?: unknown,
): void {
  if (!preparation || typeof preparation !== "object" || !isLocalPiModel(model))
    return;
  const contextWindow = (model as { contextWindow?: unknown } | null)
    ?.contextWindow;
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return;
  }
  const prep = preparation as {
    messagesToSummarize?: unknown[];
    turnPrefixMessages?: unknown[];
    isSplitTurn?: boolean;
    previousSummary?: string;
  };
  // Budget ~60% of the window for the summarization input so dense code/JSON
  // tokens and the generated summary both fit comfortably inside contextWindow.
  const maxPromptChars = Math.floor(contextWindow * 2.4);
  const customLen =
    typeof customInstructions === "string" ? customInstructions.length + 25 : 0;

  if (typeof prep.previousSummary === "string") {
    const maxPrev = Math.max(400, Math.floor((maxPromptChars - 1850) * 0.25));
    if (prep.previousSummary.length > maxPrev) {
      prep.previousSummary =
        prep.previousSummary.slice(0, maxPrev - 20) + "\n[... truncated]";
    }
  }

  const lists: Array<["messagesToSummarize" | "turnPrefixMessages", number]> =
    [];
  if (
    Array.isArray(prep.messagesToSummarize) &&
    prep.messagesToSummarize.length > 0
  ) {
    const overhead =
      (prep.previousSummary ? 1850 + prep.previousSummary.length : 1500) +
      customLen;
    lists.push([
      "messagesToSummarize",
      Math.max(400, maxPromptChars - overhead),
    ]);
  }
  if (
    prep.isSplitTurn &&
    Array.isArray(prep.turnPrefixMessages) &&
    prep.turnPrefixMessages.length > 0
  ) {
    lists.push([
      "turnPrefixMessages",
      Math.max(400, maxPromptChars - 1150 - customLen),
    ]);
  }

  for (const [key, budget] of lists) {
    const list = prep[key]!;
    const sizes: number[] = [];
    let total = 0;
    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i] as Record<string, unknown> | null;
      let chars = 0;
      if (msg && typeof msg === "object") {
        const role = msg.role;
        if (role === "user" || role === "custom" || role === "toolResult") {
          let textLen = 0;
          if (typeof msg.content === "string") {
            textLen = msg.content.length;
          } else if (Array.isArray(msg.content)) {
            for (const block of msg.content as Array<{
              type?: unknown;
              text?: unknown;
            }>) {
              if (block?.type === "text" && typeof block.text === "string") {
                textLen += block.text.length;
              }
            }
          }
          chars =
            role === "toolResult"
              ? Math.min(textLen, 2000) + 60
              : textLen + 16;
        } else if (role === "assistant" && Array.isArray(msg.content)) {
          for (const block of msg.content as Array<{
            type?: unknown;
            text?: unknown;
            name?: unknown;
            arguments?: unknown;
          }>) {
            if (block?.type === "text" && typeof block.text === "string") {
              chars += block.text.length + 16;
            } else if (block?.type === "toolCall") {
              chars +=
                (typeof block.name === "string" ? block.name.length : 0) +
                (block.arguments !== undefined
                  ? JSON.stringify(block.arguments).length
                  : 2) +
                32;
            }
          }
        } else if (role === "bashExecution" && !msg.excludeFromContext) {
          chars =
            (typeof msg.command === "string" ? msg.command.length : 0) +
            (typeof msg.output === "string" ? msg.output.length : 0) +
            60;
        } else if (role === "branchSummary" || role === "compactionSummary") {
          chars =
            (typeof msg.summary === "string" ? msg.summary.length : 0) + 120;
        }
      }
      sizes.push(chars);
      total += chars;
    }

    if (total <= budget) continue;

    // Reserve space for the omission marker prepended when older history is cut.
    let remaining = Math.max(200, budget - 90);
    const kept: unknown[] = [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i] as Record<string, unknown> | null;
      const size = sizes[i]!;
      if (size <= remaining) {
        kept.push(msg);
        remaining -= size;
        continue;
      }
      if (kept.length > 0 && remaining < 400) break;
      if (!msg || typeof msg !== "object") break;

      const cap = Math.max(120, remaining - 80);
      const role = msg.role;
      if (role === "user" || role === "custom" || role === "toolResult") {
        let text = "";
        if (typeof msg.content === "string") {
          text = msg.content;
        } else if (Array.isArray(msg.content)) {
          const parts: string[] = [];
          for (const block of msg.content as Array<{
            type?: unknown;
            text?: unknown;
          }>) {
            if (block?.type === "text" && typeof block.text === "string") {
              parts.push(block.text);
            }
          }
          text = parts.join("\n");
        }
        const clipped =
          text.length > cap ? text.slice(0, cap) + "\n[... truncated]" : text;
        kept.push({
          ...msg,
          content:
            typeof msg.content === "string"
              ? clipped
              : [{ type: "text", text: clipped }],
        });
      } else if (role === "assistant" && Array.isArray(msg.content)) {
        let left = cap;
        const nextBlocks: unknown[] = [];
        for (const block of msg.content as Array<Record<string, unknown>>) {
          if (left <= 0) break;
          if (block?.type === "text" && typeof block.text === "string") {
            const slice =
              block.text.length > left
                ? block.text.slice(0, left) + "\n[... truncated]"
                : block.text;
            nextBlocks.push({ ...block, text: slice });
            left -= block.text.length > left ? left : block.text.length;
          } else if (block?.type === "toolCall") {
            const nameLen =
              typeof block.name === "string" ? block.name.length : 0;
            const rawArgs =
              block.arguments !== undefined
                ? JSON.stringify(block.arguments)
                : "{}";
            if (nameLen + rawArgs.length + 16 <= left) {
              nextBlocks.push(block);
              left -= nameLen + rawArgs.length + 16;
            } else if (left > nameLen + 48) {
              nextBlocks.push({
                ...block,
                arguments: {
                  truncated:
                    rawArgs.slice(
                      0,
                      Math.floor(Math.max(0, left - nameLen - 48) / 2),
                    ) + "...",
                },
              });
              left = 0;
            }
          }
        }
        if (nextBlocks.length > 0) {
          kept.push({ ...msg, content: nextBlocks });
        }
      } else if (role === "bashExecution" && !msg.excludeFromContext) {
        const command =
          typeof msg.command === "string"
            ? msg.command.slice(
                0,
                Math.min(msg.command.length, Math.floor(cap / 4)),
              )
            : "";
        const outCap = Math.max(60, cap - command.length);
        const output =
          typeof msg.output === "string" && msg.output.length > outCap
            ? msg.output.slice(0, outCap) + "\n[... truncated]"
            : msg.output;
        kept.push({ ...msg, command, output });
      } else if (role === "branchSummary" || role === "compactionSummary") {
        const summary =
          typeof msg.summary === "string" && msg.summary.length > cap
            ? msg.summary.slice(0, cap) + "\n[... truncated]"
            : msg.summary;
        kept.push({ ...msg, summary });
      }
      break;
    }

    kept.reverse();
    kept.unshift({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Earlier context trimmed to fit the smaller context window.]",
        },
      ],
      timestamp: 0,
    });
    prep[key] = kept;
  }
}

/** Cuts a tool result's text to `maxBytes` UTF-8 bytes around a note that says how to get the rest (#4372).
 *  `kind` "read" keeps the start and names the next offset, "shell" keeps mostly the end, anything else mostly the start.
 *  `start` is the file line a read began at. Cuts fall between characters, so no emoji is split. */
export function cutLocalToolText(
  text: string,
  maxBytes: number,
  contextWindow: number,
  kind: "read" | "shell" | "other",
  start = 1,
  fullOutputPath = "",
): string {
  const model = `this ${contextWindow}-token local model`;
  const hint = fullOutputPath ? `Full output: ${fullOutputPath} — read it in smaller parts with offset/limit.`
    : "Narrow the query or read smaller parts if needed.";
  const buf = Buffer.from(text, "utf8");
  const budget = Math.max(64, maxBytes - Math.max(256, Buffer.byteLength(hint) + 100));

  const headMax = kind === "read" ? budget : Math.floor(kind === "shell" ? budget / 3 : (budget * 2) / 3);
  let head = buf.lastIndexOf(10, headMax);
  const wholeLines = head > 0 && (kind === "read" || head >= headMax / 2);
  if (!wholeLines) {
    head = headMax;
    while (head > 0 && (buf[head]! & 0xc0) === 0x80) head--;
  }
  const first = buf.toString("utf8", 0, head);

  if (kind === "read") {
    const kept = `${(head / 1024).toFixed(1)} KB of ${(buf.length / 1024).toFixed(1)} KB`;
    if (!wholeLines) return `${first}\n\n[Line ${start} truncated to ${kept} for ${model}. Use bash (head/sed/grep) to inspect smaller slices.]`;
    const lines = first.split("\n").length;
    const end = start + lines - 1;
    return `${first}\n\n[Truncated for ${model}: showing lines ${start}-${end} (${kept}). Use read with offset=${end + 1} and limit=${Math.max(20, Math.min(200, lines))} to read more.]`;
  }

  const tailMax = budget - headMax;
  let tail = buf.indexOf(10, buf.length - tailMax);
  if (tail < 0 || tail > buf.length - tailMax / 2) {
    tail = buf.length - tailMax;
    while (tail < buf.length && (buf[tail]! & 0xc0) === 0x80) tail++;
  } else {
    tail++;
  }
  const omitted = `${((tail - head) / 1024).toFixed(1)} KB (${buf.toString("utf8", head, tail).split("\n").length - 1} lines)`;
  return `${first}\n\n[... truncated ${omitted} for ${model}. ${hint} ...]\n\n${buf.toString("utf8", tail)}`;
}

type LocalToolBlock = { type?: string; text?: string; content?: unknown };

/** Pi keeps up to 50 KB of each tool result and can't cut inside one when it compacts, so one big file read could
 *  overflow a small local window (#4372, #6303). Under 64k each result gets 0.375 bytes per token of the window
 *  (6 KB at 16k), before Pi saves it. The results of one reply (`batch`) share twice that.
 *  `save` keeps the whole of cut output other than a file read in a temp file, as Pi does past 50 KB.
 *  Returns the replacement for Pi's `tool_result` hook. */
export function capLocalToolResult(
  event: { toolName?: string; parentToolCallId?: string; isError?: boolean; input?: { offset?: unknown }; content?: LocalToolBlock[]; details?: { fullOutputPath?: unknown } } | undefined,
  model: unknown,
  batch?: { calls: number; used: number },
  save?: (text: string) => string,
): { content: LocalToolBlock[] } | undefined {
  const contextWindow = (model as { contextWindow?: number } | null)?.contextWindow ?? 0;
  // A nested call's result goes to the script that made it, never to the model.
  if (!isLocalPiModel(model) || !(contextWindow > 0 && contextWindow < 65536) || event?.parentToolCallId || !Array.isArray(event?.content)) return;
  const texts = event.content.filter((block) => block?.type === "text" && typeof block.text === "string");
  const text = texts.map((block) => block.text).join("\n");
  const bytes = Buffer.byteLength(text);
  let maxBytes = Math.max(1536, Math.floor(contextWindow * 0.375));
  if (batch && batch.calls > 0) {
    // Results come one at a time. Each gets an even share of what is left.
    maxBytes = Math.max(768, Math.min(maxBytes, Math.floor((maxBytes * 2 - batch.used) / batch.calls--)));
    batch.used += Math.min(bytes, maxBytes);
  }
  if (bytes <= maxBytes) return;
  const kind = event.toolName === "read" && !event.isError ? "read"
    : event.toolName === "bash" || event.toolName === "powershell" ? "shell" : "other";
  const own = event.details?.fullOutputPath;
  const path = typeof own === "string" ? own : kind !== "read" && save ? save(text) : "";
  const cut = cutLocalToolText(text, maxBytes, contextWindow, kind, Math.max(1, Math.floor(Number(event.input?.offset)) || 1), path);
  return { content: event.content.flatMap((block) => (block === texts[0] ? [{ type: "text", text: cut }] : texts.includes(block) ? [] : [block])) };
}

/** Results saved before this cap, or under a bigger window, get the same fixed limits when sent (#4372).
 *  We don't guess the request's total size: a wrong guess starved chats and kept Pi from compacting them.
 *  The saved chat keeps them whole. Our local engines all use OpenAI's format. */
export function fitLocalRequestToolResults(
  payload: { messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> }> } | null | undefined,
  model: unknown,
): void {
  const contextWindow = (model as { contextWindow?: number } | null)?.contextWindow ?? 0;
  if (!isLocalPiModel(model) || !(contextWindow > 0 && contextWindow < 65536) || !Array.isArray(payload?.messages)) return;
  const cap = Math.max(1536, Math.floor(contextWindow * 0.375));
  const messages = payload.messages;
  for (const [i, message] of messages.entries()) {
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    const results: Array<{ content: string; tool_call_id?: string }> = [];
    for (let j = i + 1; messages[j]?.role === "tool"; j++) {
      if (typeof messages[j]!.content === "string") results.push(messages[j] as { content: string });
    }
    if (!results.some((result) => Buffer.byteLength(result.content) > cap)) continue;
    const batch = { calls: results.length, used: 0 };
    for (const result of results) {
      const call = message.tool_calls.find(({ id }) => id === result.tool_call_id)?.function;
      let input;
      try { input = JSON.parse(call?.arguments ?? "{}"); } catch {}
      const path = /Full output: (.+?)(?: — read it in smaller|\]\s*(?:\n|$))/.exec(result.content)?.[1];
      const capped = capLocalToolResult({ toolName: call?.name, input, content: [{ type: "text", text: result.content }], details: { fullOutputPath: path } }, model, batch);
      if (capped) result.content = capped.content[0]!.text!;
    }
  }
}

export const ROOM_PI_EXTENSION_SOURCE = String.raw`
const inspectCloudroomCommand = (${checkCommandSource("bash")});
const fitImages = (${fitImages.toString()});
const summarizeFromCache = (${summarizeFromCache.toString()});
const registerLocalProviders = (${registerLocalProviders.toString()});
const registerCloudroomProvider = (${registerCloudroomProvider.toString()});
const isLocalPiModel = (${isLocalPiModel.toString()});
const isLoopbackEndpoint = (${isLoopbackEndpoint.toString()});
const stripLocalReasoningEffort = (${stripLocalReasoningEffort.toString()});
const MAX_LOCAL_LENGTH_CONTINUES = ${MAX_LOCAL_LENGTH_CONTINUES};
const LOCAL_LENGTH_CONTINUE_PROMPT = ${JSON.stringify(LOCAL_LENGTH_CONTINUE_PROMPT)};
const fitLocalMaxTokens = (${fitLocalMaxTokens.toString()});
const shouldContinueLocalLength = (${shouldContinueLocalLength.toString()});
const fitLocalSystemPrompt = (${fitLocalSystemPrompt.toString()});
const fitLocalCompaction = (${fitLocalCompaction.toString()});
const cutLocalToolText = (${cutLocalToolText.toString()});
const capLocalToolResult = (${capLocalToolResult.toString()});
const fitLocalRequestToolResults = (${fitLocalRequestToolResults.toString()});
import { readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHILD_TO_BRIDGE_FD = 3;
const BRIDGE_TO_CHILD_FD = 4;

function writeLine(fd, message) {
  const line = JSON.stringify(message) + "\n";
  try {
    // Synchronous: tool results and fork replies must never interleave.
    writeSyncAll(fd, line);
  } catch {
    // The bridge is gone; nothing to report to.
  }
}

function writeSyncAll(fd, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/** Newline-only line reader (never readline: it splits on U+2028/U+2029). */
function readLines(input, onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  input.on("data", (chunk) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (;;) {
      const index = text.indexOf("\n", start);
      if (index === -1) {
        pending += text.slice(start);
        return;
      }
      const line = pending + text.slice(start, index);
      pending = "";
      start = index + 1;
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
}

// ---- JSON Schema → TypeBox (the Cloudroom tool definitions carry JSON Schema) ----

function toJsonSchemaObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Annotations and constraints TypeBox carries through to the schema the
 * model sees: descriptions, defaults, and the numeric/string keywords.
 */
const CARRIED_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
];
function annotations(schema) {
  const out = {};
  if (typeof schema.description === "string") out.description = schema.description;
  if (typeof schema.title === "string") out.title = schema.title;
  if (schema.default !== undefined) out.default = schema.default;
  if (Array.isArray(schema.examples)) out.examples = schema.examples;
  for (const keyword of CARRIED_KEYWORDS) {
    if (schema[keyword] !== undefined) out[keyword] = schema[keyword];
  }
  return out;
}

function toLiteral(value) {
  return ["string", "number", "boolean"].includes(typeof value) ? Type.Literal(value) : null;
}

function toEnumSchema(schema) {
  if (!Array.isArray(schema.enum) || schema.enum.length === 0) return null;
  const literals = schema.enum.map(toLiteral).filter(Boolean);
  if (literals.length === 0) return null;
  return literals.length === 1
    ? Type.Unsafe({ ...literals[0], ...annotations(schema) })
    : Type.Union(literals, annotations(schema));
}

function toObjectSchema(schema) {
  const properties = toJsonSchemaObject(schema.properties) ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const shape = {};
  for (const [key, value] of Object.entries(properties)) {
    const property = toJsonSchemaObject(value);
    if (!property) continue;
    const propertySchema = toTypeBoxSchema(property);
    shape[key] = required.has(key) ? propertySchema : Type.Optional(propertySchema);
  }
  const options = annotations(schema);
  if (schema.additionalProperties === false) options.additionalProperties = false;
  return Type.Object(shape, options);
}

function toTypedSchema(type, schema) {
  const options = annotations(schema);
  switch (type) {
    case "object":
      return toObjectSchema(schema);
    case "array": {
      const items = toJsonSchemaObject(schema.items);
      return Type.Array(items ? toTypeBoxSchema(items) : Type.Unknown(), options);
    }
    case "string":
      return Type.String(options);
    case "number":
      return Type.Number(options);
    case "integer":
      return Type.Integer(options);
    case "boolean":
      return Type.Boolean(options);
    case "null":
      return Type.Null(options);
    default:
      // JSON Schema is provider-owned here; unsupported shapes degrade.
      return Type.Unknown(options);
  }
}

function toTypeBoxSchema(schema) {
  const enumSchema = toEnumSchema(schema);
  if (enumSchema) return enumSchema;
  if (schema.const !== undefined) {
    const literal = toLiteral(schema.const);
    if (literal) return Type.Unsafe({ ...literal, ...annotations(schema) });
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key]) && schema[key].length > 0) {
      const variants = schema[key].map(toJsonSchemaObject).filter(Boolean).map(toTypeBoxSchema);
      if (variants.length > 0) return Type.Union(variants, annotations(schema));
    }
  }
  if (Array.isArray(schema.type)) {
    const variants = schema.type.map((type) => toTypedSchema(type, { ...schema, description: undefined }));
    return variants.length === 1 ? toTypedSchema(schema.type[0], schema) : Type.Union(variants, annotations(schema));
  }
  if (schema.type === undefined) {
    return schema.properties ? toObjectSchema(schema) : Type.Unknown(annotations(schema));
  }
  return toTypedSchema(schema.type, schema);
}

function buildParameters(inputSchema) {
  const schema = toJsonSchemaObject(inputSchema);
  return schema ? toTypeBoxSchema(schema) : Type.Object({});
}

// ---- the extension ----

export default function bbExtension(pi) {
  const reducedWindowModels = registerLocalProviders(pi, process.env.ROOM_PI_LOCAL_PROVIDERS);
  registerCloudroomProvider(pi, process.env.ROOM_PI_CLOUDROOM_PROVIDER);
  const toolsFile = process.env.PI_BB_TOOLS_FILE;
  const config = toolsFile ? JSON.parse(readFileSync(toolsFile, "utf8")) : { tools: [], commandGuardEnabled: true };
  const tools = Array.isArray(config?.tools) ? config.tools : [];
  const guardEnabled = config?.commandGuardEnabled !== false;
  // Pi repairs partial JSON as it streams. Never execute a local tool on a guessed argument.
  const argumentsByIndex = new Map();
  const incompleteCalls = new Set();
  let consecutiveLengthContinues = 0;
  let thinkingOff = false;
  let brokenToolCalls = 0;
  // The request to our own model that is out now, and the last one it answered. Compaction repeats that one.
  let sent, answered;
  // The bridge pauses routine compaction after it failed twice the same way (#5151).
  let compactionHeldUntil = 0;
  pi.on("input", () => {
    consecutiveLengthContinues = 0;
    thinkingOff = false;
    brokenToolCalls = 0;
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "assistant") {
      argumentsByIndex.clear();
      incompleteCalls.clear();
    }
  });
  pi.on("message_update", ({ assistantMessageEvent: part }, ctx) => {
    if (part.type !== "toolcall_delta" && part.type !== "toolcall_end") return;
    if (!isLocalPiModel(ctx.model) && !isLoopbackEndpoint(ctx.model?.baseUrl)) return;
    if (part.type === "toolcall_delta") {
      argumentsByIndex.set(part.contentIndex, (argumentsByIndex.get(part.contentIndex) ?? "") + part.delta);
    } else {
      const raw = argumentsByIndex.get(part.contentIndex);
      argumentsByIndex.delete(part.contentIndex);
      if (!raw) return;
      try {
        const args = JSON.parse(raw);
        if (!args || typeof args !== "object" || Array.isArray(args)) incompleteCalls.add(part.toolCall.id);
      } catch {
        incompleteCalls.add(part.toolCall.id);
      }
    }
  });
  pi.on("tool_call", event => {
    if (incompleteCalls.has(event.toolCallId)) {
      return { block: true, reason: "The tool arguments were incomplete. This call did not run. Send a smaller, complete JSON object." };
    }
    if (!guardEnabled || event.toolName !== "bash") return;
    const reason = inspectCloudroomCommand(event.input.command);
    if (reason) return { block: true, reason };
  });
  // The tool calls of the latest reply whose results are still to come, and the bytes the others took.
  let toolBatch = { calls: 0, used: 0 };
  const saveToolOutput = (text) => {
    const path = join(tmpdir(), "pi-output-" + randomBytes(8).toString("hex") + ".log");
    try {
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
      return path;
    } catch {
      return "";
    }
  };
  pi.on("tool_result", (event, ctx) => capLocalToolResult(event, ctx?.model, toolBatch, saveToolOutput));
  // Pi decides whether to retry from the final error text. Classify permanent
  // local failures before the generic HTTP 500 retry policy sees them.
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "assistant" && message.stopReason !== "error") brokenToolCalls = 0;
    if (message.role === "assistant") toolBatch = { calls: (message.content ?? []).filter((part) => part?.type === "toolCall").length, used: 0 };
    if (sent && message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
      const { input, output, cacheRead, cacheWrite } = message.usage, prompt = input + cacheRead + cacheWrite;
      // Only a prompt that mostly came from the cache is sure to be there again.
      answered = cacheRead * 2 > prompt ? { ...sent, tokens: prompt + output } : undefined;
    }
    if (message.role !== "assistant" || message.stopReason !== "error" || !isLocalPiModel(ctx.model)) return;
    const error = message.errorMessage ?? "";
    let errorMessage;
    const overflow = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(error);
    if (overflow) {
      // Preserve Pi's overflow marker so it can still compact and retry once.
      errorMessage = "The input (" + overflow[1] + " tokens) exceeds the available context size (" + overflow[2] + " tokens). Shorten the message or remove large attachments.";
    } else if (/invalid tool call arguments|error parsing tool call|failed to parse tool call/i.test(error)) {
      // The call never ran, so Pi asks the model again, once. Pi retries on the words "ended without".
      errorMessage = brokenToolCalls++
        ? "The local model returned invalid tool call arguments. Try a smaller operation or a different model."
        : "The tool call ended without valid arguments. Trying again…";
    } else if (/out of (?:device )?memory|outofdevicememory|cannot allocate memory|bad allocation|requires more system memory|insufficient memory/i.test(error)) {
      errorMessage = "The local model ran out of memory. Close other models or choose a smaller model.";
    } else if (/model name=.* failed to load|(?:failed|unable) to load (?:the )?model/i.test(error)) {
      errorMessage = "The local model failed to load. Check the model file and available memory.";
    } else if (/runner process has terminated|signal: killed/i.test(error)) {
      errorMessage = "The local model process stopped. Check available memory or choose a smaller model.";
    } else if (message.content?.length && isRetryableAssistantError(message) && !isContextOverflow(message, ctx.model.contextWindow)) {
      errorMessage = "The local model stopped mid-reply. Check the partial output before continuing.";
    }
    if (errorMessage) return { message: { ...message, errorMessage } };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (isLocalPiModel(ctx?.model)) {
      if (ctx.model.tools === false) return { systemPrompt: "You are a helpful assistant. You have no tools here: you can't read files or run commands." };
      return fitLocalSystemPrompt(event?.systemPromptOptions, ctx.model, event);
    }
  });
  pi.on("before_provider_request", (event, ctx) => {
    sent = undefined;
    const provider = ctx?.model?.provider;
    if (provider === "uncensored" || provider === "cloudroom") {
      fitImages(event.payload, provider);
      sent = { payload: event.payload, leaf: ctx.sessionManager.getLeafId(), provider, model: ctx.model.id, at: Date.now() };
    }
    if (isLocalPiModel(ctx?.model)) {
      stripLocalReasoningEffort(event.payload, ctx.model);
      fitLocalMaxTokens(event.payload, ctx.model);
      if (ctx.model.tools === false) {
        delete event.payload.tools;
        delete event.payload.tool_choice;
      }
      fitLocalRequestToolResults(event.payload, ctx.model);
      if (thinkingOff) Object.assign(event.payload, ["ollama", "lmstudio", "lm-studio"].includes(ctx.model.provider) ? { reasoning_effort: "none" } : { chat_template_kwargs: { enable_thinking: false } });
      // Strict chat templates (Gemma 3) refuse two user messages in a row. Pi sends those after a failed reply or a shortened chat.
      event.payload.messages = event.payload.messages?.reduce((all, message) => {
        if (message.role !== "user" || all.at(-1)?.role !== "user") return [...all, message];
        const parts = [all.pop(), message].flatMap(({ content }) => (typeof content === "string" ? { type: "text", text: content } : content));
        const text = parts.flatMap((part) => part.text ?? []).join("\n\n");
        return [...all, { role: "user", content: [...parts.filter((part) => part.type !== "text"), { type: "text", text }] }];
      }, []);
    }
  });
  const pendingToolCalls = new Map();
  let nextId = 0;
  let sessionContext = null;

  // Pi shortens a chat to its last 20,000 tokens and keeps 16,384 free. A small local model holds less, so a full chat
  // never recovered (#4322). Under 64k both sizes follow the model, unless the user set them. Pi reads the sizes only
  // from settings files, so wrap its reader, never an older wrapper: that one holds a closed session.
  const settings = SettingsManager.prototype;
  const readSizes = settings.getCompactionSettings.roomOriginal ?? settings.getCompactionSettings;
  settings.getCompactionSettings = function (active) {
    const sizes = readSizes.call(this, active);
    const model = active ?? sessionContext?.model;
    if (!isLocalPiModel(model) || !(model.contextWindow < 65536)) return sizes;
    const set = this.settings?.compaction;
    const own = { ...set, ...set?.modelOverrides?.[model.provider + "/" + model.id] };
    return {
      ...sizes,
      reserveTokens: own.reserveTokens ?? model.contextWindow / 4,
      keepRecentTokens: own.keepRecentTokens ?? model.contextWindow / 8,
    };
  };
  settings.getCompactionSettings.roomOriginal = readSizes;

  // Pi may cut right after messages the model never answered, such as a big paste, and summarize them unread. Cut before
  // them, or not at all. A failed or stopped reply is no answer, nor is a cut-off one Pi is about to retry.
  pi.on("session_before_compact", (event, ctx) => {
    const { preparation, branchEntries, customInstructions, reason, willRetry } = event;
    if (reason === "threshold" && Date.now() < compactionHeldUntil) return { cancel: true };
    if (!isLocalPiModel(ctx.model)) return summarizeFromCache(answered, event, ctx);
    const messages = branchEntries.filter(({ type, message }) => type === "message" && !["error", "aborted"].includes(message.stopReason));
    if (willRetry && messages.at(-1)?.message.role === "assistant") messages.pop();
    const first = messages[messages.findLastIndex(({ message }) => message.role !== "user") + 1];
    const summarized = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
    const at = summarized.indexOf(first?.message);
    if (at === 0) return { cancel: true };
    if (at > 0) {
      Object.assign(preparation, { firstKeptEntryId: first.id, messagesToSummarize: summarized.slice(0, at), turnPrefixMessages: [], isSplitTurn: false });
    }
    const modelKey = ctx.model?.provider && ctx.model?.id ? ctx.model.provider + "/" + ctx.model.id : "";
    if (reason === "overflow" || reducedWindowModels.has(modelKey)) {
      fitLocalCompaction(preparation, ctx.model, customInstructions);
    }
  });
  pi.on("session_compact", (_event, ctx) => {
    answered = undefined;
    if (ctx?.model?.provider && ctx?.model?.id) {
      reducedWindowModels.delete(ctx.model.provider + "/" + ctx.model.id);
    }
  });

  const onBridgeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (message.kind === "tool-result") {
      const pending = pendingToolCalls.get(message.id);
      if (!pending) return;
      pendingToolCalls.delete(message.id);
      if (message.isError) {
        pending.reject(new Error(toolErrorText(message.content) || "Tool call failed"));
      } else {
        pending.resolve({ content: message.content, details: {} });
      }
      return;
    }
    if (message.kind === "request") {
      void handleBridgeRequest(message);
    }
    if (message.kind === "compaction-hold") compactionHeldUntil = Number(message.until) || 0;
  };
  if (typeof Bun !== "undefined") {
    // pi ships as a Bun-compiled binary, and Bun's net.Socket cannot attach
    // to a borrowed stdio fd (the handle stays null and nothing is ever
    // read), so the bridge channel is read through Bun's file stream instead.
    void (async () => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      try {
        for await (const chunk of Bun.file(BRIDGE_TO_CHILD_FD).stream()) {
          const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
          let start = 0;
          for (;;) {
            const index = text.indexOf("\n", start);
            if (index === -1) {
              pending += text.slice(start);
              break;
            }
            const line = pending + text.slice(start, index);
            pending = "";
            start = index + 1;
            onBridgeLine(line.endsWith("\r") ? line.slice(0, -1) : line);
          }
        }
      } catch {
        // The bridge is gone; nothing to report to.
      }
    })();
  } else {
    // Non-blocking: libuv polls the pipe, so pi's process.exit is never held
    // up by an outstanding read; EOF (the bridge ended its writer) closes it.
    const bridgeIn = new Socket({ fd: BRIDGE_TO_CHILD_FD, readable: true, writable: false });
    bridgeIn.on("error", () => undefined);
    bridgeIn.unref();
    readLines(bridgeIn, onBridgeLine);
  }

  async function handleBridgeRequest(message) {
    try {
      const result = await runBridgeRequest(message);
      writeLine(CHILD_TO_BRIDGE_FD, { kind: "reply", id: message.id, result });
    } catch (error) {
      writeLine(CHILD_TO_BRIDGE_FD, {
        kind: "reply",
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function runBridgeRequest(message) {
    switch (message.method) {
      case "fork": {
        // Documented SessionManager API (docs/sdk.md, docs/session-format.md):
        // a full fork copies the source history, a checkpoint fork branches
        // at an entry. Both pick their own file name; the bridge names the
        // target, so the file is moved onto it. Both read the source file
        // and write only the new one.
        const forkedFile =
          message.checkpointId === undefined
            ? SessionManager.forkFrom(
                message.sourceFile,
                message.cwd,
                message.sessionDir,
              ).getSessionFile()
            : SessionManager.open(
                message.sourceFile,
                message.sessionDir,
                message.cwd,
              ).createBranchedSession(message.checkpointId);
        if (!forkedFile) {
          throw new Error("forked pi session was not persisted");
        }
        if (forkedFile !== message.targetFile) {
          renameSync(forkedFile, message.targetFile);
        }
        return { sessionFile: message.targetFile };
      }
      case "leaf":
        return { leafId: currentLeafId() };
      case "model-scope":
        return currentModelScope();
      default:
        throw new Error("unknown bridge request " + String(message.method));
    }
  }

  function currentLeafId() {
    return sessionContext?.sessionManager?.getLeafId?.() ?? null;
  }

  function currentModelScope() {
    return {
      scopedModelIds: (sessionContext?.scopedModels ?? []).map(
        ({ model }) => model.provider + "/" + model.id,
      ),
      defaultModelId: sessionContext?.model
        ? sessionContext.model.provider + "/" + sessionContext.model.id
        : null,
    };
  }

  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: buildParameters(tool.inputSchema),
      async execute(_toolCallId, params, signal) {
        nextId += 1;
        const id = "tc-" + String(nextId);
        const result = new Promise((resolve, reject) => {
          pendingToolCalls.set(id, { resolve, reject });
        });
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              const pending = pendingToolCalls.get(id);
              if (!pending) return;
              pendingToolCalls.delete(id);
              pending.reject(new Error("Tool call aborted"));
            },
            { once: true },
          );
        }
        writeLine(CHILD_TO_BRIDGE_FD, {
          kind: "tool-call",
          id,
          toolName: tool.name,
          arguments: params ?? {},
        });
        return result;
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    sessionContext = ctx;
    compactionHeldUntil = 0;
    writeLine(CHILD_TO_BRIDGE_FD, {
      kind: "model-scope",
      ...currentModelScope(),
    });
    // Pi's active-tool set is session state; a resumed or forked session can
    // predate the Cloudroom tools, so make sure every injected tool is active.
    if (tools.length > 0 && typeof pi.setActiveTools === "function") {
      const active = new Set(pi.getActiveTools?.() ?? []);
      let missing = false;
      for (const tool of tools) {
        if (!active.has(tool.name)) {
          active.add(tool.name);
          missing = true;
        }
      }
      if (missing) pi.setActiveTools([...active]);
    }
    writeLine(CHILD_TO_BRIDGE_FD, { kind: "ready" });
  });

  // The run's checkpoint, read in-process the moment the run ends: pi emits
  // this to extensions before it writes its own agent_end to stdout, and
  // before any continuation or compaction can move the leaf.
  pi.on("agent_end", async (event, ctx) => {
    sessionContext = ctx ?? sessionContext;
    let continuing = false;
    const next = shouldContinueLocalLength(
      event?.messages,
      ctx?.model,
      consecutiveLengthContinues,
      ctx?.hasPendingMessages?.() === true,
    );
    thinkingOff = next === "answer";
    if (typeof pi.sendMessage === "function" && next) {
      try {
        await pi.sendMessage(
          {
            customType: "length-continue",
            content: LOCAL_LENGTH_CONTINUE_PROMPT,
            display: false,
          },
          { deliverAs: "followUp" },
        );
        consecutiveLengthContinues += 1;
        continuing = true;
      } catch {
        continuing = false;
      }
    } else {
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      let lastStopReason;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "assistant") {
          lastStopReason = messages[i].stopReason;
          break;
        }
      }
      if (lastStopReason === "stop") {
        consecutiveLengthContinues = 0;
      }
    }
    writeLine(CHILD_TO_BRIDGE_FD, {
      kind: "agent-end-leaf",
      leafId: currentLeafId(),
      ...(continuing ? { continuing: true } : {}),
    });
  });
}

function toolErrorText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
`;
