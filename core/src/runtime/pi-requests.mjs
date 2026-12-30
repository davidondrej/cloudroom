// What Pi sends to Cloudroom's own models. Core's pi-context.ts and the app's room-pi-extension.ts share this file.
// The app copies each function with toString(), so each stands alone, with no named functions inside.

/** Our proxy takes 4.5 MiB a request and Uncensored 10 images, but Pi resends every image a chat has read (#3829, #5166).
 *  Swaps the oldest images in this request for a note until it fits, and returns how many. The saved chat keeps them.
 *  A model re-reads the chat from the first change on, and one swap per new screenshot meant that on every step. So past a
 *  limit it swaps down to half, and it replays the chat request by request, so the same images stay swapped later. */
export function fitImages(payload, provider) {
  const messages = payload?.messages;
  if (!Array.isArray(messages) || (provider !== "uncensored" && provider !== "cloudroom")) return 0;
  const [name, maxImages] = provider === "uncensored" ? ["Uncensored", 10] : ["Cloudroom", Infinity];
  const maxBytes = 4 * 1024 * 1024;
  const seen = [], fresh = [];
  let omitted = 0, bytes = Buffer.byteLength(JSON.stringify({ ...payload, messages: [] }));
  for (const [index, message] of messages.entries()) {
    bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    for (const part of Array.isArray(message.content) ? message.content : []) {
      // Anthropic's format also puts a read tool's images inside its tool_result.
      for (const item of part?.type === "tool_result" && Array.isArray(part.content) ? part.content : [part]) {
        if (item?.type === "image_url" || item?.type === "image") fresh.push(item);
      }
    }
    // Pi sent a request before each reply, and sends one now. The limits only count there.
    if (index < messages.length - 1 && messages[index + 1].role !== "assistant") continue;
    if (seen.length + fresh.length > maxImages || bytes > maxBytes) {
      for (;;) {
        const left = seen.length + fresh.length;
        // Images the model has not answered yet go only when they can't fit.
        if (!left || (seen.length ? left <= maxImages / 2 && bytes <= maxBytes * 0.75 : left <= maxImages && bytes <= maxBytes)) break;
        const image = seen.shift() ?? fresh.shift();
        bytes -= JSON.stringify(image).length;
        delete image.image_url;
        delete image.source;
        Object.assign(image, { type: "text", text: `[Earlier image omitted to fit ${name}'s request limit.]` });
        bytes += JSON.stringify(image).length;
        omitted++;
      }
    }
    seen.push(...fresh.splice(0));
  }
  return omitted;
}

/** Pi compacts by sending the chat again as new text. None of that comes from the prompt cache, and it cuts every tool
 *  result to 2,000 characters. This repeats `last`, the chat's last answered request, word for word, then adds that answer
 *  and one message that asks for the summary. So nearly all of it is cached, and the model sees the whole chat.
 *  Returns nothing when that can't work. Pi then compacts its own way. */
export async function summarizeFromCache(last, { preparation, branchEntries, customInstructions, signal }, { model, modelRegistry }) {
  // Providers drop an idle prompt after about 5 minutes.
  if (!last || last.provider !== model?.provider || last.model !== model.id || Date.now() - last.at > 300_000) return;
  const sent = branchEntries.findIndex(({ id }) => id === last.leaf);
  const kept = branchEntries.findIndex(({ id }) => id === preparation.firstKeptEntryId);
  if (sent < 0 || kept < 0) return;
  // The answer to that request: the model's reply and its tool results.
  const since = [];
  for (const [index, { type, message }] of branchEntries.entries()) {
    if (index <= sent || !["message", "custom_message", "branch_summary"].includes(type)) continue;
    if (message?.role === "toolResult") {
      // Pi keeps the newest messages after the summary, so the start of each result is enough here.
      since.push({ ...message, content: message.content.map((part) => ({ type: "text", text: part.type === "text" ? part.text.slice(0, 2_000) : "[image]" })) });
    } else if (message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
      since.push(message);
    } else if (index < kept) {
      return; // Pi is about to drop something this request would not show the model.
    } else {
      break; // Pi keeps the rest.
    }
  }
  // 262,144 tokens hold the prompt and the answer, and thinking counts as answer.
  const maxTokens = Math.min(model.maxTokens, 262_144 - last.tokens - 2_000 - since.length * 800);
  if (maxTokens < 6_000) return;
  const ask = `Pause the task. This chat is about to be shortened. Write a checkpoint that replaces its older messages, so another model can continue the work without them.

- Reply with the checkpoint only. Don't call tools. Think briefly.
- Cover the whole chat. If it starts with an earlier checkpoint, keep what still matters from it.
- The last few messages stay in the chat. Don't retell them.
- For finished work, keep what was wrong, what changed, and how it was checked.
- Keep exact file paths, function names, commands, numbers, and error messages.

Use this exact format:

## Goal
[What the user wants. List each task if there are several.]

## Constraints & Preferences
- [What the user asked for or ruled out, and why, or "(none)"]

## Progress
### Done
- [x] [Finished work]

### In Progress
- [ ] [Current work]

### Blocked
- [Open problems, or "(none)"]

## Key Decisions
- **[Decision]**: [Why]

## Next Steps
1. [What comes next, in order]

## Critical Context
- [Data, examples, or references needed to continue, or "(none)"]${customInstructions ? `\n\nAlso focus on: ${customInstructions}` : ""}`;
  // Core gives a compaction 10 minutes. A stuck request must leave time for Pi's own way.
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]), maxTokens, cacheRetention: "none" };
  // Assigned on its own line: a bundler wraps a function inside an object literal in a helper the app's copy doesn't have.
  options.onPayload = (payload) => {
    const next = {
      ...last.payload,
      ...("max_tokens" in payload && { max_tokens: maxTokens }),
      ...("max_completion_tokens" in payload && { max_completion_tokens: maxTokens }),
      messages: [...last.payload.messages, ...payload.messages],
    };
    // Lower reasoning effort for compaction so thinking doesn't eat the summary token budget.
    if (model.provider === "uncensored" || "reasoning_effort" in next) {
      next.reasoning_effort = next.reasoning_effort === "none" ? "none" : "low";
    }
    if (next.output_config && typeof next.output_config === "object" && !Array.isArray(next.output_config) && next.output_config.effort) {
      next.output_config = { ...next.output_config, effort: "low" };
    }
    if (next.thinking && typeof next.thinking === "object" && !Array.isArray(next.thinking) && next.thinking.type === "enabled" && typeof next.thinking.budget_tokens === "number") {
      next.thinking = { ...next.thinking, budget_tokens: Math.min(next.thinking.budget_tokens, Math.max(1_024, Math.floor(maxTokens / 4))) };
    }
    return next;
  };
  let reply;
  try {
    reply = await modelRegistry.complete(model, { messages: [...since, { role: "user", content: ask, timestamp: Date.now() }] }, options);
  } catch {
    return;
  }
  const text = reply.content.flatMap((part) => (part.type === "text" ? part.text : [])).join("\n");
  // A cut-off answer, a tool call, or anything but the full checkpoint must never replace the chat.
  const start = text.search(/^## Goal\b/m);
  if (reply.stopReason !== "stop" || start < 0 || !/^## Next Steps\b/m.test(text.slice(start))) return;
  let summary = text.slice(start).trim();
  // Pi lists the chat's files after its summaries. It carries that list over only from summaries it wrote itself.
  const earlier = branchEntries.findLast(({ type }) => type === "compaction")?.details;
  const changed = new Set([...preparation.fileOps.written, ...preparation.fileOps.edited, ...(earlier?.modifiedFiles ?? [])]);
  const modifiedFiles = [...changed].sort();
  const readFiles = [...new Set([...preparation.fileOps.read, ...(earlier?.readFiles ?? [])])].filter((path) => !changed.has(path)).sort();
  if (readFiles.length) summary += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
  if (modifiedFiles.length) summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
  const { firstKeptEntryId, tokensBefore } = preparation;
  return { compaction: { summary, firstKeptEntryId, tokensBefore, usage: reply.usage, details: { readFiles, modifiedFiles } } };
}
