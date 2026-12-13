export type RelayDiagnostic = "conversation" | "mailbox" | "tracking" | "csrf" | "message" | "page-context" | "unknown";
export type RelayResult<T> = { ok: true; data: T; status: number } | { ok: false; reason: "auth" | "http" | "network"; status?: number; diagnostic?: RelayDiagnostic };

export type ThreadFetch = { ok: boolean; status: number };
export type RelayInbox = { viewerUrn: string; rawInbox: unknown; threads?: ThreadFetch[] };

const LINKEDIN = "https://www.linkedin.com";
const AUTH_PATHS = ["/login", "/authwall", "/checkpoint", "/challenge", "/platform-change", "/uas/"];
const INBOX_QUERY_ID = "messengerConversations.0d5e6781bbee71c3e51c8843c6519f48";
const MESSAGES_QUERY_ID = "messengerMessages.5846eeb71c981f11e0134cb6626cc314";
const MAX_THREADS = 5;

let queue: Promise<unknown> = Promise.resolve();
let lastRelayAt = 0;

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function isAuthUrl(url: string): boolean { return AUTH_PATHS.some((path) => url.includes(path)); }

async function serial<T>(work: () => Promise<T>): Promise<T> {
  const task = queue.then(async () => {
    const spacing = 2_000 + Math.floor(Math.random() * 1_200);
    const remaining = Math.max(0, lastRelayAt + spacing - Date.now());
    if (remaining) await delay(remaining);
    try { return await work(); } finally { lastRelayAt = Date.now(); }
  });
  queue = task.then(() => undefined, () => undefined);
  return task;
}

function chromeTabsQuery(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]> {
  return new Promise((resolve) => chrome.tabs.query(queryInfo, resolve));
}

function waitForTab(tabId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); reject(new Error("LinkedIn tab did not finish loading")); }, 30_000);
    const listener = (updatedTabId: number, change: { status?: string }) => {
      if (updatedTabId === tabId && change.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error("LinkedIn tab was closed"));
        return;
      }
      if (tab?.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    });
  });
}

/**
 * Picks the user's own LinkedIn tab to run requests in.
 *  - Chrome's Memory Saver "discards" background tabs; scripts cannot run in a
 *    discarded tab, so it is reloaded first instead of failing.
 *  - A tab sitting on the login/checkpoint page cannot make API calls; it is
 *    sent to /messaging/ (LinkedIn bounces it back to login if logged out).
 *  - A background tab is opened only when no LinkedIn tab exists at all, and
 *    it is then reused, so repeated cron runs never pile up tabs.
 */
async function linkedinTab(): Promise<chrome.tabs.Tab> {
  const tabs = (await chromeTabsQuery({ url: [`${LINKEDIN}/*`] })).filter((tab) => typeof tab.id === "number");
  const usable = tabs.filter((tab) => !tab.discarded && !isAuthUrl(tab.url ?? ""));
  const ready = usable.find((tab) => tab.status === "complete") ?? usable[0];
  if (ready) {
    if (ready.status !== "complete") await waitForTab(ready.id!);
    return ready;
  }
  const existing = tabs[0];
  if (existing && typeof existing.id === "number") {
    if (existing.discarded) await chrome.tabs.reload(existing.id);
    else await chrome.tabs.update(existing.id, { url: `${LINKEDIN}/messaging/` });
    await delay(500);
    await waitForTab(existing.id);
    return existing;
  }
  // The tab we opened earlier may now show Chrome's error page (offline) and
  // so no longer match linkedin.com — reuse it instead of opening a new tab on
  // every cron run. Kept in session storage: tab ids are reused after a
  // browser restart and must never point at an unrelated tab.
  const own = await rememberedRelayTab();
  if (own && typeof own.id === "number") {
    await chrome.tabs.update(own.id, { url: `${LINKEDIN}/messaging/` });
    await delay(500);
    await waitForTab(own.id);
    return own;
  }
  const created = await chrome.tabs.create({ url: `${LINKEDIN}/messaging/`, active: false });
  if (typeof created.id !== "number") throw new Error("Could not create LinkedIn relay tab");
  await chrome.storage.session.set({ [RELAY_TAB_KEY]: created.id });
  await waitForTab(created.id);
  return created;
}

const RELAY_TAB_KEY = "cindyRelayTabId";

async function rememberedRelayTab(): Promise<chrome.tabs.Tab | null> {
  const stored = await chrome.storage.session.get(RELAY_TAB_KEY);
  const id = stored[RELAY_TAB_KEY];
  if (typeof id !== "number") return null;
  try {
    return await chrome.tabs.get(id);
  } catch {
    return null; // the user closed it
  }
}

/** Number of LinkedIn tabs open in this Chrome profile (no LinkedIn request). */
export async function linkedinTabCount(): Promise<number> {
  return (await chromeTabsQuery({ url: [`${LINKEDIN}/*`] })).length;
}

type PageRequest = { url: string; method: "GET" | "POST"; body?: string; accept?: string };
type PageResponse = { ok: boolean; status: number; auth: boolean; data?: unknown; diagnostic?: RelayDiagnostic };

/**
 * Runs the request inside the LinkedIn tab. A GET is retried once when the tab
 * disappears or navigates mid-request. A POST (sending a message) is never
 * retried once the script was injected: LinkedIn may already have delivered
 * it, and a retry would send the reply twice.
 */
async function executeInLinkedInTab(request: PageRequest): Promise<PageResponse> {
  const attempts = request.method === "GET" ? 2 : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let tab: chrome.tabs.Tab;
    try {
      tab = await linkedinTab();
    } catch (error) {
      console.warn("[cindy-relay] LinkedIn tab unavailable", error instanceof Error ? error.message : error);
      if (attempt < attempts) { await delay(1_500); continue; }
      return { ok: false, status: 0, auth: false, diagnostic: "page-context" };
    }
    try {
      const result = await runInTab(tab.id!, request);
      if (result) return result;
    } catch (error) {
      console.warn("[cindy-relay] Script injection failed", error instanceof Error ? error.message : error);
    }
    if (attempt < attempts) await delay(1_500);
  }
  return { ok: false, status: 0, auth: false, diagnostic: "page-context" };
}

async function runInTab(tabId: number, request: PageRequest): Promise<PageResponse | undefined> {
  const injected = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (input: PageRequest): Promise<PageResponse> => {
      const authPaths = ["/login", "/authwall", "/checkpoint", "/challenge", "/platform-change", "/uas/"];
      const isAuth = (url: string) => authPaths.some((path) => url.includes(path));
      const classifyFailure = (body: string): RelayDiagnostic => {
        const detail = body.toLowerCase();
        if (/conversation|thread|messageurn/.test(detail)) return "conversation";
        if (/mailbox|profileurn|profile urn/.test(detail)) return "mailbox";
        if (/tracking/.test(detail)) return "tracking";
        if (/csrf|jsession/.test(detail)) return "csrf";
        if (/page.instance|page-instance|page context/.test(detail)) return "page-context";
        if (/body|content|text/.test(detail)) return "message";
        return "unknown";
      };
      const jsession = document.cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("JSESSIONID="))?.slice("JSESSIONID=".length) ?? "";
      const csrf = jsession.replace(/^\"(.*)\"$/, "$1");
      if (!csrf || isAuth(location.pathname)) return { ok: false, status: 401, auth: true };
      const meta = (name: string): string => document.querySelector(`meta[name="${name}"]`)?.getAttribute("content")?.trim() ?? "";
      const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
      const displayWidth = window.screen?.width || window.innerWidth || 1366;
      const displayHeight = window.screen?.height || window.innerHeight || 768;
      let clientVersion = "1.13.43299";
      try {
        const application = JSON.parse(meta("applicationInstance"));
        if (typeof application?.version === "string" && /^\d+\.\d+\.\d+$/.test(application.version)) clientVersion = application.version;
      } catch { /* use the stable fallback when the page omits this metadata */ }
      const path = location.pathname;
      const pageKey = meta("pageKey")
        || (path.startsWith("/messaging") ? "d_flagship3_messaging"
          : path.startsWith("/feed") ? "d_flagship3_feed"
            : path.startsWith("/search") ? "d_flagship3_search_srp_all"
              : path.startsWith("/in/") ? "d_flagship3_profile_view_base"
                : "d_flagship3_feed");
      const pageInstanceId = meta("clientPageInstanceId");
      const pageInstance = pageInstanceId ? `urn:li:page:${pageKey};${pageInstanceId}` : "";
      const liTrack = JSON.stringify({
        clientVersion,
        mpVersion: clientVersion,
        osName: "web",
        timezoneOffset: -new Date().getTimezoneOffset() / 60,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        deviceFormFactor: uaData?.mobile ? "MOBILE" : "DESKTOP",
        mpName: "voyager-web",
        displayDensity: window.devicePixelRatio || 1,
        displayWidth,
        displayHeight,
      });
      try {
        const response = await fetch(input.url, {
          method: input.method,
          credentials: "include",
          redirect: input.method === "GET" ? "follow" : "manual",
          headers: {
            Accept: input.accept ?? "application/json",
            "csrf-token": csrf,
            "x-li-lang": "en_US",
            "x-restli-protocol-version": "2.0.0",
            "x-li-track": liTrack,
            ...(pageInstance ? { "x-li-page-instance": pageInstance } : {}),
            ...(input.method === "POST" ? { "Content-Type": "text/plain;charset=UTF-8", "x-li-sync": "=true" } : {}),
          },
          body: input.body,
        });
        const auth = response.status === 401
          || isAuth(response.url || "")
          || response.type === "opaqueredirect"
          || (response.status >= 300 && response.status < 400);
        if (auth) return { ok: false, status: response.status || 401, auth: true };
        if (!response.ok) return { ok: false, status: response.status, auth: false, diagnostic: classifyFailure(await response.text()) };
        const text = await response.text();
        let data: unknown = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        return { ok: true, status: response.status, auth: false, data };
      } catch {
        return { ok: false, status: 0, auth: false };
      }
    },
    args: [request],
  });
  return injected[0]?.result as PageResponse | undefined;
}

function normalizeProfileUrn(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("urn:li:fsd_profile:")) return value;
  if (value.startsWith("urn:li:fs_miniProfile:")) return value.replace("urn:li:fs_miniProfile:", "urn:li:fsd_profile:");
  if (value.startsWith("urn:li:fs_profile:")) return value.replace("urn:li:fs_profile:", "urn:li:fsd_profile:");
  return null;
}

function profileUrn(payload: unknown): string | null {
  // LinkedIn has returned the viewer identity under both profileUrn and
  // entityUrn, including inside miniProfile/profile wrappers.
  const seen = new WeakSet<object>();
  const find = (value: unknown, depth = 0): string | null => {
    if (!value || typeof value !== "object" || depth > 8 || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["profileUrn", "entityUrn", "dashEntityUrn", "objectUrn"]) {
      const urn = normalizeProfileUrn(record[key]);
      if (urn) return urn;
    }
    for (const child of Object.values(record)) {
      const urn = find(child, depth + 1);
      if (urn) return urn;
    }
    return null;
  };
  return find(payload);
}

export type ViewerAccount = { name: string; headline: string; publicIdentifier: string; pictureUrl: string };

/** Name/headline/photo of the logged-in member, read from the same /voyager/api/me answer. */
export function viewerAccount(payload: unknown): ViewerAccount | null {
  const seen = new Set<unknown>();
  const find = (value: unknown, depth: number): Record<string, any> | null => {
    if (!value || typeof value !== "object" || depth > 6 || seen.has(value)) return null;
    seen.add(value);
    const rec = value as Record<string, any>;
    if (typeof rec.firstName === "string" && typeof rec.publicIdentifier === "string") return rec;
    for (const child of Object.values(rec)) {
      const hit = find(child, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  const mini = find(payload, 0);
  if (!mini) return null;
  const vector = mini.picture?.["com.linkedin.common.VectorImage"] ?? mini.picture ?? mini.profilePicture?.displayImageReference?.vectorImage;
  const artifacts = Array.isArray(vector?.artifacts) ? [...vector.artifacts].sort((a: any, b: any) => (a?.width ?? 0) - (b?.width ?? 0)) : [];
  const pick = artifacts.find((a: any) => (a?.width ?? 0) >= 200) ?? artifacts[artifacts.length - 1];
  return {
    name: [mini.firstName, mini.lastName].filter((x: unknown) => typeof x === "string" && x).join(" "),
    headline: typeof mini.occupation === "string" ? mini.occupation : typeof mini.headline === "string" ? mini.headline : "",
    publicIdentifier: mini.publicIdentifier,
    pictureUrl: vector?.rootUrl && pick?.fileIdentifyingUrlPathSegment ? `${vector.rootUrl}${pick.fileIdentifyingUrlPathSegment}` : "",
  };
}

export async function getViewer(): Promise<RelayResult<{ viewerUrn: string; account: ViewerAccount | null }>> {
  return serial(async () => {
    const response = await executeInLinkedInTab({ url: `${LINKEDIN}/voyager/api/me`, method: "GET" });
    if (response.auth) return { ok: false, reason: "auth", status: response.status };
    const viewerUrn = profileUrn(response.data);
    return response.ok && viewerUrn ? { ok: true, data: { viewerUrn, account: viewerAccount(response.data) }, status: response.status } : { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
  });
}

/** LinkedIn changes these ids now and then; prefer the one the open tab itself used. */
async function messagesQueryId(): Promise<string> {
  try {
    const tab = await linkedinTab();
    const found = await chrome.scripting.executeScript({
      target: { tabId: tab.id! },
      world: "MAIN",
      func: () => performance.getEntriesByType("resource")
        .map((entry) => entry.name.match(/queryId=(messengerMessages\.[0-9a-f]+)/)?.[1] ?? "")
        .filter(Boolean).pop() ?? "",
    });
    return (found[0]?.result as string) || MESSAGES_QUERY_ID;
  } catch {
    return MESSAGES_QUERY_ID;
  }
}

/**
 * LinkedIn's inbox holds only the newest message of each chat. For chats with
 * several unread messages the chat itself is loaded and added to the inbox.
 */
async function addUnreadMessages(rawInbox: unknown): Promise<ThreadFetch[]> {
  const root = rawInbox as any;
  const elements = root?.data?.messengerConversationsBySyncToken?.elements ?? root?.messengerConversationsBySyncToken?.elements;
  if (!Array.isArray(elements)) return [];
  const chats = elements.filter((chat: any) => Number(chat?.unreadCount) > 1 && !chat?.contentMetadata?.conversationAdContent).slice(0, MAX_THREADS);
  if (!chats.length) return [];
  const queryId = await messagesQueryId();
  const results: ThreadFetch[] = [];
  for (const chat of chats) {
    const urn = [chat.entityUrn, chat.conversationUrn, chat.sdkEntityUrn]
      .find((value: unknown): value is string => typeof value === "string" && value.startsWith("urn:li:msg_conversation:"));
    if (!urn) continue;
    await delay(700 + Math.floor(Math.random() * 800));
    const encoded = encodeURIComponent(urn).replace(/\(/g, "%28").replace(/\)/g, "%29");
    const response = await executeInLinkedInTab({
      url: `${LINKEDIN}/voyager/api/voyagerMessagingGraphQL/graphql?queryId=${queryId}&variables=(conversationUrn:${encoded})`,
      method: "GET",
      accept: "application/graphql",
    });
    const body = response.data as any;
    const thread = body?.data?.messengerMessagesBySyncToken?.elements ?? body?.messengerMessagesBySyncToken?.elements;
    const ok = response.ok && Array.isArray(thread);
    results.push({ ok, status: response.status });
    if (!ok) continue;
    const have: any[] = chat.messages?.elements ?? [];
    const known = new Set(have.map((message) => message?.entityUrn));
    chat.messages = { ...chat.messages, elements: [...have, ...thread.filter((message: any) => !known.has(message?.entityUrn))] };
  }
  return results;
}

export async function getInbox(viewerUrn?: string): Promise<RelayResult<RelayInbox>> {
  if (!viewerUrn) {
    const viewer = await getViewer();
    if (!viewer.ok) return viewer;
    viewerUrn = viewer.data.viewerUrn;
  }
  return serial(async () => {
    const variables = `(mailboxUrn:${encodeURIComponent(viewerUrn)})`;
    const response = await executeInLinkedInTab({
      url: `${LINKEDIN}/voyager/api/voyagerMessagingGraphQL/graphql?queryId=${INBOX_QUERY_ID}&variables=${variables}`,
      method: "GET",
      accept: "application/graphql",
    });
    if (response.auth) return { ok: false, reason: "auth", status: response.status };
    if (!response.ok) return { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
    const threads = await addUnreadMessages(response.data);
    return { ok: true, data: { viewerUrn, rawInbox: response.data, threads }, status: response.status };
  });
}

/**
 * `target` is normally a conversation URN (msg_conversation or the older
 * messagingThread form). Older follow-up records stored the prospect's
 * profile URN instead; those are sent with hostRecipientUrns, which LinkedIn
 * routes into the existing 1:1 conversation with that person.
 */
export function buildSendBody(viewerUrn: string, target: string, text: string): string {
  const toProfile = target.startsWith("urn:li:fsd_profile:");
  const fullConversationUrn = target.startsWith("urn:li:msg_conversation:")
    ? target
    : `urn:li:msg_conversation:(${viewerUrn},${target.replace("urn:li:messagingThread:", "")})`;
  return JSON.stringify({
    message: {
      body: { attributes: [], text },
      renderContentUnions: [],
      ...(toProfile ? {} : { conversationUrn: fullConversationUrn }),
      originToken: crypto.randomUUID(),
    },
    mailboxUrn: viewerUrn,
    // LinkedIn expects this as a 16-byte Latin-1 string, not Base64 text.
    trackingId: String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
    dedupeByClientGeneratedToken: false,
    ...(toProfile ? { hostRecipientUrns: [target] } : {}),
  });
}

export async function sendMessage(viewerUrn: string, conversationUrn: string, text: string): Promise<RelayResult<null>> {
  return serial(async () => {
    const body = buildSendBody(viewerUrn, conversationUrn, text);
    const response = await executeInLinkedInTab({
      url: `${LINKEDIN}/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage`,
      method: "POST",
      body,
    });
    if (response.auth) return { ok: false, reason: "auth", status: response.status };
    return response.ok ? { ok: true, data: null, status: response.status } : { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
  });
}
