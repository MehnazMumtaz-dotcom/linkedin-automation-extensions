import { PlatformConfig } from "./types";

/**
 * LinkedIn Automation Suite — the extension only supports LinkedIn.
 * The session is stored for the "cindy" bot (owner of the LinkedIn session),
 * and is shared by the Scraper, Ceevee, Cara and Cindy services.
 */
export const PLATFORMS: PlatformConfig[] = [
  {
    name: "linkedin",
    displayName: "LinkedIn",
    botName: "cindy",
    domain: ".linkedin.com",
    urlMatch: ["linkedin.com"],
    mongoCollection: "cindy_config",
    color: "#0077B5",
    emoji: "💼",
    iconPath: "icons/linkedin.png",
    copyFormat: "raw",
    fetchAllCookies: true,   // backend needs the full Cookie: header (li_at + JSESSIONID + bcookie…)
    cookies: [
      { name: "li_at",      label: "Auth Token",  required: true,  mongoField: "li_at" },
      { name: "JSESSIONID", label: "CSRF Token",  required: true,  mongoField: "JSESSIONID" }
    ]
  }
];

export function detectPlatform(url: string): PlatformConfig | null {
  for (const platform of PLATFORMS) {
    if (platform.urlMatch.some(pattern => url.includes(pattern))) {
      return platform;
    }
  }
  return null;
}
