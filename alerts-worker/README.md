# NEPSE-Quant Telegram Alerts Setup (Daily Wrap + 5-Min Intraday)

Two-layer alert system built for **Monday–Friday NEPSE trading hours**:

1. **Daily Close Wrap (GitHub Actions)**: Runs right after official close prices + Paper Ledger publish in `.github/workflows/daily-nepse-data.yml`. Skips Nepal public holidays automatically.
2. **5-Minute Intraday Watcher (Cloudflare Worker)**: Wakes every 5 minutes `Mon–Fri, 11:00 AM – 3:15 PM NPT` (`*/5 5-9 * * MON-FRI` UTC), calls `POST https://n-quant.cloud.run/api/alerts/intraday-check`, deduplicates in Cloudflare KV, and sends **only** high-signal triggers:
   - Watchlist moves `±5%` (routine) and `±10%` (urgent — bypasses daily cap)
   - Breaking corporate filings (suspensions/red flags, lock-in expiry, right shares, new bonus/dividend proposals; drops post-event `"Price Adjusted"` noise and seeds silently on first run)

---

## Step 1: Create Your Telegram Bot (1 minute)

1. Open Telegram, message **`@BotFather`**, send `/newbot`, pick a name, and copy your **`TELEGRAM_BOT_TOKEN`**.
2. Send `/start` to your new bot.
3. Open `https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getUpdates` in a browser and copy `"chat":{"id": ...}` as your **`TELEGRAM_CHAT_ID`**.

---

## Step 2: Enable the Daily Close Wrap (GitHub Repo Secrets)

In GitHub → **Settings → Secrets and variables → Actions → New repository secret**, add:

- `TELEGRAM_BOT_TOKEN`: your BotFather token
- `TELEGRAM_CHAT_ID`: your chat ID
- `WATCHLIST_TICKERS` *(optional)*: comma-separated symbols you hold or watch (e.g. `NABIL,SCB,EBL`)

Test locally anytime with:
```bash
node backend/scripts/send_daily_digest.js --dry-run --force
```

---

## Step 3: Enable the 5-Minute Intraday Watcher (Cloud Run + Cloudflare)

1. **Generate a shared webhook secret** and set it on **Cloud Run** (along with your watchlist):
   ```bash
   ALERT_SECRET=$(openssl rand -hex 24)
   gcloud run services update nepse-quant \
     --region=asia-southeast1 \
     --project=even-dimension-r3x0l \
     --update-env-vars="ALERTS_WEBHOOK_SECRET=${ALERT_SECRET},WATCHLIST_TICKERS=NABIL,SCB"
   ```
   *(If `ALERTS_WEBHOOK_SECRET` is unset, `/api/alerts/intraday-check` refuses all requests with `503`.)*

2. **Create the KV namespace & deploy the Cloudflare Worker**:
   ```bash
   cd alerts-worker
   npm install
   npx wrangler login
   npx wrangler kv namespace create ALERTS_KV
   ```
   Paste the printed namespace `id` into `alerts-worker/wrangler.jsonc` (`REPLACE_WITH_KV_NAMESPACE_ID`), then set secrets and deploy:
   ```bash
   npx wrangler secret put ALERTS_WEBHOOK_SECRET
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put WATCHLIST_TICKERS   # optional, e.g. NABIL,SCB
   npx wrangler deploy
   ```

The first cron run silently stores the current Merolagani announcement ID watermark in KV so you never get spammed with older notices.
