# LinkedIn Automation Suite — Browser Extension

## LinkedIn Session Manager (`bot-auth-manager/`)

Chrome (Manifest V3) extension that reads the logged-in LinkedIn session from the
browser and pushes it to the suite backend, so the scraper, Ceevee, Cara and Cindy all
use a valid authenticated session without manual cookie copying.

- Works only on `linkedin.com` (host permission limited to `*.linkedin.com`).
- Shows the required cookies (`li_at`, `JSESSIONID`) with health indicators.
- **Replace in DB** → `PATCH {baseUrl}/api/bots/cindy_config/update-session`. The backend
  validates the session, stores it, resolves session alerts and resumes Cindy's cron.
- **Copy** → full cookie header for manual login on the suite's `/` page.
- **Settings** → backend Base URL (default `http://localhost:3005`) and optional API key
  (sent as `x-api-key`; enforced only when the backend sets `API_KEY`).

### Build

```bash
cd bot-auth-manager
npm install
build.bat            # Windows   (or: bash build.sh / ./build.ps1)
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and
select the `bot-auth-manager` folder. To publish, zip `manifest.json`, `dist/`, `icons/`,
`popup.html`, `popup.css` and `logo.png`.
