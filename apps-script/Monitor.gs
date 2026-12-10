/**
 * HELP99 MONITOR – ENGINE
 * You normally don't edit this file. Settings live in Config.gs,
 * secrets in Project Settings → Script properties.
 *
 * Functions you can run from the editor:
 *   setup()        – creates the timer, makes the browser-check secret, runs once
 *   testAlert()    – sends a test message to every alert channel
 *   runChecks()    – runs all checks now
 *   showStatus()   – prints the current state of every check to the log
 *   muteFor2Hours() / unmute() – silence alerts during planned site work
 *   resetState()   – forgets all check history
 */

// ───────────────────────── Entry points ─────────────────────────

function runChecks() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  const hc = prop_('HC_PING_URL');
  try {
    const now = Date.now();
    const results = [];
    const groupsRan = [];
    collect_(results, groupsRan, now);
    const counts = processResults_(results, groupsRan, 'srv', CONFIG.FAILS_BEFORE_ALERT, now);
    if (hc) ping_(hc, counts.failing + ' failing of ' + results.length + ' checks');
  } catch (err) {
    if (hc) ping_(hc + '/fail', String((err && err.stack) || err));
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/** Receives results from the browser checks (GitHub Actions). */
function doPost(e) {
  const out = function (o) {
    return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  };
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (x) {
    return out({ ok: false, error: 'bad json' });
  }
  const secret = prop_('WEBHOOK_SECRET');
  if (!secret || body.secret !== secret) return out({ ok: false, error: 'unauthorized' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return out({ ok: false, error: 'busy' });
  try {
    const results = (body.results || []).map(function (r) {
      return {
        id: String(r.id),
        name: String(r.name || r.id),
        ok: !!r.ok,
        detail: String(r.detail || ''),
        url: r.url ? String(r.url) : '',
        group: 'b:' + String(r.group || 'main'),
      };
    });
    // Only groups that fully ran this time may drop checks that disappeared.
    const ran = body.complete === false ? [] : (body.groups || []).map(function (g) { return 'b:' + g; });
    processResults_(results, ran, 'browser', CONFIG.FAILS_BEFORE_ALERT_BROWSER, Date.now());
    state_().setProperty('LAST_BROWSER_REPORT', String(Date.now()));
    return out({ ok: true, received: results.length });
  } finally {
    lock.releaseLock();
  }
}

function setup() {
  const props = PropertiesService.getScriptProperties();
  const hasChannel = prop_('ALERT_EMAILS') || (prop_('TELEGRAM_BOT_TOKEN') && prop_('TELEGRAM_CHAT_ID')) || prop_('SLACK_WEBHOOK_URL');
  if (!hasChannel) throw new Error('Add at least one alert channel in Script properties: ALERT_EMAILS, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, or SLACK_WEBHOOK_URL.');

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runChecks') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runChecks').timeBased().everyMinutes(CONFIG.RUN_EVERY_MINUTES).create();

  if (!prop_('WEBHOOK_SECRET')) {
    props.setProperty('WEBHOOK_SECRET', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  }
  Logger.log('Timer set: runChecks every ' + CONFIG.RUN_EVERY_MINUTES + ' min.');
  Logger.log('Browser-check secret (copy into GitHub secret HUB_SECRET): ' + prop_('WEBHOOK_SECRET'));
  if (!prop_('STRIPE_KEY')) Logger.log('Note: STRIPE_KEY not set – the "no donations" alarm is off.');
  if (!prop_('HC_PING_URL')) Logger.log('Note: HC_PING_URL not set – nobody is told if this script stops running.');
  runChecks();
  showStatus();
}

function testAlert() {
  const sent = sendAll_('🧪 HELP99 monitor test', 'If you can read this, alerts work.', 'If you can read this, alerts work.');
  Logger.log('Sent via: ' + (sent.ok.join(', ') || 'nothing'));
  if (sent.errors.length) Logger.log('Errors: ' + sent.errors.join(' | '));
}

function showStatus() {
  migrateState_();
  const all = state_().getProperties();
  const rows = Object.keys(all).filter(function (k) { return k.indexOf('S|') === 0; }).sort().map(function (k) {
    const s = JSON.parse(all[k]);
    return (s.ok ? 'OK    ' : 'FAIL  ') + s.name + (s.detail ? ' – ' + s.detail : '');
  });
  Logger.log(rows.length ? rows.join('\n') : 'No checks recorded yet.');
}

function muteFor2Hours() {
  state_().setProperty('MUTE_UNTIL', String(Date.now() + 2 * 3600e3));
  Logger.log('Alerts muted for 2 hours (checks keep running).');
}

function unmute() {
  state_().deleteProperty('MUTE_UNTIL');
  Logger.log('Alerts back on.');
}

function resetState() {
  migrateState_();
  const props = state_();
  Object.keys(props.getProperties()).forEach(function (k) {
    if (k.indexOf('S|') === 0 || k === 'LAST_THIRDPARTY') props.deleteProperty(k);
  });
  Logger.log('Check history cleared.');
}

// ───────────────────────── Checks ─────────────────────────

function collect_(results, groupsRan, now) {
  const site = CONFIG.SITE.replace(/\/$/, '');

  // 1. Fixed pages
  const pageUrls = CONFIG.PAGES.map(function (p) { return site + p.path; });
  const pageRes = fetchAll_(pageUrls);
  let campaignsHtml = null;
  CONFIG.PAGES.forEach(function (p, i) {
    const r = pageRes[i];
    const missing = r.code === 200 ? p.mustContain.filter(function (t) { return r.text.indexOf(t) < 0; }) : [];
    const ok = r.code === 200 && missing.length === 0;
    results.push({
      id: 'page:' + p.path, name: p.name, group: 'pages', url: pageUrls[i], ok: ok,
      detail: ok ? '' : (r.code === 200 ? 'missing "' + missing.join('", "') + '"' : httpDetail_(r)),
    });
    if (p.path === CONFIG.CAMPAIGNS_PAGE && r.code === 200) campaignsHtml = r.text;
  });
  if (campaignsHtml === null) {
    const r = fetchAll_([site + CONFIG.CAMPAIGNS_PAGE])[0];
    if (r.code === 200) campaignsHtml = r.text;
  }

  // 2. Active campaign pages
  const links = { donorbox: {}, typeform: {}, monobank: {} };
  const slugs = campaignsHtml ? parseActiveCampaigns_(campaignsHtml) : [];
  if (campaignsHtml && slugs.length === 0) {
    results.push({
      id: 'campaign-list', name: 'Active campaign list', group: 'pages', ok: false, url: site + CONFIG.CAMPAIGNS_PAGE,
      detail: 'could not find any active campaigns between "' + CONFIG.ACTIVE_HEADING + '" and "' + CONFIG.FINISHED_HEADING + '"',
    });
  } else if (slugs.length) {
    results.push({ id: 'campaign-list', name: 'Active campaign list', group: 'pages', ok: true, detail: slugs.length + ' active' });
    const urls = slugs.map(function (s) { return site + CONFIG.CAMPAIGNS_PAGE + '/' + s; });
    const res = fetchAll_(urls);
    slugs.forEach(function (slug, i) {
      const r = res[i];
      const name = r.code === 200 ? pageTitle_(r.text, slug) : slug;
      const missing = r.code === 200 ? CONFIG.CAMPAIGN_MUST_CONTAIN.filter(function (t) { return r.text.indexOf(t) < 0; }) : [];
      const ok = r.code === 200 && missing.length === 0;
      results.push({
        id: 'campaign:' + slug, name: 'Campaign page – ' + name, group: 'campaigns', url: urls[i], ok: ok,
        detail: ok ? '' : (r.code === 200 ? 'missing "' + missing.join('", "') + '"' : httpDetail_(r)),
      });
      if (r.code === 200) extractLinks_(r.text, name, links);
    });
    groupsRan.push('campaigns');
  }

  // 3. Donorbox forms, Typeforms, Monobank jars (throttled)
  const last = Number(state_().getProperty('LAST_THIRDPARTY') || 0);
  const due = now - last >= CONFIG.THIRD_PARTY_EVERY_MINUTES * 60000 - 60000;
  if (due && slugs.length) {
    checkThirdParty_(links, results);
    groupsRan.push('thirdparty');
    state_().setProperty('LAST_THIRDPARTY', String(now));
  }

  // 4. Stripe
  const stripeKey = prop_('STRIPE_KEY');
  if (stripeKey) checkStripe_(stripeKey, now).forEach(function (r) { results.push(r); });

  // 5. Vendor status pages
  checkVendors_().forEach(function (r) { results.push(r); });

  // 6. Form sheets
  CONFIG.FORM_SHEETS.forEach(function (s) { results.push(checkSheet_(s, now)); });
}

function parseActiveCampaigns_(html) {
  const a = html.indexOf(CONFIG.ACTIVE_HEADING);
  if (a < 0) return [];
  let b = html.indexOf(CONFIG.FINISHED_HEADING, a);
  if (b < 0) b = html.length;
  const section = html.slice(a, b);
  const re = /href="(?:https?:\/\/(?:www\.)?help99\.co)?\/patches\/([a-z0-9-]+)\/?"/gi;
  const seen = {};
  const out = [];
  let m;
  while ((m = re.exec(section)) !== null) {
    const s = m[1].toLowerCase();
    if (!seen[s]) { seen[s] = true; out.push(s); }
  }
  return out;
}

const DONORBOX_NOT_CAMPAIGNS_ = ['widget', 'widgets', 'embed', 'assets', 'packs', 'images', 'install-popup-button', 'nonprofit-blog', 'donation', 'org', 'cdn-cgi'];

function extractLinks_(html, pageName, links) {
  let m;
  const db = /donorbox\.org\/(?:embed\/)?([a-z0-9][a-z0-9-]*)/gi;
  while ((m = db.exec(html)) !== null) {
    const s = m[1].toLowerCase();
    if (DONORBOX_NOT_CAMPAIGNS_.indexOf(s) < 0 && !links.donorbox[s]) links.donorbox[s] = pageName;
  }
  const tf = /(?:typeform\.com\/to\/|data-tf-(?:popup|widget|slider|sidetab|live)=")([A-Za-z0-9]{6,})/g;
  while ((m = tf.exec(html)) !== null) {
    if (!links.typeform[m[1]]) links.typeform[m[1]] = pageName;
  }
  if (CONFIG.CHECK_MONOBANK) {
    const mb = /send\.monobank\.ua\/jar\/([A-Za-z0-9]+)/g;
    while ((m = mb.exec(html)) !== null) {
      if (!links.monobank[m[1]]) links.monobank[m[1]] = pageName;
    }
  }
}

function checkThirdParty_(links, results) {
  const jobs = [];
  Object.keys(links.donorbox).forEach(function (s) {
    jobs.push({ kind: 'donorbox', key: s, url: 'https://donorbox.org/embed/' + s, page: links.donorbox[s] });
  });
  Object.keys(links.typeform).forEach(function (id) {
    jobs.push({ kind: 'typeform', key: id, url: 'https://form.typeform.com/to/' + id, page: links.typeform[id] });
  });
  Object.keys(links.monobank).forEach(function (id) {
    jobs.push({ kind: 'monobank', key: id, url: 'https://send.monobank.ua/jar/' + id, page: links.monobank[id] });
  });
  const res = fetchAll_(jobs.map(function (j) { return j.url; }));
  jobs.forEach(function (j, i) {
    const r = res[i];
    let ok = r.code === 200;
    let detail = ok ? '' : httpDetail_(r);
    let name;
    if (j.kind === 'donorbox') {
      name = 'Donorbox form – ' + j.key;
      if (ok && r.text.indexOf('new_donation') < 0 && r.text.indexOf('donation-form') < 0) {
        ok = false; detail = 'donation form missing (campaign closed or page changed?)';
      }
    } else if (j.kind === 'typeform') {
      name = 'Typeform ' + j.key + ' (' + j.page + ')';
      if (ok && r.text.indexOf('"isFormClosed":true') >= 0) { ok = false; detail = 'form is closed'; }
      else if (ok && r.text.indexOf('"is_public":false') >= 0) { ok = false; detail = 'form is not public'; }
    } else {
      name = 'Monobank jar ' + j.key + ' (' + j.page + ')';
    }
    results.push({ id: j.kind + ':' + j.key, name: name, group: 'thirdparty', url: j.url, ok: ok, detail: detail });
  });
}

function checkStripe_(key, now) {
  const r = fetchOne_('https://api.stripe.com/v1/charges?limit=100', { headers: { Authorization: 'Bearer ' + key } });
  if (r.code !== 200) {
    let msg = httpDetail_(r);
    try { msg += ': ' + JSON.parse(r.text).error.message; } catch (x) { /* keep short */ }
    return [{ id: 'stripe:api', name: 'Stripe API', group: 'stripe', ok: false, detail: msg, alertAfter: 3 }];
  }
  const charges = JSON.parse(r.text).data || [];
  const out = [{ id: 'stripe:api', name: 'Stripe API', group: 'stripe', ok: true, detail: '' }];

  // a) no successful donation for too long
  let lastOk = null;
  for (let i = 0; i < charges.length; i++) {
    if (charges[i].status === 'succeeded') { lastOk = charges[i]; break; }
  }
  const limitMs = CONFIG.NO_DONATION_HOURS * 3600e3;
  if (!lastOk) {
    out.push({ id: 'stripe:donations', name: 'Donations (Stripe)', group: 'stripe', ok: false, alertAfter: 1, detail: 'no successful payment in the last ' + charges.length + ' charges' });
  } else {
    const age = now - lastOk.created * 1000;
    out.push({
      id: 'stripe:donations', name: 'Donations (Stripe)', group: 'stripe', ok: age <= limitMs, alertAfter: 1,
      detail: 'last successful payment ' + ago_(age) + ' ago (limit ' + CONFIG.NO_DONATION_HOURS + 'h)',
    });
  }

  // b) spike of failed payments
  const fp = CONFIG.FAILED_PAYMENTS;
  const since = now / 1000 - fp.WINDOW_MINUTES * 60;
  const recent = charges.filter(function (c) { return c.created >= since; });
  const failed = recent.filter(function (c) { return c.status === 'failed'; });
  const rate = recent.length ? failed.length / recent.length : 0;
  const spike = failed.length >= fp.MIN_FAILED && rate >= fp.MIN_FAIL_RATE;
  let reasons = '';
  if (spike) {
    const counts = {};
    failed.forEach(function (c) { const k = c.failure_code || 'unknown'; counts[k] = (counts[k] || 0) + 1; });
    reasons = ' – ' + Object.keys(counts).map(function (k) { return k + ' ×' + counts[k]; }).join(', ');
  }
  out.push({
    id: 'stripe:failures', name: 'Failed payments (Stripe)', group: 'stripe', ok: !spike, alertAfter: 1,
    detail: failed.length + ' of ' + recent.length + ' payments failed in the last ' + fp.WINDOW_MINUTES + ' min' + reasons,
  });
  return out;
}

function checkVendors_() {
  const res = fetchAll_(CONFIG.VENDOR_STATUS.map(function (v) { return v.url; }));
  return CONFIG.VENDOR_STATUS.map(function (v, i) {
    const r = res[i];
    const base = { id: 'vendor:' + v.name.toLowerCase(), name: v.name + ' status page', group: 'vendors', url: v.url.replace(/\/api\/v2\/status\.json$/, '') };
    if (r.code !== 200) return Object.assign(base, { ok: false, alertAfter: 3, detail: 'status page unreachable (' + httpDetail_(r) + ')' });
    try {
      const s = JSON.parse(r.text).status;
      const ok = s.indicator === 'none';
      return Object.assign(base, { ok: ok, alertAfter: 1, detail: ok ? '' : v.name + ' reports: ' + s.description + ' (' + s.indicator + ')' });
    } catch (x) {
      return Object.assign(base, { ok: false, alertAfter: 3, detail: 'unexpected status page format' });
    }
  });
}

function checkSheet_(s, now) {
  const base = { id: 'sheet:' + s.sheetId + ':' + s.tab, name: s.name, group: 'sheets', url: 'https://docs.google.com/spreadsheets/d/' + s.sheetId };
  try {
    const sh = SpreadsheetApp.openById(s.sheetId).getSheetByName(s.tab);
    if (!sh) return Object.assign(base, { ok: false, detail: 'tab "' + s.tab + '" not found' });
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return Object.assign(base, { ok: false, detail: 'no entries yet' });
    const v = sh.getRange(lastRow, 1).getValue();
    const t = v instanceof Date ? v.getTime() : Date.parse(v);
    if (isNaN(t)) return Object.assign(base, { ok: false, detail: 'column A of the last row is not a date' });
    const age = now - t;
    return Object.assign(base, { ok: age <= s.maxQuietHours * 3600e3, detail: 'last entry ' + ago_(age) + ' ago (limit ' + s.maxQuietHours + 'h)' });
  } catch (x) {
    return Object.assign(base, { ok: false, detail: 'cannot open sheet: ' + x.message });
  }
}

// ───────────────────────── Alert state + routing ─────────────────────────

/**
 * Compares results with stored state; alerts on new problems (after N failures),
 * reminds while broken, and announces recoveries.
 */
function processResults_(results, groupsRan, ns, defaultAlertAfter, now) {
  migrateState_();
  const props = state_();
  const all = props.getProperties();
  const prefix = 'S|' + ns + ':';
  const events = { down: [], remind: [], up: [] };
  const seen = {};
  const toSet = {};
  let failing = 0;

  results.forEach(function (r) {
    const key = prefix + r.id;
    seen[key] = true;
    let st = all[key] ? JSON.parse(all[key]) : { fails: 0, alerted: false, since: 0, lastAlert: 0 };
    if (r.ok) {
      if (st.alerted) events.up.push({ r: r, since: st.since });
      st = { fails: 0, alerted: false, since: 0, lastAlert: 0 };
    } else {
      failing++;
      st.fails = (st.fails || 0) + 1;
      if (!st.since) st.since = now;
      const need = r.alertAfter || defaultAlertAfter;
      if (!st.alerted && st.fails >= need) {
        st.alerted = true; st.lastAlert = now;
        events.down.push({ r: r, since: st.since });
      } else if (st.alerted && now - st.lastAlert >= CONFIG.REMIND_EVERY_HOURS * 3600e3) {
        st.lastAlert = now;
        events.remind.push({ r: r, since: st.since });
      }
    }
    st.name = r.name; st.group = r.group; st.ok = r.ok; st.detail = r.detail || ''; st.url = r.url || ''; st.checkedAt = now;
    toSet[key] = JSON.stringify(st);
  });

  // Forget checks that no longer exist (e.g. a campaign moved to "finished").
  Object.keys(all).forEach(function (k) {
    if (k.indexOf(prefix) !== 0 || seen[k]) return;
    let g = null;
    try { g = JSON.parse(all[k]).group; } catch (x) { /* corrupt entry */ }
    if (g === null || groupsRan.indexOf(g) >= 0) props.deleteProperty(k);
  });
  if (Object.keys(toSet).length) props.setProperties(toSet);

  notify_(events, now);
  return { failing: failing };
}

function notify_(events, now) {
  if (!events.down.length && !events.remind.length && !events.up.length) return;
  const muteUntil = Number(state_().getProperty('MUTE_UNTIL') || 0);
  if (muteUntil > now) return;

  const MAX = 12;
  const plain = [];
  const html = [];
  const section = function (title, items, extra) {
    if (!items.length) return;
    plain.push(title); html.push('<b>' + esc_(title) + '</b>');
    items.slice(0, MAX).forEach(function (it) {
      const tail = extra(it);
      plain.push('• ' + it.r.name + (it.r.detail ? ': ' + it.r.detail : '') + tail + (it.r.url ? '\n  ' + it.r.url : ''));
      html.push('• ' + (it.r.url ? '<a href="' + esc_(it.r.url) + '">' + esc_(it.r.name) + '</a>' : esc_(it.r.name)) +
        (it.r.detail ? ': ' + esc_(it.r.detail) : '') + esc_(tail));
    });
    if (items.length > MAX) {
      plain.push('…and ' + (items.length - MAX) + ' more');
      html.push('…and ' + (items.length - MAX) + ' more');
    }
    plain.push(''); html.push('');
  };
  section('🔴 New problem' + (events.down.length > 1 ? 's' : ''), events.down, function () { return ''; });
  section('⏰ Still broken', events.remind, function (it) { return ' (since ' + ago_(now - it.since) + ')'; });
  section('✅ Fixed', events.up, function (it) { return it.since ? ' (was down ' + ago_(now - it.since) + ')' : ''; });

  let subject;
  if (events.down.length) subject = '🔴 HELP99 alert: ' + events.down[0].r.name + (events.down.length > 1 ? ' +' + (events.down.length - 1) + ' more' : '');
  else if (events.remind.length) subject = '⏰ HELP99 still broken: ' + events.remind[0].r.name + (events.remind.length > 1 ? ' +' + (events.remind.length - 1) + ' more' : '');
  else subject = '✅ HELP99 recovered: ' + events.up[0].r.name + (events.up.length > 1 ? ' +' + (events.up.length - 1) + ' more' : '');

  const sent = sendAll_(subject, plain.join('\n').trim(), html.join('\n').trim());
  if (!sent.ok.length) throw new Error('Could not deliver alert on any channel: ' + sent.errors.join(' | '));
}

function sendAll_(subject, plainText, htmlText) {
  const ok = [];
  const errors = [];
  const emails = prop_('ALERT_EMAILS');
  if (emails) {
    try {
      MailApp.sendEmail({ to: emails, subject: subject, body: plainText + '\n\n— HELP99 monitor' });
      ok.push('email');
    } catch (x) { errors.push('email: ' + x.message); }
  }
  const tgToken = prop_('TELEGRAM_BOT_TOKEN');
  const tgChats = prop_('TELEGRAM_CHAT_ID');
  if (tgToken && tgChats) {
    // Telegram allows 4096 characters; if the formatted text is too long, fall back to plain text.
    const rich = '<b>' + esc_(subject) + '</b>\n\n' + htmlText;
    const msg = rich.length <= 4000
      ? { text: rich, parse_mode: 'HTML' }
      : { text: (subject + '\n\n' + plainText).slice(0, 4000) };
    tgChats.split(',').map(function (s) { return s.trim(); }).filter(String).forEach(function (chat) {
      const r = fetchOne_('https://api.telegram.org/bot' + tgToken + '/sendMessage', {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify(Object.assign({ chat_id: chat, disable_web_page_preview: true }, msg)),
      });
      if (r.code === 200) ok.push('telegram ' + chat); else errors.push('telegram ' + chat + ': ' + httpDetail_(r) + ' ' + r.text.slice(0, 200));
    });
  }
  const slack = prop_('SLACK_WEBHOOK_URL');
  if (slack) {
    const r = fetchOne_(slack, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text: '*' + subject + '*\n' + plainText }) });
    if (r.code === 200) ok.push('slack'); else errors.push('slack: ' + httpDetail_(r) + ' ' + r.text.slice(0, 200));
  }
  return { ok: ok, errors: errors };
}

// ───────────────────────── Helpers ─────────────────────────

/**
 * Check history is kept in the owner's User properties, so Project Settings →
 * Script properties only shows your settings and keys (that page lists 50 at most).
 */
function state_() {
  return PropertiesService.getUserProperties();
}

/** One-time move of check history out of Script properties (older versions kept it there). */
function migrateState_() {
  const sp = PropertiesService.getScriptProperties();
  const all = sp.getProperties();
  const old = Object.keys(all).filter(function (k) {
    return k.indexOf('S|') === 0 || k === 'LAST_THIRDPARTY' || k === 'LAST_BROWSER_REPORT' || k === 'MUTE_UNTIL';
  });
  if (!old.length) return;
  const copy = {};
  old.forEach(function (k) { copy[k] = all[k]; });
  state_().setProperties(copy);
  old.forEach(function (k) { sp.deleteProperty(k); });
}

function prop_(k) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  return v ? String(v).trim() : '';
}

/** Fetches many URLs in parallel; one broken URL never breaks the others. */
function fetchAll_(urls) {
  if (!urls.length) return [];
  const reqs = urls.map(function (u) { return { url: u, muteHttpExceptions: true, followRedirects: true }; });
  try {
    return UrlFetchApp.fetchAll(reqs).map(wrap_);
  } catch (x) {
    return urls.map(function (u) { return fetchOne_(u, {}); });
  }
}

function fetchOne_(url, opts) {
  const o = Object.assign({ muteHttpExceptions: true, followRedirects: true }, opts || {});
  try {
    return wrap_(UrlFetchApp.fetch(url, o));
  } catch (x) {
    return { code: 0, text: '', error: x.message };
  }
}

function wrap_(resp) {
  return { code: resp.getResponseCode(), text: resp.getContentText() || '', error: '' };
}

function httpDetail_(r) {
  return r.code ? 'HTTP ' + r.code : 'unreachable (' + (r.error || 'network error').slice(0, 120) + ')';
}

function ping_(url, body) {
  fetchOne_(url, { method: 'post', payload: String(body).slice(0, 9000) });
}

function pageTitle_(html, fallback) {
  const m = html.match(/<title>([^<]*)<\/title>/i);
  if (!m) return fallback;
  return m[1].replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s*\|\s*Help99\s*$/i, '').trim() || fallback;
}

function ago_(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ' + (m % 60) + 'm';
  return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}

function esc_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
