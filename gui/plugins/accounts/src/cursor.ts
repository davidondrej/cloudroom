import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  cursorAuthFile,
  execPortableFile,
  findCliExecutable,
  readCursorAuth,
} from "@cloudroom/process-utils";
import { z } from "zod";
import type { UsageWindow } from "./contract.js";
import { SignInAgainError } from "./tokens.js";

// Added Cursor accounts run on user API keys, Cursor's own way to use a second account side by side. A key is swapped for
// a short-lived token, which reads the account, plan, and usage the way the Mac's own login does (provider-acp).
const API = "https://api2.cursor.sh";
const TIMEOUT_MS = 15_000;

export const cursorSecretSchema = z.object({ apiKey: z.string().min(1) });
export const isCursorKey = (key: string) => /^[\x21-\x7e]{1,4096}$/.test(key);

/** What a Local Cursor run on an added account gets. The memory store keeps the key's tokens out of the Mac's Keychain,
 *  where Cursor would otherwise save them over the Mac's own login. */
export const cursorEnv = (apiKey: string) => ({
  CURSOR_API_KEY: apiKey,
  AGENT_CLI_CREDENTIAL_STORE: "memory",
});

async function exchange(apiKey: string): Promise<string> {
  const response = await fetch(`${API}/auth/exchange_user_api_key`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403)
    throw new SignInAgainError("Cursor rejected this API key. Add a new one.");
  if (!response.ok)
    throw new Error(`Cursor is unavailable (HTTP ${response.status}).`);
  return z
    .object({ accessToken: z.string().min(1) })
    .parse(await response.json()).accessToken;
}

async function dashboard(token: string, method: string): Promise<unknown> {
  const response = await fetch(
    `${API}/aiserver.v1.DashboardService/${method}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: "{}",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (response.status === 401)
    throw new SignInAgainError("Cursor signed this account out.");
  if (!response.ok)
    throw new Error(`Cursor didn't answer (HTTP ${response.status}).`);
  return response.json();
}

const meSchema = z.object({
  email: z.string().nullish(),
  authId: z.string().nullish(),
});
const amount = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .nullish();
const planSchema = z.object({
  planInfo: z
    .object({
      planName: z.string().nullish(),
      includedUsagePeriod: z.string().nullish(),
      includedUsageResetsAt: amount,
    })
    .nullish(),
});

async function account(token: string) {
  const [me, plan] = await Promise.all([
    dashboard(token, "GetMe").then((raw) => meSchema.catch({}).parse(raw)),
    dashboard(token, "GetPlanInfo").then(
      (raw) => planSchema.catch({}).parse(raw),
      () => ({ planInfo: null }),
    ),
  ]);
  return {
    email: me.email || null,
    plan: plan.planInfo?.planName || null,
    accountKey: me.authId ? `cursor:${me.authId}` : null,
  };
}

/** The account a key belongs to. Throws when Cursor rejects the key. */
export const cursorAccount = async (apiKey: string) =>
  account(await exchange(apiKey));

const usageSchema = z.object({
  billingCycleStart: amount,
  billingCycleEnd: amount,
  planUsage: z
    .object({
      totalPercentUsed: z.number().nullish(),
      autoPercentUsed: z.number().nullish(),
      apiPercentUsed: z.number().nullish(),
    })
    .nullish(),
  spendLimitUsage: z
    .object({
      overallLimit: amount,
      overallUsed: amount,
      individualLimit: amount,
      individualUsed: amount,
    })
    .nullish(),
});

/** The same bars as the Mac's own Cursor login (provider-acp's provider-maintenance.ts). */
export async function cursorUsage(apiKey: string): Promise<UsageWindow[]> {
  const token = await exchange(apiKey);
  const [usage, { planInfo }] = await Promise.all([
    dashboard(token, "GetCurrentPeriodUsage").then((raw) => usageSchema.parse(raw)),
    dashboard(token, "GetPlanInfo").then(
      (raw) => planSchema.catch({}).parse(raw),
      () => ({ planInfo: null }),
    ),
  ]);
  const { billingCycleStart: start, billingCycleEnd: end } = usage;
  // The X Subscription has one weekly pool and no 3P pool, and caps extra spend per calendar month (UTC).
  const weekly = planInfo?.includedUsagePeriod
    ? planInfo.includedUsagePeriod === "INCLUDED_USAGE_PERIOD_WEEKLY"
    : start != null && end != null && end > start && end - start <= 8 * 86_400_000;
  const resetsAt = (weekly && planInfo?.includedUsageResetsAt) || (end ?? null);
  const windows: UsageWindow[] = [];
  const percent = (value: number) => Math.max(0, Math.min(100, value));
  // Cursor's own models and 3P models use separate pools (F#5982); the 3P bar is display only, like the Mac's.
  const auto = weekly ? null : usage.planUsage?.autoPercentUsed;
  const api = weekly ? null : usage.planUsage?.apiPercentUsed;
  const total = auto != null && api != null ? auto : usage.planUsage?.totalPercentUsed;
  if (total != null)
    windows.push({ label: weekly ? "Weekly limit" : "Plan usage", usedPercent: percent(total), resetsAt });
  if (auto != null && api != null)
    windows.push({ label: "Plan · 3P", usedPercent: percent(api), resetsAt, model: "3p" });
  const spend = usage.spendLimitUsage;
  const limit = spend?.overallLimit ?? spend?.individualLimit;
  const used =
    spend?.overallLimit != null ? spend.overallUsed : spend?.individualUsed;
  const now = new Date();
  if (limit)
    windows.push({
      label: "On-demand spend",
      usedPercent: percent(((used ?? 0) / limit) * 100),
      resetsAt: weekly ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) : resetsAt,
      // A reached cap pauses only paid extra usage. The weekly pool still works.
      ...(weekly ? { model: "spend" } : {}),
    });
  return windows;
}

/** Grok Build keeps its own login of the same account. Its 1.x has no `whoami`: that login is no Cursor account. */
const grokStatusSchema = z.object({
  isAuthenticated: z.boolean(),
  userInfo: z.object({ email: z.string().nullish() }).nullish(),
});
async function localGrokStatus() {
  const grok = findCliExecutable("grok");
  if (!grok) return { signedIn: false, email: null };
  const { stdout } = await execPortableFile(grok, ["whoami", "--format", "json"], {
    timeoutMs: TIMEOUT_MS,
  });
  const status = grokStatusSchema.parse(JSON.parse(stdout));
  return { signedIn: status.isAuthenticated, email: status.userInfo?.email ?? null };
}

/** Whether this computer's Cursor CLI, or else Grok Build (`grokOnly`: Cloud can't use its login), holds a login, plus
 *  its email when Cursor answers. */
export async function localCursorStatus(): Promise<{ signedIn: boolean; email: string | null; grokOnly?: boolean }> {
  // Linux and Windows: auth.json, or the OS secret store its marker points to (#3304, #3498).
  const token = cursorAuthFile()
    ? await readCursorAuth().then((saved) =>
        typeof saved?.accessToken === "string" ? saved.accessToken : null,
      )
    : process.platform === "darwin"
      ? await promisify(execFile)(
          "/usr/bin/security",
          [
            "find-generic-password",
            "-a",
            "cursor-user",
            "-s",
            "cursor-access-token",
            "-w",
          ],
          { timeout: 10_000 },
        ).then(
          (result) => result.stdout.trim() || null,
          () => null,
        )
      : null;
  if (!token)
    return localGrokStatus().then(
      (grok) => ({ ...grok, grokOnly: grok.signedIn }),
      () => ({ signedIn: false, email: null }),
    );
  return { signedIn: true, email: (await account(token).catch(() => null))?.email ?? null };
}

/** The email of the Mac's own Cursor CLI login, or null when signed out or unreachable. */
export const localCursorEmail = async (): Promise<string | null> =>
  (await localCursorStatus()).email;
