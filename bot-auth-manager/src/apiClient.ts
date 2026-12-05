import { FetchedCookies, ApiConfig, SessionFingerprint } from "./types";

export const DEFAULT_BASE_URL = "http://localhost:3005";

// The backend validates the cookies against LinkedIn before saving, which can
// take a while on a slow connection — but it must never hang forever.
const REQUEST_TIMEOUT_MS = 90_000;

// ── Config storage ────────────────────────────────────────────────────────────

/** Strip whitespace, trailing slashes and an accidental trailing "/api". */
export function normalizeBaseUrl(raw: string): string {
  let url = (raw || "").trim();
  if (!url) return DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/api$/i, "");
  return url;
}

export async function getApiConfig(): Promise<ApiConfig> {
  return new Promise((resolve) => {
    chrome.storage.local.get(["baseUrl", "apiKey", "frontendOrigin"], (result) => {
      resolve({
        baseUrl: normalizeBaseUrl((result["baseUrl"] as string) || DEFAULT_BASE_URL),
        // An empty key is valid (the backend only checks it when API_KEY is set),
        // so never substitute a made-up default that would cause 401s.
        apiKey: typeof result["apiKey"] === "string" ? (result["apiKey"] as string) : "",
        frontendOrigin: typeof result["frontendOrigin"] === "string" ? (result["frontendOrigin"] as string).trim() : ""
      });
    });
  });
}

export async function saveApiConfig(config: ApiConfig): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set(
      { baseUrl: normalizeBaseUrl(config.baseUrl), apiKey: config.apiKey.trim(), frontendOrigin: config.frontendOrigin?.trim() ?? "" },
      resolve
    );
  });
}

// ── API calls ─────────────────────────────────────────────────────────────────

function describeHttpError(status: number, body: string): string {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error?: string; message?: string };
    detail = parsed.error || parsed.message || body;
  } catch {
    /* not JSON (e.g. an HTML error page) */
    if (/<html/i.test(body)) detail = "the server returned an HTML page instead of JSON — check the Backend URL";
  }
  detail = (detail || "").slice(0, 300);

  if (status === 401) return `Unauthorized (401) — the API key in Settings does not match the backend API_KEY. ${detail}`;
  if (status === 404) return `Not found (404) — check that the Backend URL points to the Node service (port 3005). ${detail}`;
  if (status === 413) return "Request too large (413) — check proxy/body-size limits in front of the backend.";
  return `Server error ${status}: ${detail}`;
}

async function sendOnce(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PATCH /api/bots/:collection/update-session
 * Replaces the stored session cookies for the given bot collection.
 * Retries once on a transient network error or 502/503/504.
 */
export async function replaceCookiesInBackend(
  fetched: FetchedCookies,
  collection: string,
  config: ApiConfig,
  fingerprint: SessionFingerprint,
): Promise<{ success: boolean; message: string }> {
  const url = `${normalizeBaseUrl(config.baseUrl)}/api/bots/${encodeURIComponent(collection)}/update-session`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    // Skips ngrok's browser warning page when Base URL is an ngrok tunnel
    "ngrok-skip-browser-warning": "true"
  };
  if (config.apiKey) {
    headers["x-api-key"] = config.apiKey;
  }

  // Only send non-empty cookies — keeps the payload small and clean.
  const cookies: Record<string, string> = {};
  for (const [k, v] of Object.entries(fetched.cookies)) {
    if (v !== null && v !== "") cookies[k] = v;
  }

  const init: RequestInit = {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      cookies,
      fetchedAt: fetched.fetchedAt,
      passcode: fetched.passcode,
      fingerprint,
      status: "active"
    })
  };

  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await sendOnce(url, init);

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        lastError = describeHttpError(response.status, errText);
        if (attempt === 1 && [502, 503, 504].includes(response.status)) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        return { success: false, message: lastError };
      }

      const data = (await response.json().catch(() => ({}))) as { message?: string };
      return { success: true, message: data.message ?? "Updated successfully" };
    } catch (err) {
      const isTimeout = err instanceof DOMException && err.name === "AbortError";
      lastError = isTimeout
        ? `Timed out after ${REQUEST_TIMEOUT_MS / 1000}s waiting for ${normalizeBaseUrl(config.baseUrl)}`
        : `Network error — cannot reach ${normalizeBaseUrl(config.baseUrl)}. Is the backend running and is the Backend URL correct? (${String(err)})`;
      if (attempt === 1 && !isTimeout) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
    }
  }
  return { success: false, message: lastError };
}
