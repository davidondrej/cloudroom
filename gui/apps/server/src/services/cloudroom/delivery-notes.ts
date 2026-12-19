import { resolveClaudeAutoCompactWindowForCloud } from "./host-bridge.js";
import { cloudPromptLimit, feature, type Capabilities } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";

// Agent-only notes appended after a Cloud prompt: Cloud Credits use and the Burn Guard. Split out of delivery.ts.

/** A note for a sandbox agent's next prompt once the account has used 80 %, then 95 %, of its Cloud Credits, plan
 *  and packs together (#610). Reads only the usage the app already caches, never asking the website. It sits in the
 *  agent-only custom instructions envelope, which every app and the phone already hide from the user. */
function creditsNote(rt: CloudRuntime, threadId: string, coreUrl: string, capabilities: Capabilities): { note: string; level: number } | null {
  const sandbox = sandboxThread(coreUrl), usage = sandbox ? rt.sandboxes.planUsage(false) : null;
  if (!sandbox || !usage || usage.credits === null) return null;
  const total = usage.creditsLimit + usage.extraCreditsTotal;
  const left = Math.max(0, usage.creditsLimit - usage.credits) + usage.extraCredits;
  const used = total > 0 ? 1 - left / total : 1, level = used >= 0.95 ? 95 : used >= 0.8 ? 80 : 0;
  const entry = rt.state(threadId);
  // Usage that falls back (old usage ages out, a pack) lowers the level, so a later climb tells again.
  if (level < entry.creditsTold) entry.creditsTold = level;
  // A VPS thread uses no credits; placement the app hasn't heard from the website gets no note, and no lookup.
  if (level <= entry.creditsTold || !rt.sandboxes.knownInCloud(sandbox)) return null;
  const check = feature(capabilities, "credits_usage") ? " Run `room-cli usage` before a big fan-out." : "";
  return { level, note: `<cloudroom_custom_instructions>\n[Cloud Credits] This account has used ${Math.floor(used * 100)}% of its Cloud Credits (${Math.floor(left).toLocaleString("en-US")} left). When none are left, its Cloud sandboxes stop, even mid-turn. Don't start sandboxes it doesn't need.${check}\n</cloudroom_custom_instructions>` };
}

/** Dynamic Burn Coach note when this Cloud thread family is running hot/bursting (rides on the 10-min usage poll,
 *  zero extra website calls; 60-min cooldown or 2x escalation). */
export function burnCoachNote(rt: CloudRuntime, threadId: string, sandbox?: string): { note: string; sent: () => void } | null {
  const family = sandbox ?? threadId;
  const burn = rt.sandboxes.burnCoach(family);
  if (!burn) return null;
  const now = Date.now(), entry = rt.state(threadId);
  const due = entry.burnToldAt === 0 || now - entry.burnToldAt >= 60 * 60_000 || (entry.burnToldCredits > 0 && burn.credits >= entry.burnToldCredits * 2);
  if (!due) return null;
  const kids = burn.subagents > 0 ? ` across ${burn.subagents.toLocaleString("en-US")} subagent${burn.subagents === 1 ? "" : "s"}` : "";
  const top = burn.programs?.length ? ` (top CPU: ${burn.programs.slice(0, 3).join(", ")})` : "";
  const sent = () => {
    entry.burnToldAt = now;
    entry.burnToldCredits = burn.credits;
  };
  const advice = sandbox
    ? "Batch remaining work into fewer workers, use --shared-sandbox for read-only work, and run full builds once in the parent."
    : "Use fewer Cloud workers. Check for duplicate builds and background jobs before starting more.";
  return { sent, note: `<cloudroom_custom_instructions>\n[Cloud Credits — Burn Guard] This thread family burned ~${burn.credits.toLocaleString("en-US")} credits in the last hour${kids}${top}. ${advice} Run \`room-cli usage ${family}\` for details.\n</cloudroom_custom_instructions>` };
}

/** The agent-only text after a prompt: its workspace hint if it fits, then the Cloud Credits and Burn Guard notes if
 *  they fit too. A level counts as told only once its note goes out. A built-in command typed alone (`/clear`) gets
 *  no note: the four that skip custom instructions. Cloud refuses them as picked commands, so only their text can tell. */
export function promptContext(rt: CloudRuntime, threadId: string, coreUrl: string, capabilities: Capabilities, typed: string, text: string, hint: string | null): string | null {
  const fits = (context: string) => Buffer.byteLength(`${text}\n\n${context}`, "utf8") <= cloudPromptLimit(capabilities);
  let context = hint && fits(hint) ? hint : null;
  if (/^\/(?:compact|clear|teleport|context)$/.test(typed.trim())) return context;
  const credits = creditsNote(rt, threadId, coreUrl, capabilities);
  const withCredits = credits && [context, credits.note].filter(Boolean).join("\n\n");
  if (credits && withCredits && fits(withCredits)) {
    rt.state(threadId).creditsTold = credits.level;
    context = withCredits;
  }
  const sandbox = sandboxThread(coreUrl);
  const coach = sandbox && rt.sandboxes.knownInCloud(sandbox) ? burnCoachNote(rt, threadId, sandbox) : null;
  const withCoach = coach && [context, coach.note].filter(Boolean).join("\n\n");
  if (coach && withCoach && fits(withCoach)) {
    coach.sent();
    context = withCoach;
  }
  return context;
}

/** Claude Code's auto-compact window for a Cloud thread, when its Core takes one. */
export async function autoCompactOption(rt: CloudRuntime, threadId: string, capabilities: { auto_compact_window?: boolean }, harness: string | undefined, model: string): Promise<{ auto_compact_window?: number }> {
  if (!capabilities.auto_compact_window || harness !== "claude-code") return {};
  const window = await resolveClaudeAutoCompactWindowForCloud(threadId, rt.host.getThread(threadId)?.projectId, model, (m, e, meta) => rt.host.warn(m, e, meta));
  return window === undefined ? {} : { auto_compact_window: window };
}
