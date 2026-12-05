export type PlatformName = "linkedin";

export interface CookieField {
  name: string;        // exact cookie name e.g. "sessionid"
  label: string;       // human-readable label
  required: boolean;   // if missing, show warning
  mongoField: string;  // field name in MongoDB document to update
}

export type CopyFormat = "raw";

export interface PlatformConfig {
  name: PlatformName;
  displayName: string;     // "LinkedIn"
  botName: string;         // "cindy" (owner of the LinkedIn session)
  domain: string;          // cookie domain e.g. ".linkedin.com"
  urlMatch: string[];      // URL patterns to detect this platform
  cookies: CookieField[];
  mongoCollection: string; // backend collection key, e.g. "cindy_config"
  color: string;           // accent color for UI
  emoji: string;
  iconPath: string;
  copyFormat: CopyFormat;  // how to format the copy-to-clipboard output
  fetchAllCookies?: boolean; // if true, fetch ALL domain cookies (e.g. LinkedIn)
  defaultPasscode?: string; // platform-specific default passcode
  passcodeLength?: number;  // required length for passcode
}

export interface FetchedCookies {
  platform: PlatformName;
  botName: string;
  cookies: Record<string, string | null>; // cookieName → value
  fetchedAt: string;                      // ISO timestamp
  missingRequired: string[];
  passcode: string;                       // Default passcode e.g. "112233"
}

/** Browser characteristics captured from the Chrome profile that owns the session. */
export interface SessionFingerprint {
  userAgent: string;
  userAgentData: {
    brands: Array<{ brand: string; version: string }>;
    platform: string;
    mobile: boolean;
  };
  timezone: string;
  timezoneOffset: number;
  locale: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
}

export interface ApiConfig {
  baseUrl: string; // backend REST URL
  apiKey: string;  // optional auth header
  frontendOrigin?: string; // optional deployed origin allowed to call the relay
}
