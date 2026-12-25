// Sign-in through the system browser (phone roadmap Phase 5): Google refuses sign-in inside web views. The app opens
// the website's /m with a PKCE challenge; the relay answers `cloudroom://signin?code=…`, and the WebView's first load
// spends that code with the verifier, so only this app can use it.
import { Platform } from "react-native";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { signInReturn } from "./rules";

const VERIFIER = "cloudroom.signin.verifier";
const CONSENT = "cloudroom.ai-consent";

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export type SignIn = { code: string; verifier: string } | { error: string } | { cancelled: true };

/**
 * Opens the website's sign-in in the system browser sheet. The verifier is saved first: Android may kill the app while
 * the browser is open, and the code then arrives at a fresh start (`finishFromLink`). The sheet shares the browser's
 * login on purpose, so the website shows whose account it is before it signs the app in ("Continue as").
 */
export async function signIn(site: string): Promise<SignIn> {
  const verifier = hex(Crypto.getRandomBytes(32));
  const challenge = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier);
  await SecureStore.setItemAsync(VERIFIER, JSON.stringify({ verifier, at: Date.now() }));
  const result = await WebBrowser.openAuthSessionAsync(`${site}/m?app=${challenge}&os=${Platform.OS === "ios" ? "ios" : "android"}`, "cloudroom://signin");
  if (result.type !== "success") return { cancelled: true };
  return finishFromLink(result.url);
}

/**
 * The code or error from a `cloudroom://signin` link, with the saved verifier. `fromLink`: it came as a link, not from
 * the sheet; without a pending sign-in it is a leftover (Android can replay an old link) and is ignored.
 */
export async function finishFromLink(url: string, fromLink = false): Promise<SignIn> {
  const answer = signInReturn(url);
  if (!answer) return fromLink ? { cancelled: true } : { error: "unknown" };
  if (fromLink && !(await SecureStore.getItemAsync(VERIFIER).catch(() => null))) return { cancelled: true };
  if ("error" in answer) return answer;
  // Kept until the exchange works (clearVerifier): a late answer from an earlier, cancelled sheet must not use up the
  // verifier the current attempt needs. The relay refuses the code that doesn't match it.
  const saved = await SecureStore.getItemAsync(VERIFIER).catch(() => null);
  // No age limit here: the relay's code lasts 60 s, and a sheet left open for a while still gets a fresh one.
  let verifier: unknown;
  try {
    ({ verifier } = JSON.parse(saved ?? "{}") as { verifier?: unknown });
  } catch {}
  if (typeof verifier !== "string") return { error: "expired" };
  return { code: answer.code, verifier };
}

export const clearVerifier = () => SecureStore.deleteItemAsync(VERIFIER).catch(() => undefined);

/** The WebView's first load after sign-in: a POST that spends the code (`/__app-signin` on the relay). The header marks
 *  the app's own load (no browser form can send it); Android's WebView drops headers on a POST and relies on
 *  `Sec-Fetch-Site: none` instead. */
export const firstLoad = (app: string, code: string, verifier: string) => ({
  uri: `${app}/__app-signin`,
  method: "POST",
  body: `code=${code}&verifier=${verifier}`,
  headers: { "content-type": "application/x-www-form-urlencoded", "x-cloudroom-app": "1" },
});

/** Messages go to the picked agent's AI provider (App Review 5.1.2(i)): asked once per disclosure version. */
export const hasConsent = async () => (await SecureStore.getItemAsync(CONSENT).catch(() => null)) === "2";
export const giveConsent = () => SecureStore.setItemAsync(CONSENT, "2");
