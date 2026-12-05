export type RelayDiagnostic = "conversation" | "mailbox" | "tracking" | "csrf" | "message" | "page-context" | "unknown";
export type RelayResult<T> = { ok: true; data: T; status: number } | { ok: false; reason: "auth" | "http" | "network"; status?: number; diagnostic?: RelayDiagnostic };

export type RelayInbox = { viewerUrn: string; rawInbox: unknown };

const LINKEDIN = "https://www.linkedin.com";
const AUTH_PATHS = ["/login", "/authwall", "/checkpoint", "/challenge", "/platform-change", "/uas/"];
const INBOX_QUERY_ID = "messengerConversations.0d5e6781bbee71c3e51c8843c6519f48";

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
      if (tab?.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    });
  });
}

async function linkedinTab(): Promise<chrome.tabs.Tab> {
  const existing = await chromeTabsQuery({ url: [`${LINKEDIN}/*`] });
  const reusable = existing.find((tab) => typeof tab.id === "number" && tab.status === "complete") ?? existing.find((tab) => typeof tab.id === "number");
  if (reusable) return reusable;
  const created = await chrome.tabs.create({ url: `${LINKEDIN}/messaging/`, active: false });
  if (typeof created.id !== "number") throw new Error("Could not create LinkedIn relay tab");
  await waitForTab(created.id);
  return created;
}

type PageRequest = { url: string; method: "GET" | "POST"; body?: string; accept?: string };
type PageResponse = { ok: boolean; status: number; auth: boolean; data?: unknown; diagnostic?: RelayDiagnostic };

async function executeInLinkedInTab(request: PageRequest): Promise<PageResponse> {
  const tab = await linkedinTab();
  if (typeof tab.id !== "number") throw new Error("LinkedIn relay tab is unavailable");
  const injected = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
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
  return injected[0]?.result ?? { ok: false, status: 0, auth: false };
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

export async function getViewer(): Promise<RelayResult<{ viewerUrn: string }>> {
  return serial(async () => {
    const response = await executeInLinkedInTab({ url: `${LINKEDIN}/voyager/api/me`, method: "GET" });
    if (response.auth) return { ok: false, reason: "auth", status: response.status };
    const viewerUrn = profileUrn(response.data);
    return response.ok && viewerUrn ? { ok: true, data: { viewerUrn }, status: response.status } : { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
  });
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
    return response.ok ? { ok: true, data: { viewerUrn, rawInbox: response.data }, status: response.status } : { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
  });
}

export async function sendMessage(viewerUrn: string, conversationUrn: string, text: string): Promise<RelayResult<null>> {
  return serial(async () => {
    const fullConversationUrn = conversationUrn.startsWith("urn:li:msg_conversation:")
      ? conversationUrn
      : `urn:li:msg_conversation:(${viewerUrn},${conversationUrn.replace("urn:li:messagingThread:", "")})`;
    const body = JSON.stringify({
      message: { body: { attributes: [], text }, renderContentUnions: [], conversationUrn: fullConversationUrn, originToken: crypto.randomUUID() },
      mailboxUrn: viewerUrn,
      // LinkedIn expects this as a 16-byte Latin-1 string, not Base64 text.
      trackingId: String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
      dedupeByClientGeneratedToken: false,
    });
    const response = await executeInLinkedInTab({
      url: `${LINKEDIN}/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage`,
      method: "POST",
      body,
    });
    if (response.auth) return { ok: false, reason: "auth", status: response.status };
    return response.ok ? { ok: true, data: null, status: response.status } : { ok: false, reason: response.status ? "http" : "network", status: response.status, diagnostic: response.diagnostic };
  });
}
