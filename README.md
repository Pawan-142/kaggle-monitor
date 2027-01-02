# Kaggle Monitor

A phone-friendly web app (installable on Android) that shows your Kaggle notebook runs:

- Your own app login: a password you set on first open. It never leaves the phone and encrypts your saved Kaggle keys (AES-GCM, key from PBKDF2). "Keep me signed in" is optional; Settings has Sign out and Change password. Forgetting it means resetting the app on that phone.
- Use it on any device: **Settings → Download backup** gives an encrypted file; on the new device tap **I already have an account** and open it, then sign in with the same password. On the Cloudflare version, sync does this automatically: your login and accounts are encrypted on the device with your password, and your server stores only that ciphertext, found by an id derived from your name and password.
- Inside, add your Kaggle accounts with your username and API token or key. Add as many accounts as you like and switch between them, or see all at once.
- Every notebook with its live status: Queued, Running, Complete, Failed, Stopped. Running runs show how long they have been going.
- Weekly GPU and TPU quota per account, with the reset time.
- Tap a notebook for details, the run log, output files, a link to open it on Kaggle, and the run history the app has seen.
- Search, filter by status, auto-refresh (faster while something is running).
- Alerts only for the important moments: a run **completed**, **failed** or was **stopped**.
  - While the app is open: on-screen and phone notifications.
  - With the app closed: your server checks every 5 minutes and sends a phone notification (Web Push). Optional backup: the free ntfy app.

Try it with sample data: open the app and tap **Try the demo first**, or add `?demo` to the address.

## Quick test link (no deploy)

https://pawan-142.github.io/kaggle-monitor/ serves `public/` from the `gh-pages` branch. There the app calls Kaggle straight from your browser (Kaggle allows this), so runs, quota and logs work with real data. Background alerts need the Cloudflare version below; on GitHub Pages alerts only show while the app is open. To update it, copy `public/` to the `gh-pages` branch.

## How it works

- `public/` is the app (plain HTML, CSS, JS; no build step).
- `src/worker.js` is a small Cloudflare Worker that serves the app, passes read-only requests to Kaggle (`api.kaggle.com`, the same calls the official `kaggle` CLI makes), and runs the 5-minute alert check.
- Your keys are stored in the app on your phone. Each request sends them to your own Worker, which passes them to Kaggle and keeps nothing. Only if you turn on background alerts does your Worker keep a copy (in your own Cloudflare KV) so it can check while the app is closed. **Turn off** in Settings deletes it.

Why Cloudflare: its free plan allows a check every 5 minutes, while Vercel's free plan runs scheduled jobs once a day.

## Deploy (free, about 10 minutes)

You need a free Cloudflare account and a GitHub account.

**From your phone**

1. Put this folder in a GitHub repository (private is fine).
2. In the Cloudflare dashboard: **Workers & Pages → Create → Import a repository**, pick the repo, keep the defaults, **Deploy**. The KV storage is created for you on the first deploy.
3. Open the `*.workers.dev` address on your phone in Chrome. Menu → **Add to Home screen** (or **Install app**).
4. Turn on background alerts from that phone soon after deploying (see below): the first phone to do it becomes the owner and gets an owner key automatically. Optional: if you'd rather pick your own password, add a Worker secret named `APP_SECRET` (Settings → Variables and Secrets) before that.

**From a computer instead**

```sh
cd kaggle-monitor
npx wrangler login
npx wrangler deploy
# optional: npx wrangler secret put APP_SECRET
```

## Sign in

1. On kaggle.com: your picture → **Settings → API → Create New Token**.
2. In the app, enter your Kaggle username and paste the token (starts with `KGAT_`) or the `key` value from the downloaded `kaggle.json`.
3. Add more accounts in **Settings → Add account**.

## Turn on background alerts

1. Install the app to your home screen first (Android needs this for reliable notifications).
2. **Settings → Background alerts**: keep **Phone notifications** on, tap **Turn on**, allow notifications. The first phone gets an owner key saved for it. To add a second phone, copy that key from the first phone's Owner key field (or use your `APP_SECRET` if you set one).
3. Tap **Send test**. You should get a notification within a few seconds.
4. Optional backup: install the ntfy app, subscribe to a long random topic name, and enter the same name in the app.

If phone notifications stop, open Android Settings → Apps → Chrome (or Kaggle Monitor) → Battery → **Unrestricted**.

## Limits

- Kaggle's API has no way to list past versions of a notebook, so "run history" is built from what the app and your server have seen since you set it up.
- Background checks run every 5 minutes, so an alert can arrive up to about 5 minutes after a run ends. Durations are measured from the run's start time to when the check saw it end.
- Each check looks at notebooks that ran in the last 7 days or were last seen running (up to 12 per account), to stay inside Cloudflare's free limits.
- Stopping or starting runs from the app is not included: Kaggle's API doesn't expose the session id needed to stop a run.

## Tests

```sh
node --test test/*.test.mjs
```

The tests use mocked Kaggle responses: status changes, alert rules (no repeats, no alert on first look), both sign-in types, the Kaggle proxy, Web Push encryption and signing, and clean-up when alerts are turned off.
