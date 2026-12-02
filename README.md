# مالي (Maali) — Personal Finance PWA · v1.1

Arabic (RTL), mobile-first personal-finance app for Egyptian users. It works offline first and syncs to the cloud. It supports multiple users with fully separate data and one admin who manages accounts.

## Deploy (about 5 minutes)
1. **GitHub:** push this folder to a new repo. The repo root should contain `index.html`, `sw.js`, `vercel.json`, `manifest.webmanifest`, `icons/`, `js/` and `api/data.js`.
2. **Vercel:** Add New → Project → import the repo. Use Framework **Other**, no build command and no output directory.
3. **Database:** Project → **Storage** → **Upstash for Redis (Free)** → Create → **Connect to project**, then **Redeploy**.
   No other environment variables are needed. `KV_REST_API_URL` and `KV_REST_API_TOKEN` are injected automatically.
4. Open the URL straight away and create the **admin account**. The first account created becomes the admin.
5. **iPhone:** Safari → Share → **Add to Home Screen**.

> If you change the app icon or name in لوحة المدير, delete the app from the iPhone home screen and add it again.

## v1.1
- **Built-in owner account:** `ahmedelwaraky` (admin). The password lives in `api/data.js` as a scrypt hash only. It is applied once: the first login creates the account, or resets it if it already exists. Change the password from the app afterwards.
- **Logo and app name in Settings** (admins): pick one of 10 ready-made logos or upload a photo.

## Structure
```
index.html            shell + design system (CSS)
js/util.js            digits (٠-٩ → 0-9), money, dates (local time)
js/store.js           state, additive migrations, localStorage + IndexedDB, merge/tombstones, sync
js/logic.js           budgets, calendar events, balances, forecast, health score, notifications, .ics
js/ui.js              sheets/toasts, add/edit transaction, pay flows, category editor
js/pages.js           all screens
js/main.js            login/setup, admin panel, settings, backups, PIN lock, boot
api/data.js           single serverless function (Upstash REST /pipeline, no deps)
sw.js                 network-first, never caches /api/
dev/                  local dev server with in-memory Redis + test suites
```

## Local development and tests
```bash
node dev/server.js 3000        # http://localhost:3000 (in-memory Redis; NO_REDIS=1 simulates missing DB)
node dev/test-api.js           # 40 API checks: auth, lockout, 409 concurrency, admin, kick-out, branding
node dev/test-ui.js            # 44 end-to-end checks covering all acceptance tests (Playwright)
```

## Data safety
- Every change is saved instantly to localStorage and mirrored to IndexedDB, then pushed to the cloud after 700 ms.
- Optimistic concurrency: on a 409 the app merges the two copies by id (newer edit wins), keeps tombstones so deleted items stay deleted, then retries.
- Linked state (installment, rosca and debt payments, goal balances) is always rebuilt from transactions. Deleting a payment reverts its paid status.
- Backups:
  - a snapshot taken before an upgrade
  - a copy of the "previous state" kept before cloud data is adopted
  - a daily cloud backup kept for 45 days
  - manual export and restore as a .json file or as text
- Admins manage accounts only. The API never returns another user's financial data to an admin.
