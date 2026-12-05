import { PlatformConfig, FetchedCookies } from "./types";

/**
 * Collect the cookies the browser would actually send to the platform.
 *
 * For LinkedIn we query by URL (https://www.linkedin.com/) instead of by domain.
 * A domain query returns cookies from *every* linkedin.com sub-domain and path
 * (www, business, learning, /sales …). Several of those share a name — most
 * importantly JSESSIONID — so the value that "won" depended on the order Chrome
 * returned them. When a JSESSIONID from another sub-domain won, LinkedIn rejected
 * the CSRF token and the backend reported the session as invalid/expired — the
 * intermittent "Replace in DB" failures. A URL query applies Chrome's own
 * domain/path matching, so every name appears once with the correct value.
 */
export async function fetchPlatformCookies(
  platform: PlatformConfig
): Promise<FetchedCookies> {
  const result: Record<string, string | null> = {};
  const missingRequired: string[] = [];
  const rawDomain = platform.domain.replace(/^\./, "");

  if (platform.fetchAllCookies) {
    const primaryUrl = `https://www.${rawDomain}/`;
    let allCookies = await chrome.cookies.getAll({ url: primaryUrl });

    // Prefer the most specific match when Chrome still returns duplicates
    // (e.g. host-only + domain cookie with the same name): longest path, then
    // the exact host before the parent domain.
    allCookies = allCookies.sort((a, b) => {
      const pathDiff = (b.path?.length ?? 0) - (a.path?.length ?? 0);
      if (pathDiff !== 0) return pathDiff;
      return (b.domain?.length ?? 0) - (a.domain?.length ?? 0);
    });

    for (const c of allCookies) {
      if (c.name in result) continue; // keep the most specific one
      if (c.value === "") continue;
      result[c.name] = c.value;
    }

    // Fallback: if a required cookie is still missing (unusual cookie scopes),
    // look it up by name on the bare domain.
    for (const field of platform.cookies) {
      if (result[field.name]) continue;
      try {
        const alt = await chrome.cookies.get({ url: `https://${rawDomain}/`, name: field.name });
        if (alt?.value) result[field.name] = alt.value;
      } catch {
        /* ignore */
      }
    }

    for (const field of platform.cookies) {
      if (field.required && !result[field.name]) {
        missingRequired.push(field.name);
      }
    }
  } else {
    // Fetch only the declared cookie names
    for (const cookieField of platform.cookies) {
      try {
        const cookie = await chrome.cookies.get({
          url: `https://www.${rawDomain}/`,
          name: cookieField.name
        });

        if (cookie) {
          result[cookieField.name] = cookie.value;
        } else {
          const altCookie = await chrome.cookies.get({
            url: `https://${rawDomain}/`,
            name: cookieField.name
          });
          result[cookieField.name] = altCookie ? altCookie.value : null;
        }
      } catch {
        result[cookieField.name] = null;
      }

      if (result[cookieField.name] === null && cookieField.required) {
        missingRequired.push(cookieField.name);
      }
    }
  }

  return {
    platform: platform.name,
    botName:  platform.botName,
    cookies:  result,
    fetchedAt: new Date().toISOString(),
    missingRequired,
    passcode: platform.defaultPasscode ?? "1122"
  };
}
