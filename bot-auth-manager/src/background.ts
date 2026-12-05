// LinkedIn Session Manager — Service Worker (Manifest V3)

import { getApiConfig, normalizeBaseUrl } from "./apiClient";
import { getInbox, getViewer, sendMessage, type RelayInbox, type RelayResult } from "./linkedinRelay";

const ALARM = "cindy-relay-cron";
const LOCAL_ORIGINS = new Set(["http://localhost:3000", "http://127.0.0.1:3000"]);
const MIN_CRON_DELAY_MS = 5 * 60 * 1000;
const CRON_JITTER_MS = 60 * 1000;
let cronRunInProgress = false;
type ExternalMessage = { type: "LI_PING" } | { type: "LI_GET_INBOX" } | { type: "LI_SEND"; viewerUrn: string; conversationUrn: string; text: string };
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function storageGet(keys: string[]): Promise<Record<string, unknown>> { return new Promise((resolve) => chrome.storage.local.get(keys, resolve)); }

async function senderAllowed(origin: string | undefined): Promise<boolean> {
  if (!origin) return false;
  if (LOCAL_ORIGINS.has(origin)) return true;
  const values = await storageGet(["frontendOrigin"]);
  return typeof values.frontendOrigin === "string" && values.frontendOrigin.replace(/\/$/, "") === origin.replace(/\/$/, "");
}

async function backend(path: string, method = "POST", body?: unknown): Promise<Response> {
  const config = await getApiConfig();
  return fetch(`${normalizeBaseUrl(config.baseUrl)}${path}`, { method, headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true", ...(config.apiKey ? { "x-api-key": config.apiKey } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function liAtHash(): Promise<string | null> {
  const cookie = await chrome.cookies.get({ url: "https://www.linkedin.com/", name: "li_at" });
  if (!cookie?.value) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cookie.value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 8);
}
async function audit(caller: string, method: string, path: string, result: { status?: number; reason?: string; diagnostic?: string }, liAtHashValue: string | null, liAtDeleted: boolean): Promise<void> {
  const entry = { timestamp: new Date().toISOString(), client: "extension", caller, method, path, status: result.status ?? null, liAtDeleted, authRedirect: result.reason === "auth", diagnostic: result.diagnostic, liAtHash: liAtHashValue };
  console.info("[linkedin-audit]", JSON.stringify(entry));
  try { await backend("/api/debug/linkedin-audit", "POST", entry); } catch { /* best effort */ }
}
async function notifyAuthFailure(failedLiAtHash: string | null): Promise<void> { try { await backend("/api/cindy/relay/auth-failed", "POST", { liAtHash: failedLiAtHash }); } catch { /* best effort */ } }
async function relayResult<T>(caller: string, path: string, action: () => Promise<RelayResult<T>>): Promise<RelayResult<T>> {
  const beforeHash = await liAtHash();
  if (!beforeHash) {
    const result: RelayResult<T> = { ok: false, reason: "auth", status: 401 };
    await audit(caller, caller === "send" ? "POST" : "GET", path, result, null, true);
    await notifyAuthFailure(null);
    return result;
  }
  let result = await action();
  const afterHash = await liAtHash();
  const liAtDeleted = !afterHash;
  if (liAtDeleted) result = { ok: false, reason: "auth", status: result.status || 401 };
  await audit(caller, caller === "send" ? "POST" : "GET", path, result, beforeHash, liAtDeleted);
  if (!result.ok && result.reason === "auth") await notifyAuthFailure(beforeHash);
  return result;
}
async function heartbeat(): Promise<void> { try { await backend("/api/cindy/relay/heartbeat"); } catch { /* backend may start later */ } }
function scheduleRelayAlarm(): void { chrome.alarms.create(ALARM, { when: Date.now() + MIN_CRON_DELAY_MS + Math.floor(Math.random() * (CRON_JITTER_MS + 1)) }); }
async function getInboxViaRelay(): Promise<RelayResult<RelayInbox>> {
  const viewer = await relayResult("inbox-get-viewer", "/voyager/api/me", () => getViewer());
  if (!viewer.ok) return viewer;
  return relayResult("inbox-get", "/voyager/api/voyagerMessagingGraphQL/graphql", () => getInbox(viewer.data.viewerUrn));
}
async function runRelayCron(): Promise<void> {
  if (cronRunInProgress) return;
  cronRunInProgress = true;
  try {
    await heartbeat();
    const status = await backend("/api/cindy/inbox/cron", "GET");
    const cron = await status.json() as { relayCronEnabled?: boolean };
    if (!cron.relayCronEnabled) return;
    const inbox = await getInboxViaRelay();
    if (!inbox.ok) return;
    const planResponse = await backend("/api/cindy/relay/inbox", "POST", inbox.data);
    if (!planResponse.ok) return;
    const plan = await planResponse.json() as { toSend?: Array<{ conversationUrn: string; messageId: string; messageText: string; senderName: string; senderUrn: string; replyText: string }> };
    for (const item of plan.toSend ?? []) {
      await sleep(5_000 + Math.floor(Math.random() * 15_001));
      await heartbeat();
      const sent = await relayResult("send", "/voyager/api/voyagerMessagingDashMessengerMessages", () => sendMessage(inbox.data.viewerUrn, item.conversationUrn, item.replyText));
      if (!sent.ok) { if (sent.reason === "auth") return; continue; }
      await backend("/api/cindy/relay/sent", "POST", item);
    }
  } catch (error) { console.warn("[cindy-relay] cron cycle failed", error instanceof Error ? error.message : "unknown error"); }
  finally { cronRunInProgress = false; scheduleRelayAlarm(); }
}

chrome.runtime.onInstalled.addListener(() => { console.log("[LinkedIn Session] Extension installed."); scheduleRelayAlarm(); void heartbeat(); });
chrome.runtime.onStartup.addListener(() => { scheduleRelayAlarm(); void heartbeat(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) void runRelayCron(); });
chrome.runtime.onMessage.addListener((message: { type: string }, _sender, sendResponse) => {
  if (message.type === "GET_ACTIVE_TAB_URL") { chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => sendResponse({ url: tabs[0]?.url ?? "" })); return true; }
  return false;
});
chrome.runtime.onMessageExternal.addListener((message: ExternalMessage, sender, sendResponse) => {
  void (async () => {
    if (!(await senderAllowed(sender.origin))) { sendResponse({ ok: false, reason: "unauthorized" }); return; }
    if (message.type === "LI_PING") { await heartbeat(); sendResponse({ ok: true }); return; }
    if (message.type === "LI_GET_INBOX") { await heartbeat(); sendResponse(await getInboxViaRelay()); return; }
    if (message.type === "LI_SEND") {
      if (!message.viewerUrn || !message.conversationUrn || !message.text) { sendResponse({ ok: false, reason: "invalid" }); return; }
      await heartbeat();
      sendResponse(await relayResult("send", "/voyager/api/voyagerMessagingDashMessengerMessages", () => sendMessage(message.viewerUrn, message.conversationUrn, message.text)));
      return;
    }
    sendResponse({ ok: false, reason: "unsupported" });
  })().catch(() => sendResponse({ ok: false, reason: "network" }));
  return true;
});
