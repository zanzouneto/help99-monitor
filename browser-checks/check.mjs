// HELP99 browser checks
// Opens help99.co in a real browser and confirms that, on every active campaign,
// the Donorbox donation form actually opens. Also checks the newsletter Typeform
// popup and (once an hour) every Typeform linked from campaign pages.
// Results go to the Apps Script alert hub, which decides when to alert.

import { chromium } from 'playwright';

const SITE = (process.env.SITE || 'https://www.help99.co').replace(/\/$/, '');
const HUB_URL = process.env.HUB_URL || '';
const HUB_SECRET = process.env.HUB_SECRET || '';
const HC_PING_URL = process.env.HC_PING_URL || '';
const ACTIVE_HEADING = 'Active campaigns';
const FINISHED_HEADING = 'Finished campaigns';
const TIMEOUT = 25_000;
// Typeform counts every visit as a form view, so full Typeform checks run about once an hour.
const RUN_TYPEFORMS = process.env.FORCE_TYPEFORMS === '1' || new Date().getUTCMinutes() < 15;

// Analytics, ads and the cookie banner are blocked so checks are not counted as visitors.
const BLOCK = /googletagmanager\.com|google-analytics\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|facebook\.(net|com)|licdn\.com|ads\.linkedin\.com|amplitude\.com|cookieyes\.com|hotjar|clarity\.ms|youtube\.com|ytimg\.com|mpc-prod-[^/]*\.run\.app/i;

const short = (e) => String((e && e.message) || e).split('\n')[0].replace(/\s+/g, ' ').slice(0, 180);

export function parseActive(html) {
  const a = html.indexOf(ACTIVE_HEADING);
  if (a < 0) return [];
  let b = html.indexOf(FINISHED_HEADING, a);
  if (b < 0) b = html.length;
  const re = /href="(?:https?:\/\/(?:www\.)?help99\.co)?\/patches\/([a-z0-9-]+)\/?"/gi;
  const out = [];
  for (const m of html.slice(a, b).matchAll(re)) {
    const s = m[1].toLowerCase();
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

async function withRetry(fn) {
  const first = await fn();
  if (first.ok) return first;
  await new Promise((r) => setTimeout(r, 3000));
  const second = await fn();
  if (!second.ok) second.detail = `${second.detail} (failed twice)`;
  return second;
}

export async function checkCampaign(context, site, slug, typeforms) {
  const url = `${site}/patches/${slug}`;
  const base = { id: `campaign:${slug}`, name: `Donate popup – ${slug}`, url, group: 'campaigns' };
  const page = await context.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    if (!resp || resp.status() !== 200) return { ...base, ok: false, detail: `HTTP ${resp ? resp.status() : 'no response'}` };
    const title = (await page.title()).replace(/\s*\|\s*Help99\s*$/i, '').trim();
    if (title) base.name = `Donate popup – ${title}`;

    const ids = await page.$$eval('a[href*="typeform.com/to/"]', (as) =>
      as.map((a) => (a.href.match(/typeform\.com\/to\/([A-Za-z0-9]+)/) || [])[1]).filter(Boolean));
    for (const id of ids) if (!typeforms.has(id)) typeforms.set(id, title || slug);

    const loaded = await page
      .waitForFunction(() => !!customElements.get('dbox-widget'), null, { timeout: TIMEOUT })
      .then(() => true, () => false);
    if (!loaded) return { ...base, ok: false, detail: 'Donorbox widget script did not load' };

    const button = page.locator('a.donate-popup-x:visible').first();
    if (!(await button.count())) return { ...base, ok: false, detail: 'no visible Donate button' };
    await button.click();

    const form = page.locator('dbox-widget#popup #donation_form');
    const opened = await form.waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => true, () => false);
    if (!opened) {
      const where = page.url().startsWith(url) ? '' : ` (browser went to ${page.url().slice(0, 80)})`;
      return { ...base, ok: false, detail: `donation form did not open within ${TIMEOUT / 1000}s${where}` };
    }
    const text = await form.innerText();
    if (!/\d/.test(text)) return { ...base, ok: false, detail: 'donation form opened but shows no amounts' };
    return { ...base, ok: true, detail: '' };
  } catch (e) {
    return { ...base, ok: false, detail: short(e) };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function checkNewsletterPopup(context, site) {
  const base = { id: 'typeform-popup:newsletter', name: 'Newsletter popup (Typeform)', url: `${site}/`, group: 'typeform' };
  const page = await context.newPage();
  try {
    await page.goto(`${site}/`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const btn = page.locator('[data-tf-popup]:visible').first();
    if (!(await btn.count())) return { ...base, ok: false, detail: 'no visible newsletter button' };
    const ready = await page.waitForFunction(() => !!window.tf, null, { timeout: TIMEOUT }).then(() => true, () => false);
    if (!ready) return { ...base, ok: false, detail: 'Typeform embed script did not load' };
    await btn.click();
    const iframe = page.locator('iframe[src*="typeform.com"]').first();
    const shown = await iframe.waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => true, () => false);
    if (!shown) return { ...base, ok: false, detail: 'popup did not open' };
    const frame = iframe.contentFrame();
    const rendered = await frame.locator('button:visible').first()
      .waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => true, () => false);
    return rendered ? { ...base, ok: true, detail: '' } : { ...base, ok: false, detail: 'popup opened but the form did not render' };
  } catch (e) {
    return { ...base, ok: false, detail: short(e) };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function checkTypeform(context, id, pageName) {
  const url = `https://form.typeform.com/to/${id}`;
  const base = { id: `typeform:${id}`, name: `Typeform ${id} (${pageName})`, url, group: 'typeform' };
  const page = await context.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    if (!resp || resp.status() !== 200) return { ...base, ok: false, detail: `HTTP ${resp ? resp.status() : 'no response'}` };
    const closed = await page.evaluate(() => {
      const d = window.rendererData;
      return d && d.accessScheduling ? d.accessScheduling.isFormClosed === true : false;
    });
    if (closed) return { ...base, ok: false, detail: 'form is closed' };
    const rendered = await page.locator('button:visible').first()
      .waitFor({ state: 'visible', timeout: TIMEOUT }).then(() => true, () => false);
    return rendered ? { ...base, ok: true, detail: '' } : { ...base, ok: false, detail: 'form did not render' };
  } catch (e) {
    return { ...base, ok: false, detail: short(e) };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function newContext(browser) {
  // Look like a normal Chrome (headless browsers get blocked more often), tagged so it can be filtered.
  const probe = await browser.newPage();
  const ua = (await probe.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome') + ' HELP99-Monitor';
  await probe.close();
  const context = await browser.newContext({ userAgent: ua, viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  await context.route('**/*', (route) => (BLOCK.test(route.request().url()) ? route.abort() : route.continue()));
  return context;
}

async function report(results, groups, complete) {
  if (!HUB_URL || !HUB_SECRET) {
    console.log('HUB_URL/HUB_SECRET not set – results not sent.');
    return { ok: true, note: 'not sent' };
  }
  try {
    const res = await fetch(HUB_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: HUB_SECRET, results, groups, complete }),
      redirect: 'follow',
    });
    const text = await res.text();
    if (res.ok && text.includes('"ok":true')) return { ok: true };
    return { ok: false, note: `hub answered HTTP ${res.status}: ${text.slice(0, 200)}` };
  } catch (e) {
    return { ok: false, note: `could not reach hub: ${short(e)}` };
  }
}

async function ping(path, body) {
  if (!HC_PING_URL) return;
  await fetch(HC_PING_URL + path, { method: 'POST', body: String(body).slice(0, 9000) }).catch(() => {});
}

async function main() {
  const results = [];
  const groups = [];
  let complete = true;
  let browser;
  try {
    const res = await fetch(`${SITE}/patches`);
    const slugs = res.ok ? parseActive(await res.text()) : [];
    if (!slugs.length) {
      results.push({ id: 'campaign-list', name: 'Active campaign list (browser)', group: 'campaigns', url: `${SITE}/patches`, ok: false,
        detail: res.ok ? 'no active campaigns found on /patches' : `/patches answered HTTP ${res.status}` });
    }

    browser = await chromium.launch();
    const context = await newContext(browser);
    const typeforms = new Map();
    for (const slug of slugs) results.push(await withRetry(() => checkCampaign(context, SITE, slug, typeforms)));
    if (slugs.length) groups.push('campaigns');

    if (RUN_TYPEFORMS) {
      results.push(await withRetry(() => checkNewsletterPopup(context, SITE)));
      for (const [id, name] of typeforms) results.push(await withRetry(() => checkTypeform(context, id, name)));
      groups.push('typeform');
    }
  } catch (e) {
    complete = false;
    results.push({ id: 'runner', name: 'Browser check runner', group: 'runner', ok: false, detail: short(e) });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  if (complete) results.push({ id: 'runner', name: 'Browser check runner', group: 'runner', ok: true, detail: '' });

  for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'}  ${r.name}${r.ok ? '' : ' – ' + r.detail}`);
  const sent = await report(results, groups, complete);
  const failing = results.filter((r) => !r.ok).length;
  if (sent.ok) await ping('', `${failing} failing of ${results.length}`);
  else {
    console.log(sent.note);
    await ping('/fail', sent.note);
  }
  if (!complete) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
