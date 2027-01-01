import { useEffect } from "react";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { inNativeApp } from "@/lib/native-app";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

export type UpgradePrompt = "limit_notice" | "queue" | "queue_badge" | "capacity_card" | "capacity_badge" | "limit_link" | "plan_card" | "plan_card_pro" | "free_tip" | "auto_delete" | "try_cloud" | "new_thread_cloud" | "limit_notice_pack" | "mac_battery" | "mac_cpu" | "mac_memory" | "mac_heat" | "mac_disk" | "mac_network" | "moment_slept" | "moment_quit" | "moment_crowded" | "one_click_scan" | "account_menu" | "account_menu_buy" | "settings_account" | "analytics_credits" | "renewal_banner" | "uncensored_gate" | "locked_model" | "publish_site" | "cloud_disk" | "credits_empty" | "free_cap";
export type UpgradePromptDetail = "ineligible" | "confirm" | "signed_out" | "credits" | "plan" | "confirmed" | "dismissed";

export type CloudChoiceReason = "signed_out" | "agent_unsupported" | "agent_not_in_cloud" | "claude_not_connected" | "codex_not_connected" | "queue" | "region";
export type CloudChoiceAction = "picked_local" | "cloud_blocked" | "forced_local" | "switched_agent";

// Inside the native app, limits read neutral and nothing opens billing (App Review 3.1.3(f)).
export { inNativeApp };

export function reportUpgradePromptClick(where: UpgradePrompt, detail?: UpgradePromptDetail): void {
  report(where, "clicked", detail);
}

export function reportCloudChoice(action: CloudChoiceAction, reason: CloudChoiceReason | null): void {
  post("/api/v1/cloudroom/cloud-choice", { action, reason });
}

function report(where: UpgradePrompt, action: "viewed" | "clicked", detail?: UpgradePromptDetail): void {
  post("/api/v1/cloudroom/upgrade-prompt", detail ? { where, action, detail } : { where, action });
}

function post(path: string, body: object): void {
  void fetchWithAppSurface(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
}

export function useUpgradePromptViewed(where: UpgradePrompt | null, detail?: UpgradePromptDetail): void {
  useEffect(() => {
    if (where) report(where, "viewed", detail);
  }, [where, detail]);
}

const BILLING_URL = /(?: at)?\s*(?:https?:\/\/)?(?:www\.)?cloudroom\.dev\/billing\b/gi;
const SELLING_CLAUSE = /[,;:]?\s*(?:or\s+)?(?:upgrade|buy|get more|paid plans?|a paid plan|extra credits)[^.!?]*cloudroom\.dev\/billing\b[.!?]?/i;

/** Detects a website billing URL in a limit message and strips the raw URL so UI can show a clickable Upgrade button. */
export function splitUpgradeLink(message: string): { text: string; hasLink: boolean } {
  if (!BILLING_URL.test(message)) return { text: message, hasLink: false };
  BILLING_URL.lastIndex = 0;
  // In the native app the buying goes, not only the link: the clause that sells ("…, or upgrade or buy credits at
  // cloudroom.dev/billing."), or the whole sentence when that's all it says ("Paid plans get more: cloudroom.dev/billing.").
  // The rest stays, such as when a limit lifts ("They resume at midnight UTC.").
  if (inNativeApp()) {
    const kept = message.split(/(?<=[.!?])\s+/).flatMap((sentence) => {
      BILLING_URL.lastIndex = 0;
      if (!BILLING_URL.test(sentence)) return [sentence];
      const rest = sentence.replace(SELLING_CLAUSE, ".").trim();
      return rest.length > 1 && rest !== sentence ? [rest] : [];
    });
    BILLING_URL.lastIndex = 0;
    return { text: kept.join(" ").trim(), hasLink: false };
  }
  return { text: message.replace(BILLING_URL, "").replace(/\s+([.,;:])/g, "$1").trim(), hasLink: true };
}

/** The website's billing page, tagged with where it was opened (`from`): no button may link to billing without it
 *  (ADR 20261206-212135). `buy` opens the pay step for that many credits. */
export const billingUrl = (where: UpgradePrompt, buy?: number) => `https://www.cloudroom.dev/billing?${buy ? `buy=${buy}&` : ""}from=${where}`;

export function openUpgrade(where: UpgradePrompt, buy?: number): void {
  if (inNativeApp()) return;
  report(where, "clicked");
  openUrlInExternalBrowser(billingUrl(where, buy));
}
