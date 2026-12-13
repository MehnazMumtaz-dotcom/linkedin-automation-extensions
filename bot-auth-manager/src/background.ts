// LinkedIn Session Manager — Service Worker (Manifest V3)
//
// The extension is Cindy's only LinkedIn client: every LinkedIn request runs
// inside the user's own logged-in LinkedIn tab (see linkedinRelay.ts), so the
// session is never copied to a server and LinkedIn has no reason to log it out.

import { getApiConfig, normalizeBaseUrl } from "./apiClient";
import { getInbox, getViewer, linkedinTabCount, sendMessage, type RelayInbox, type RelayResult } from "./linkedinRelay";

const ALARM = "cindy-relay-cron";
const NEXT_DUE_KEY = "cindyRelayNextDueAt";
const LOCAL_ORIGINS = new Set(["http://localhost:3000", "http://127.0.0.1:3000"]);
const MIN_CRON_INTERVAL_MS = 5 * 60 * 1000;
const CRON_JITTER_MS = 60 * 1000;
let cronRunInProgress = false;

type ExternalMessage =
  | { type: "LI_PING" }
  | { type: "LI_STATUS" }
  | { type: "LI_GET_INBOX" }
  | { type: "LI_ACCOUNT" }
  | { type: "LI_RUN_NOW" }
  | { type: "LI_SEND"; viewerUrn?: string; conversationUrn: string; text: string };

type PlannedReply = { conversationUrn: string; messageId: string; messageText: string; senderName: string; senderUrn: string; replyText: string };
type PlannedFollowUp = { recordId: string; target: string; messageText: string; followUpNumber: number; userName: string };
type CronSummary = { trigger: "alarm" | "manual"; skipped?: string; unread?: number; repliesSent: number; repliesFailed: number; followUpsSent: number; followUpsFailed: number; error?: string };

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function storageGet(keys: string[]): Promise<Record<string, unknown>> { return new Promise((resolve) => chrome.storage.local.get(keys, resolve)); }
function storageSet(values: Record<string, unknown>): Promise<void> { return new Promise((resolve) => chrome.storage.local.set(values, () => resolve())); }

async function senderAllowed(origin: string | undefined): Promise<boolean> {
  if (!origin) return false;
  if (LOCAL_ORIGINS.has(origin)) return true;
  const values = await storageGet(["frontendOrigin"]);
  return typeof values.frontendOrigin === "string" && values.frontendOrigin.replace(/\/$/, "") === origin.replace(/\/$/, "");
}

async function backend(path: string, method = "POST", body?: unknown, timeoutMs = 60_000): Promise<Response> {
  const config = await getApiConfig();
  return fetch(`${normalizeBaseUrl(config.baseUrl)}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true", ...(config.apiKey ? { "x-api-key": config.apiKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Adds a line to Cindy's Activity Log in the dashboard (best effort). */
async function relayLog(message: string, type: "info" | "success" | "error" | "warning" = "info"): Promise<void> {
  try { await backend("/api/cindy/relay/log", "POST", { message, type }, 10_000); } catch { /* backend may be down */ }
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
  try { await backend("/api/debug/linkedin-audit", "POST", entry, 10_000); } catch { /* best effort */ }
}

async function notifyAuthFailure(failedLiAtHash: string | null): Promise<void> {
  try { await backend("/api/cindy/relay/auth-failed", "POST", { liAtHash: failedLiAtHash }, 10_000); } catch { /* best effort */ }
}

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

async function heartbeat(): Promise<boolean> {
  try { return (await backend("/api/cindy/relay/heartbeat", "POST", undefined, 10_000)).ok; } catch { return false; }
}

/** Inbox plus this Chrome's li_at hash, so the backend can tell whether it belongs to the saved session. */
async function getInboxViaRelay(): Promise<RelayResult<RelayInbox & { liAtHash: string | null }>> {
  const viewer = await relayResult("inbox-get-viewer", "/voyager/api/me", () => getViewer());
  if (!viewer.ok) return viewer;
  const inbox = await relayResult("inbox-get", "/voyager/api/voyagerMessagingGraphQL/graphql", () => getInbox(viewer.data.viewerUrn));
  if (!inbox.ok) return inbox;
  for (const thread of inbox.data.threads ?? []) {
    await audit("thread-get", "GET", "/voyager/api/voyagerMessagingGraphQL/graphql", thread, await liAtHash(), false);
  }
  return { ...inbox, data: { ...inbox.data, liAtHash: await liAtHash() } };
}

/** Who is logged in to LinkedIn in this Chrome, plus the li_at hash so the backend can match it to the saved session. */
async function getAccountViaRelay() {
  const viewer = await relayResult("account-get-viewer", "/voyager/api/me", () => getViewer());
  if (!viewer.ok) return viewer;
  return { ok: true as const, status: viewer.status, data: { viewerUrn: viewer.data.viewerUrn, liAtHash: await liAtHash(), ...(viewer.data.account ?? {}) } };
}

async function sendViaRelay(viewerUrn: string | undefined, target: string, text: string): Promise<RelayResult<null>> {
  let viewer = viewerUrn;
  if (!viewer) {
    const resolved = await relayResult("send-get-viewer", "/voyager/api/me", () => getViewer());
    if (!resolved.ok) return resolved;
    viewer = resolved.data.viewerUrn;
  }
  return relayResult("send", "/voyager/api/voyagerMessagingDashMessengerMessages", () => sendMessage(viewer!, target, text));
}

function describeFailure(result: { reason?: string; status?: number; diagnostic?: string }): string {
  if (result.reason === "auth") return "LinkedIn is logged out in this Chrome";
  if (result.status) return `LinkedIn returned HTTP ${result.status}${result.diagnostic ? ` (${result.diagnostic})` : ""}`;
  if (result.diagnostic === "page-context") return "the LinkedIn tab was not available";
  return "network error";
}

// ── Cron ──────────────────────────────────────────────────────────────────────
// A 1-minute repeating alarm wakes the worker; the actual inbox check runs only
// when the configured interval (minimum 5 minutes) has passed. A repeating
// alarm survives service-worker restarts, unlike a one-shot alarm that had to
// be re-armed in a `finally` block that never ran if the worker was killed.

function ensureAlarm(): void {
  chrome.alarms.get(ALARM, (alarm) => {
    if (!alarm || !alarm.periodInMinutes) chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  });
}

// ── Delivery confirmations ───────────────────────────────────────────────────
// A message LinkedIn accepted must reach the backend's records, or it looks
// unsent and goes out again. Each confirmation is kept until the backend takes
// it (it may be restarting); both endpoints ignore a repeat.
const UNCONFIRMED_KEY = "cindyUnconfirmedSends";
type Confirmation = { path: string; body: unknown };

async function unconfirmed(): Promise<Confirmation[]> {
  const values = await storageGet([UNCONFIRMED_KEY]);
  return Array.isArray(values[UNCONFIRMED_KEY]) ? values[UNCONFIRMED_KEY] as Confirmation[] : [];
}

/** True once nothing is left to report. */
async function flushConfirmations(): Promise<boolean> {
  let queue = await unconfirmed();
  while (queue.length) {
    try {
      const response = await backend(queue[0].path, "POST", queue[0].body);
      // 400/404: the record is gone or unusable, so retrying cannot help.
      if (!response.ok && response.status !== 400 && response.status !== 404) return false;
    } catch {
      return false;
    }
    queue = queue.slice(1);
    await storageSet({ [UNCONFIRMED_KEY]: queue });
  }
  return true;
}

async function confirmSent(path: string, body: unknown): Promise<void> {
  await storageSet({ [UNCONFIRMED_KEY]: [...await unconfirmed(), { path, body }] });
  for (let attempt = 1; attempt <= 3 && !(await flushConfirmations()); attempt += 1) await sleep(3_000);
}

async function runRelayCron(trigger: "alarm" | "manual"): Promise<CronSummary> {
  const summary: CronSummary = { trigger, repliesSent: 0, repliesFailed: 0, followUpsSent: 0, followUpsFailed: 0 };
  if (cronRunInProgress) return { ...summary, skipped: "busy" };
  cronRunInProgress = true;
  let intervalMs = MIN_CRON_INTERVAL_MS;
  try {
    await heartbeat();
    const status = await backend("/api/cindy/inbox/cron", "GET", undefined, 15_000);
    const cron = await status.json() as { relayCronEnabled?: boolean; intervalSeconds?: number; engine?: string };
    intervalMs = Math.max(MIN_CRON_INTERVAL_MS, (Number(cron.intervalSeconds) || 0) * 1000);
    if (cron.engine && cron.engine !== "extension") return { ...summary, skipped: "python-engine" };
    if (trigger === "alarm" && !cron.relayCronEnabled) return { ...summary, skipped: "cron-off" };

    if (!(await flushConfirmations())) {
      summary.error = "an earlier message could not be saved yet; nothing was sent, to avoid sending it twice";
      await relayLog(`Cron run postponed: ${summary.error}.`, "error");
      return summary;
    }

    const inbox = await getInboxViaRelay();
    if (!inbox.ok) {
      summary.error = describeFailure(inbox);
      await relayLog(`Inbox check failed: ${summary.error}`, "error");
      return summary;
    }

    const unread = inbox.data.threads?.filter((thread) => !thread.ok) ?? [];
    if (unread.length) await relayLog(`Could not load the earlier messages of ${unread.length} chat(s) (LinkedIn HTTP ${unread[0].status}) — only the latest one is used.`, "error");

    const planResponse = await backend("/api/cindy/relay/inbox", "POST", { ...inbox.data, trigger }, 180_000);
    const plan = await planResponse.json().catch(() => ({})) as { toSend?: PlannedReply[]; followUps?: PlannedFollowUp[]; summary?: { returnedUnread?: number }; error?: string };
    if (!planResponse.ok) {
      summary.error = plan.error || `backend returned HTTP ${planResponse.status}`;
      await relayLog(`Could not prepare replies: ${summary.error}`, "error");
      return summary;
    }
    summary.unread = plan.summary?.returnedUnread ?? 0;

    for (const item of plan.toSend ?? []) {
      // Human-like pause between messages; also keeps LinkedIn rate limits happy.
      await sleep(5_000 + Math.floor(Math.random() * 10_001));
      await heartbeat();
      const sent = await sendViaRelay(inbox.data.viewerUrn, item.conversationUrn, item.replyText);
      if (!sent.ok) {
        summary.repliesFailed += 1;
        await relayLog(`Reply to ${item.senderName} was NOT sent: ${describeFailure(sent)}`, "error");
        if (sent.reason === "auth") return summary;
        continue;
      }
      summary.repliesSent += 1;
      await confirmSent("/api/cindy/relay/sent", item);
    }

    for (const followUp of plan.followUps ?? []) {
      await sleep(5_000 + Math.floor(Math.random() * 10_001));
      await heartbeat();
      const sent = await sendViaRelay(inbox.data.viewerUrn, followUp.target, followUp.messageText);
      if (!sent.ok) {
        summary.followUpsFailed += 1;
        await relayLog(`Follow-up #${followUp.followUpNumber} to ${followUp.userName} was NOT sent: ${describeFailure(sent)}`, "error");
        if (sent.reason === "auth") return summary;
        continue;
      }
      summary.followUpsSent += 1;
      await confirmSent("/api/cindy/relay/followup-sent", { recordId: followUp.recordId, followUpNumber: followUp.followUpNumber });
    }
    return summary;
  } catch (error) {
    summary.error = error instanceof Error ? error.message : "unknown error";
    console.warn("[cindy-relay] cron cycle failed", summary.error);
    await relayLog(`Cron run failed: ${summary.error}`, "error");
    return summary;
  } finally {
    cronRunInProgress = false;
    await storageSet({ [NEXT_DUE_KEY]: Date.now() + intervalMs + Math.floor(Math.random() * (CRON_JITTER_MS + 1)) });
  }
}

async function onAlarmTick(): Promise<void> {
  // Cheap local heartbeat so the dashboard knows the extension is alive.
  await heartbeat();
  const values = await storageGet([NEXT_DUE_KEY]);
  const nextDue = typeof values[NEXT_DUE_KEY] === "number" ? values[NEXT_DUE_KEY] as number : 0;
  if (Date.now() < nextDue) return;
  await runRelayCron("alarm");
}

// ── Status (for the dashboard's "Test connection") — makes no LinkedIn request ─
async function status(): Promise<{ version: string; loggedIn: boolean; linkedinTabs: number; backendReachable: boolean; backendUrl: string }> {
  const config = await getApiConfig();
  return {
    version: chrome.runtime.getManifest().version,
    loggedIn: Boolean(await liAtHash()),
    linkedinTabs: await linkedinTabCount(),
    backendReachable: await heartbeat(),
    backendUrl: normalizeBaseUrl(config.baseUrl),
  };
}

chrome.runtime.onInstalled.addListener(() => { console.log("[LinkedIn Session] Extension installed."); ensureAlarm(); void heartbeat(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); void heartbeat(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM) void onAlarmTick(); });
ensureAlarm();

chrome.runtime.onMessage.addListener((message: { type: string }, _sender, sendResponse) => {
  if (message.type === "GET_ACTIVE_TAB_URL") { chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => sendResponse({ url: tabs[0]?.url ?? "" })); return true; }
  return false;
});

chrome.runtime.onMessageExternal.addListener((message: ExternalMessage, sender, sendResponse) => {
  void (async () => {
    if (!(await senderAllowed(sender.origin))) { sendResponse({ ok: false, reason: "unauthorized" }); return; }
    switch (message.type) {
      case "LI_PING":
        void heartbeat();
        sendResponse({ ok: true, data: { version: chrome.runtime.getManifest().version } });
        return;
      case "LI_STATUS":
        sendResponse({ ok: true, data: await status() });
        return;
      case "LI_GET_INBOX":
        void heartbeat();
        sendResponse(await getInboxViaRelay());
        return;
      case "LI_ACCOUNT":
        sendResponse(await getAccountViaRelay());
        return;
      case "LI_SEND":
        if (!message.conversationUrn || !message.text) { sendResponse({ ok: false, reason: "invalid" }); return; }
        void heartbeat();
        sendResponse(await sendViaRelay(message.viewerUrn, message.conversationUrn, message.text));
        return;
      case "LI_RUN_NOW": {
        if (cronRunInProgress) { sendResponse({ ok: false, reason: "busy" }); return; }
        await relayLog("Manual run started from the dashboard");
        const summary = await runRelayCron("manual");
        sendResponse(summary.error ? { ok: false, reason: "run-failed", diagnostic: summary.error, data: summary } : { ok: true, data: summary });
        return;
      }
      default:
        sendResponse({ ok: false, reason: "unsupported" });
    }
  })().catch(() => sendResponse({ ok: false, reason: "network" }));
  return true;
});
