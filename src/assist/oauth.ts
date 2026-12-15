const AUTH_URL = "https://openrouter.ai/auth";
const KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
const PENDING_STORAGE = "blossom.oauth";
export const KEY_STORAGE = "blossom.openrouter-key";

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function randomToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** Web Crypto exists only in secure contexts, so plain HTTP on a LAN has to paste a key. */
export function canUseOAuth(): boolean {
  return globalThis.crypto?.subtle !== undefined;
}

/** Opens OpenRouter in a new tab, so the painting in this one is never navigated away from. */
export async function startOAuth(): Promise<void> {
  const verifier = randomToken();
  const state = randomToken();
  localStorage.setItem(PENDING_STORAGE, JSON.stringify({ verifier, state }));
  const url = new URL(AUTH_URL);
  url.searchParams.set("callback_url", `${location.origin}${location.pathname}`);
  url.searchParams.set("code_challenge", await codeChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("key_label", "Blossom");
  url.searchParams.set("state", state);
  window.open(url, "_blank");
}

/** Runs in the tab OpenRouter redirected to. Storing the key notifies the painting's tab. */
export async function completeOAuth(code: string, state: string | null): Promise<void> {
  const raw = localStorage.getItem(PENDING_STORAGE);
  localStorage.removeItem(PENDING_STORAGE);
  const pending = raw === null ? null : (JSON.parse(raw) as { verifier: string; state: string });
  if (pending === null || pending.state !== state) {
    throw new Error("This connection attempt did not start here. Try connecting again.");
  }
  const response = await fetch(KEYS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      code_verifier: pending.verifier,
      code_challenge_method: "S256",
    }),
  });
  if (!response.ok) throw new Error("OpenRouter did not issue a key. Try connecting again.");
  const { key } = (await response.json()) as { key?: unknown };
  if (typeof key !== "string" || key === "") throw new Error("OpenRouter did not issue a key.");
  localStorage.setItem(KEY_STORAGE, key);
}
