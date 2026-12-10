/**
 * HELP99 MONITOR – SETTINGS
 * Edit this file to change what is checked and when alerts fire.
 * Secrets (keys, tokens) do NOT go here – they go in
 * Project Settings → Script properties (see SETUP.md).
 */
const CONFIG = {
  SITE: 'https://www.help99.co',

  // Active campaigns are read from this page, between these two headings.
  CAMPAIGNS_PAGE: '/patches',
  ACTIVE_HEADING: 'Active campaigns',
  FINISHED_HEADING: 'Finished campaigns',

  // Fixed pages. Each must load (HTTP 200) and contain every text in mustContain.
  PAGES: [
    { name: 'Homepage', path: '/', mustContain: ['donorbox.org/widget', 'embed.typeform.com'] },
    { name: 'Patches page', path: '/patches', mustContain: ['Active campaigns'] },
  ],

  // Every active campaign page must contain all of these.
  CAMPAIGN_MUST_CONTAIN: ['donorbox.org/widget'],

  // Donorbox forms, Typeforms and Monobank jars found on campaign pages
  // are checked at most this often (to stay polite to those sites).
  THIRD_PARTY_EVERY_MINUTES: 15,
  CHECK_MONOBANK: true,

  // Stripe "no donations" alarm (needs STRIPE_KEY in Script properties).
  NO_DONATION_HOURS: 6,               // alert if no successful payment for this long
  FAILED_PAYMENTS: {                  // alert on a spike of failed payments
    WINDOW_MINUTES: 60,
    MIN_FAILED: 5,
    MIN_FAIL_RATE: 0.5,               // 0.5 = at least half of payments failed
  },

  // Vendor status pages (Atlassian Statuspage JSON).
  VENDOR_STATUS: [
    { name: 'Donorbox', url: 'https://status.donorbox.org/api/v2/status.json' },
    { name: 'Webflow', url: 'https://status.webflow.com/api/v2/status.json' },
    { name: 'Typeform', url: 'https://status.typeform.com/api/v2/status.json' },
  ],

  // Optional: Google Sheets that receive form entries. Alert if no new row for maxQuietHours.
  // Example: { name: 'Webflow donation form', sheetId: '1AbC...', tab: 'Sheet1', maxQuietHours: 24 }
  // Column A must hold the submission date/time.
  FORM_SHEETS: [],

  // Alert behaviour
  FAILS_BEFORE_ALERT: 2,              // consecutive failed runs before alerting (server checks)
  FAILS_BEFORE_ALERT_BROWSER: 1,      // browser checks already retry once themselves
  REMIND_EVERY_HOURS: 3,              // repeat the alert while something stays broken
  RUN_EVERY_MINUTES: 5,               // allowed: 1, 5, 10, 15, 30
};
