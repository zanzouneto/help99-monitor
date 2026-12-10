# HELP99 Monitor – setup

## What it does
- **Apps Script** (runs every 5 min, in Google Workspace):
  - Checks the homepage, /patches, and every **active campaign** page (read from /patches automatically).
  - Every 15 min: each Donorbox form, each Typeform, and each Monobank jar linked from those pages.
  - **Stripe:** alerts if there's been no successful donation for 6h, or on a spike of failed payments.
  - **Vendor status pages:** Donorbox, Webflow, Typeform.
  - Sends alerts by **email, Telegram and Slack**. A problem is repeated every 3h while it's still broken, and a "Fixed" message goes out when it recovers.
- **Browser checks** (GitHub Actions, every 15 min): open every active campaign in a real browser, click **Donate**, and confirm the Donorbox form appears. About once an hour they also check the newsletter popup and every Typeform. Analytics are blocked, so these visits don't count as site visitors.
- **Healthchecks.io:** alerts you if either of the two above stops running.

## 1. Alert channels (set up the ones you want)
- **Email:** in the Google Admin console, create a group such as `alerts@help99.co` and add the people who should get alerts.
- **Telegram:**
  1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token it gives you.
  2. Add the bot to your team group, and send any message there.
  3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy the `chat` → `id` value (group ids start with `-`).
  4. For private messages instead: each person messages the bot once, and you collect each person's id the same way. Put several ids in one setting, separated by commas.
- **Slack:**
  1. Go to api.slack.com/apps → **Create app**.
  2. Open **Incoming Webhooks**, turn it on, and click **Add to channel**.
  3. Copy the webhook URL.

## 2. Stripe key
In Stripe, go to **Developers → API keys → Create restricted key**. Name it `help99-monitor`, set **Charges** to **Read**, and leave everything else as **None**.

## 3. Healthchecks.io
1. Sign up. HELP99 can ask for the free nonprofit Business plan.
2. Create two checks:
   - **Apps Script monitor:** period 5 min, grace 15 min.
   - **Browser checks:** period 15 min, grace 45 min.
3. Under **Integrations**, add the same email, Telegram and Slack channels.
4. Copy both ping URLs.

## 4. Apps Script
Tip: use a shared Workspace account (for example ops@help99.co), so the monitor keeps running if someone leaves the team.

1. Go to script.google.com → **New project** and name it **HELP99 Monitor**.
2. Paste `apps-script/Monitor.gs` into the existing `Code.gs`. Click **+ → Script** to add a file named `Config`, and paste `apps-script/Config.gs` into it.
3. Open **Project Settings (gear) → Script properties** and add only the settings you use:

   | Property | Value |
   |---|---|
   | `ALERT_EMAILS` | alerts@help99.co |
   | `TELEGRAM_BOT_TOKEN` | bot token |
   | `TELEGRAM_CHAT_ID` | chat id(s), comma-separated |
   | `SLACK_WEBHOOK_URL` | webhook URL |
   | `STRIPE_KEY` | restricted key (starts `rk_live_`) |
   | `HC_PING_URL` | ping URL of the **Apps Script monitor** check |

4. Choose `testAlert` from the function menu → **Run**, and approve access. Confirm the test message arrives on every channel.
5. Choose `setup` → **Run**. The log shows the **browser-check secret**; copy it.
6. Click **Deploy → New deployment → Web app**. Set **Execute as: Me** and **Who has access: Anyone**, then click **Deploy** and copy the URL that ends in `/exec`.

## 5. GitHub (browser checks)
This repo is public to keep GitHub Actions free; no keys are stored in the code.

1. Go to **Settings → Secrets and variables → Actions** and add three secrets:
   - `HUB_URL`: the `/exec` URL from step 4.6
   - `HUB_SECRET`: the secret from step 4.5
   - `HC_PING_URL`: the ping URL of the **Browser checks** check
2. Go to **Actions → browser-checks → Run workflow**. The run should go green, and its log should list `OK` lines.

## 6. Failure tests (run all four once)
1. **Page check:** in `Config.gs`, change `'Active campaigns'` under PAGES to `'xyz-test'`. Run `runChecks` twice; an alert should arrive. Change it back and run again; a "Fixed" message should arrive.
2. **No-donations alarm:** set `NO_DONATION_HOURS: 0.01`, run `runChecks`, and confirm the alert. Set it back to 6.
3. **Monitor stopped:** in Apps Script, open **Triggers (clock icon)** and delete the trigger. Healthchecks should alert within about 20 min. Run `setup` to restore it.
4. **Browser check:** in GitHub, edit `browser-checks/check.mjs` and change `a.donate-popup:visible` to `a.donate-popup-x:visible`. Run the workflow; you should get "no visible Donate button" alerts. Revert the change and run again; you should get "Fixed".

## Upkeep (every 2 weeks, about 10 min)
- Run `showStatus`, check that both Healthchecks checks are green, and skim the GitHub Actions runs.
- **Before planned site work:** run `muteFor2Hours`. Run `unmute` when you're done.
- **If site details change, update the checks:**
  - If the headings "Active campaigns" or "Finished campaigns" are renamed, update `ACTIVE_HEADING`/`FINISHED_HEADING` in `Config.gs`, and the same two lines at the top of `check.mjs`.
  - If the Donate buttons lose the `donate-popup` class, update `check.mjs`.
- **False alarms at night:** raise `NO_DONATION_HOURS`.
- **Note:** the browser checks open each Typeform about once an hour, so Typeform counts roughly 24 extra views per form per day.
