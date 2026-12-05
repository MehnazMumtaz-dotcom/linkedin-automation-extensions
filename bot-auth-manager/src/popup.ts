import { detectPlatform } from "./platforms";
import { fetchPlatformCookies } from "./cookieFetcher";
import { getApiConfig, saveApiConfig, replaceCookiesInBackend } from "./apiClient";
import {
  showView,
  setAccentColor,
  renderPlatformBadge,
  renderTimestamp,
  renderCookieList,
  renderCopyPreview,
  flashCopyPreviewCopied,
  showMissingWarning,
  showStatus,
  setReplaceButtonState,
  setButtonLoading
} from "./ui";
import { FetchedCookies, PlatformConfig, SessionFingerprint } from "./types";

// ── Module-level state ────────────────────────────────────────────────────────
let currentFetched: FetchedCookies | null = null;
let currentPlatform: PlatformConfig | null = null;

/** Capture a stable browser identity from the profile that owns the cookies. */
function captureSessionFingerprint(): SessionFingerprint {
  type UserAgentDataLike = {
    brands?: Array<{ brand: string; version: string }>;
    platform?: string;
    mobile?: boolean;
  };
  const uaData = (navigator as Navigator & { userAgentData?: UserAgentDataLike }).userAgentData;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return {
    userAgent: navigator.userAgent,
    userAgentData: {
      brands: Array.isArray(uaData?.brands) ? uaData.brands.map(({ brand, version }) => ({ brand, version })) : [],
      platform: uaData?.platform || navigator.platform || "",
      mobile: uaData?.mobile === true,
    },
    timezone,
    timezoneOffset: -new Date().getTimezoneOffset() / 60,
    locale: navigator.language || "en-US",
    viewport: {
      width: window.screen.width || window.innerWidth,
      height: window.screen.height || window.innerHeight,
      deviceScaleFactor: window.devicePixelRatio || 1,
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function getActiveTabUrl(): Promise<string> {
  // The popup has the "tabs" permission, so query directly. Going through the
  // service worker failed whenever the worker was asleep/restarting
  // ("Could not establish connection") and the popup showed "Not Supported".
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tabs[0]?.url) return tabs[0].url;
  } catch {
    /* fall through to the service-worker relay */
  }
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: "GET_ACTIVE_TAB_URL" },
      (response: { url?: string } | undefined) => {
        if (chrome.runtime.lastError) {
          resolve("");
          return;
        }
        resolve(response?.url ?? "");
      }
    );
  });
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for environments where clipboard API is restricted
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }
}

// ── Initialisation ────────────────────────────────────────────────────────────

async function init(): Promise<void> {
  showView("view-loading");

  try {
    const url = await getActiveTabUrl();

    const platform = detectPlatform(url);
    if (!platform) {
      showView("view-unsupported");
      return;
    }

    currentPlatform = platform;

    // Apply platform accent colour before rendering anything
    setAccentColor(platform.color);

    // Show cookie view skeleton immediately
    showView("view-cookies");
    renderPlatformBadge(platform);

    // Fetch cookies asynchronously
    const fetched = await fetchPlatformCookies(platform);
    currentFetched = fetched;

    renderTimestamp(fetched.fetchedAt);
    renderCookieList(fetched, platform);
    showMissingWarning(fetched.missingRequired);
    updatePreview();

    // Set default passcode in UI
    const passcodeEl = document.getElementById("input-passcode") as HTMLInputElement | null;
    if (passcodeEl) {
      passcodeEl.value = fetched.passcode;
      if (platform.defaultPasscode) passcodeEl.placeholder = platform.defaultPasscode;
      if (platform.passcodeLength) passcodeEl.maxLength = platform.passcodeLength;
    }

  } catch (err) {
    console.error("[LinkedIn Session] init error:", err);
    showView("view-unsupported");
  }
}

// ── Preview builder ───────────────────────────────────────────────────────────

function buildCopyText(fetched: FetchedCookies, _platform: PlatformConfig): string {
  return buildRawCookieString(fetched.cookies);
}

function updatePreview(): void {
  if (!currentFetched || !currentPlatform) return;
  const text = buildCopyText(currentFetched, currentPlatform);
  renderCopyPreview(text, currentPlatform.copyFormat);
}

// ── Copy format helpers ───────────────────────────────────────────────────────

/**
 * Full LinkedIn Cookie header — what the suite's auth page accepts when pasting manually.
 * Output: "li_at=xxx; JSESSIONID=yyy; bcookie=zzz"
 */
function buildRawCookieString(cookies: Record<string, string | null>): string {
  return Object.entries(cookies)
    .filter(([, v]) => v !== null && v !== "")
    .map(([k, v]) => `${k}=${v as string}`)
    .join("; ");
}

// ── Button: Copy All ──────────────────────────────────────────────────────────

function setupCopyButton(): void {
  const btn = document.getElementById("btn-copy") as HTMLButtonElement | null;
  if (!btn) return;

  btn.addEventListener("click", async () => {
    if (!currentFetched || !currentPlatform) return;

    const text = buildCopyText(currentFetched, currentPlatform);

    try {
      await copyToClipboard(text);
      flashCopyPreviewCopied();
      showStatus("✅ Copied to clipboard!", "success");
    } catch (err) {
      showStatus(`❌ Copy failed: ${String(err)}`, "error");
    }
  });
}

// ── Button: Replace in DB ─────────────────────────────────────────────────────

const REPLACE_DEFAULT_TEXT = "🔄 Replace in DB";

function setupReplaceButton(): void {
  const btn = document.getElementById("btn-replace") as HTMLButtonElement | null;
  if (!btn) return;

  btn.addEventListener("click", async () => {
    if (!currentFetched || !currentPlatform) return;
    
    if (currentPlatform.passcodeLength && currentFetched.passcode.length !== currentPlatform.passcodeLength) {
      showStatus(`❌ Passcode must be ${currentPlatform.passcodeLength} digits for ${currentPlatform.displayName}`, "error");
      const el = document.getElementById("input-passcode");
      el?.classList.add("input-error");
      return;
    }

    setReplaceButtonState(btn, "loading", REPLACE_DEFAULT_TEXT);

    try {
      // Re-read cookies right before sending — LinkedIn rotates them, and the
      // popup may have been open for a while (stale cookies = rejected session).
      const passcode = currentFetched.passcode;
      const fresh = await fetchPlatformCookies(currentPlatform);
      fresh.passcode = passcode;
      currentFetched = fresh;
      renderTimestamp(fresh.fetchedAt);
      renderCookieList(fresh, currentPlatform);
      showMissingWarning(fresh.missingRequired);
      updatePreview();

      if (fresh.missingRequired.length > 0) {
        setReplaceButtonState(btn, "error", REPLACE_DEFAULT_TEXT);
        showStatus(`❌ Missing ${fresh.missingRequired.join(", ")} — log in to linkedin.com in this browser, then try again.`, "error");
        return;
      }

      const config = await getApiConfig();
      const result = await replaceCookiesInBackend(
        fresh,
        currentPlatform.mongoCollection,
        config,
        captureSessionFingerprint(),
      );

      if (result.success) {
        setReplaceButtonState(btn, "success", REPLACE_DEFAULT_TEXT);
        showStatus(`✅ ${result.message}`, "success");
      } else {
        setReplaceButtonState(btn, "error", REPLACE_DEFAULT_TEXT);
        showStatus(`❌ ${result.message}`, "error");
      }
    } catch (err) {
      setReplaceButtonState(btn, "error", REPLACE_DEFAULT_TEXT);
      showStatus(`❌ Network error: ${String(err)}`, "error");
    }
  });
}

// ── Button: Refresh ───────────────────────────────────────────────────────────

function setupRefreshButton(): void {
  const btn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (!btn) return;

  btn.addEventListener("click", async () => {
    if (!currentPlatform) return;

    btn.disabled = true;
    btn.textContent = "⏳ Refreshing...";

    try {
      const fetched = await fetchPlatformCookies(currentPlatform);
      currentFetched = fetched;

      renderTimestamp(fetched.fetchedAt);
      renderCookieList(fetched, currentPlatform);
      showMissingWarning(fetched.missingRequired);
      updatePreview();
 
      // Update UI with existing state
      const passcodeEl = document.getElementById("input-passcode") as HTMLInputElement | null;
      if (passcodeEl) {
        passcodeEl.value = fetched.passcode;
        if (currentPlatform.defaultPasscode) passcodeEl.placeholder = currentPlatform.defaultPasscode;
        if (currentPlatform.passcodeLength) passcodeEl.maxLength = currentPlatform.passcodeLength;
      }

      showStatus("✅ Cookies refreshed!", "success");
    } catch (err) {
      showStatus(`❌ Refresh failed: ${String(err)}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "🔃 Refresh";
    }
  });
}

// ── Passcode handling ─────────────────────────────────────────────────────────

function setupPasscodeListener(): void {
  const el = document.getElementById("input-passcode") as HTMLInputElement | null;
  if (!el) return;

  el.addEventListener("input", () => {
    if (currentFetched && currentPlatform) {
      const val = el.value.trim();
      currentFetched.passcode = val;
      
      // Real-time validation feedback
      if (currentPlatform.passcodeLength && val.length !== currentPlatform.passcodeLength) {
        el.classList.add("input-error");
      } else {
        el.classList.remove("input-error");
      }
    }
  });
}

// ── Settings panel ────────────────────────────────────────────────────────────

function setupSettings(): void {
  // Open settings
  const settingsBtn = document.getElementById("settings-btn");
  settingsBtn?.addEventListener("click", async () => {
    const config = await getApiConfig();

    const baseUrlInput = document.getElementById("input-baseUrl") as HTMLInputElement | null;
    const apiKeyInput  = document.getElementById("input-apiKey")  as HTMLInputElement | null;
    const frontendOriginInput = document.getElementById("input-frontendOrigin") as HTMLInputElement | null;

    if (baseUrlInput) baseUrlInput.value = config.baseUrl;
    if (apiKeyInput)  apiKeyInput.value  = config.apiKey;
    if (frontendOriginInput) frontendOriginInput.value = config.frontendOrigin ?? "";

    showView("view-settings");
  });

  // Save settings
  const saveBtn = document.getElementById("btn-save-settings") as HTMLButtonElement | null;
  saveBtn?.addEventListener("click", async () => {
    const baseUrl =
      (document.getElementById("input-baseUrl") as HTMLInputElement | null)?.value.trim() ?? "";
    const apiKey =
      (document.getElementById("input-apiKey")  as HTMLInputElement | null)?.value.trim() ?? "";
    const frontendOrigin =
      (document.getElementById("input-frontendOrigin") as HTMLInputElement | null)?.value.trim() ?? "";

    await saveApiConfig({ baseUrl, apiKey, frontendOrigin });

    if (currentPlatform && currentFetched) {
      showView("view-cookies");
      showStatus("✅ Settings saved!", "success");
    } else {
      await init();
    }
  });

  // Back button
  const backBtn = document.getElementById("btn-back");
  backBtn?.addEventListener("click", () => {
    if (currentPlatform && currentFetched) {
      showView("view-cookies");
    } else {
      void init();
    }
  });
}

// ── Entry point ───────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
  setupCopyButton();
  setupReplaceButton();
  setupRefreshButton();
  setupPasscodeListener();
  setupSettings();
  void init();
});
