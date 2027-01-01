import { profitOf, PANEL_PASSWORD_DEFAULT, canonicalCurrency } from "./plans.js";

// ============================================================================
// DASHBOARD — server-rendered shell + a vanilla-JS client.
//
// No CDN, no framework, no build step: everything is inlined so the page still
// loads for a client on a Chinese network, and so a serverless cold start
// serves one document instead of a waterfall of assets.
// ============================================================================

/**
 * Derive the numbers the dashboard leads with, from the raw rows.
 * Exported separately so it can be unit-tested without rendering HTML.
 */
export function isSystemGeneratedRow(r) {
  return !!(r && !r.customer && (r.system_generated || r.label === "quota-page" || r.label === "seller-tool"));
}

export function systemGeneratedLabel(r) {
  if ((r && r.label) === "quota-page") return "Anonymous quota check";
  if ((r && r.label) === "seller-tool") return "Seller-tool generated link";
  return "System-generated link";
}

// ---------------------------------------------------------------------------
// How long a subscription actually lasts, in months.
//
// Needed because "Revenue / month" was summing FACE PRICES: an annual plan paid
// once and a monthly plan paid every month were added together and labelled
// monthly, so the bigger the discount you gave for committing, the richer the
// book looked. `billing_cycle` wins when the seller set it; otherwise the plan
// label is read ("200GB / 3 months" already carries the period, and asking for
// it twice is how it ends up missing).
// ---------------------------------------------------------------------------
const CYCLE_MONTHS = {
  monthly: 1, month: 1, m: 1, "1m": 1, "1mo": 1,
  quarterly: 3, quarter: 3, "3m": 3, "3mo": 3,
  "semi-annual": 6, semiannual: 6, "half-year": 6, halfyear: 6, "6m": 6, "6mo": 6,
  annual: 12, yearly: 12, year: 12, y: 12, "1y": 12, "12m": 12, "12mo": 12,
  // The panel and the seller's own notes are Chinese, and a whole-word label is
  // unambiguous even with no number in front of it ("512GB/月" is monthly).
  "月": 1, "月付": 1, "包月": 1, "单月": 1,
  "季": 3, "季付": 3, "季度": 3, "包季": 3, "双月": 2,
  "半年": 6, "包年": 12, "年付": 12, "年": 12,
};
const R_MONTH = /(\d+(?:\.\d+)?)\s*(?:months?|mos?)\b/;
const R_YEAR = /(\d+(?:\.\d+)?)\s*(?:years?|yrs?|y)\b/;
const R_DAY = /(\d+(?:\.\d+)?)\s*(?:days?|d)\b/;
const R_WEEK = /(\d+(?:\.\d+)?)\s*(?:weeks?|wks?|w)\b/;
// CJK has no word boundary, and the supplier panel's own labels are Chinese.
const R_CN_MONTH = /(\d+(?:\.\d+)?)\s*个?\s*月/;
const R_CN_YEAR = /(\d+(?:\.\d+)?)\s*年/;
const R_CN_WEEK = /(\d+(?:\.\d+)?)\s*(?:周|星期|礼拜)/;
const R_CN_DAY = /(\d+(?:\.\d+)?)\s*(?:天|日)/;

// "一年" and "三个月" are ordinary ways to label a plan here, and the digit
// patterns above only read Arabic numerals — so translate a CJK numeral that
// sits directly in front of a unit first. Deliberately narrow: one numeral
// character, and only when 年/月/周/个/天/星 follows it, which is where a real
// label puts it — so "3个月" and "三个月" both read as 3 and nothing else moves.
const CN_NUM = { "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10 };
const cnNumerals = (s) => s.replace(/([一二两三四五六七八九十])\s*(?=[年月周天个星])/g, (c) => String(CN_NUM[c[0]]));

/**
 * Months this row's price covers, or null when the row does not SAY one.
 * This function never falls back and never guesses — deciding what to do with a
 * missing period is the caller's job, and it has to say so out loud: see
 * revenueOf(), which assumes monthly for those rows and reports how many it did.
 */
export function cycleMonths(row) {
  for (const raw of [row && row.billing_cycle, row && row.plan]) {
    const s = cnNumerals(String(raw || "").toLowerCase().replace(/\s+/g, " ").trim());
    if (!s) continue;
    if (CYCLE_MONTHS[s] != null) return CYCLE_MONTHS[s];
    let m = s.match(R_MONTH); if (m && Number(m[1]) > 0) return Number(m[1]);
    m = s.match(R_YEAR); if (m && Number(m[1]) > 0) return Number(m[1]) * 12;
    m = s.match(R_CN_MONTH); if (m && Number(m[1]) > 0) return Number(m[1]);
    m = s.match(R_CN_YEAR); if (m && Number(m[1]) > 0) return Number(m[1]) * 12;
    m = s.match(R_WEEK); if (m && Number(m[1]) > 0) return Math.round((Number(m[1]) * 7) / 30.44 * 100) / 100;
    m = s.match(R_DAY); if (m && Number(m[1]) > 0) return Math.round((Number(m[1]) / 30.44) * 100) / 100;
    m = s.match(R_CN_WEEK); if (m && Number(m[1]) > 0) return Math.round((Number(m[1]) * 7) / 30.44 * 100) / 100;
    m = s.match(R_CN_DAY); if (m && Number(m[1]) > 0) return Math.round((Number(m[1]) / 30.44) * 100) / 100;
  }
  return null;
}

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * Monthly-normalised revenue, grouped by canonical currency. This book is
 * RMB-only (plans.js), so canonicalCurrency collapses blank/"CNY"/"¥"/"USD"
 * placeholder labels into the single RMB bucket — they were one price
 * wearing several labels, which used to render as "3 currencies".
 */
function revenueOf(active, day) {
  const byCurrency = {};
  let cycleBlind = 0, cycleBlindTotal = 0;
  for (const r of active) {
    const price = Number(r.price) || 0;
    if (price <= 0) continue;
    let months = cycleMonths(r);
    if (months === null) { cycleBlind++; cycleBlindTotal += price; months = 1; }
    const cur = canonicalCurrency(r.currency);
    const b = byCurrency[cur] || (byCurrency[cur] = { currency: cur, mrr: 0, arr: 0, atRisk30: 0, customers: 0 });
    const monthly = price / months;
    b.mrr += monthly;
    b.arr += monthly * 12;
    b.customers++;
    const d = day(r.supplier_expires);
    if (d !== null && d <= 30) b.atRisk30 += monthly;
  }
  const currencies = Object.keys(byCurrency).sort(
    (a, b) => byCurrency[b].mrr - byCurrency[a].mrr || a.localeCompare(b));
  for (const c of currencies) {
    const b = byCurrency[c];
    b.mrr = r2(b.mrr); b.arr = r2(b.arr); b.atRisk30 = r2(b.atRisk30);
  }
  // Blending currencies would repeat the original mistake somewhere else, so a
  // single headline figure only exists when the book has one currency in it.
  const single = currencies.length === 1 ? currencies[0] : null;
  return {
    currencies,
    byCurrency,
    currency: single,
    mixedCurrencies: currencies.length > 1,
    mrr: single ? byCurrency[single].mrr : null,
    arr: single ? byCurrency[single].arr : null,
    atRisk30: single ? byCurrency[single].atRisk30 : null,
    // Priced rows with no determinable period. Their price is treated as
    // monthly — which is what this reseller's catalogue sells — but counted and
    // shown, because the old number got it wrong *and* hid that it had guessed.
    // Date-span inference was considered and rejected: a renewed monthly
    // customer's created_at→expiry span is their whole subscription, so it
    // would read a 14-month subscriber as a 14-month plan and understate
    // revenue by 14x. Setting billing_cycle in the edit form is exact.
    cycleBlind,
    cycleBlindTotal: r2(cycleBlindTotal),
    assumedMonthly: cycleBlind,
    assumedFace: r2(cycleBlindTotal),
  };
}

export function summarise(rows) {
  return summariseAt(rows, new Date());
}

/** `now` is injectable so "expiring in N days" is testable without waiting. */
export function summariseAt(rows, now = new Date()) {
  const day = (d) => {
    if (!d) return null;
    const t = Date.parse(String(d).slice(0, 10) + "T00:00:00Z");
    return Number.isNaN(t) ? null : Math.round((t - Date.parse(now.toISOString().slice(0, 10) + "T00:00:00Z")) / 86400000);
  };

  // Anonymous quota-check links and seller-tool scratch links are useful
  // records, but they are NOT paying customers. Keep them visible on their own
  // filter, while excluding them from customer counts, renewal alerts, MRR and
  // profit so the dashboard stays financially accurate.
  const generated = rows.filter(isSystemGeneratedRow);
  const customerRows = rows.filter((r) => !isSystemGeneratedRow(r));
  const active = customerRows.filter((r) => !r.revoked);
  const revoked = customerRows.filter((r) => r.revoked);

  const withExp = active.map((r) => ({ r, d: day(r.supplier_expires) })).filter((x) => x.d !== null);
  const overdue = withExp.filter((x) => x.d < 0);
  const exp7 = withExp.filter((x) => x.d >= 0 && x.d <= 7);
  const exp30 = withExp.filter((x) => x.d > 7 && x.d <= 30);

  // A link with no recorded expiry is an unknown, not a healthy one — the
  // dashboard surfaces it separately so it can't hide a renewal.
  const unknownExp = active.filter((r) => !r.supplier_expires);

  // Supplier renewal is not a customer payment, especially on shared accounts.
  const unpaid = active.filter((r) => { const d = day(r.paid_until); return d === null || d < 0; });

  // Monthly-normalised, in the book's single (RMB) currency — see revenueOf(). The previous version of
  // this line was `active.reduce((s, r) => s + price)`, which was neither
  // monthly (that is a face price, whatever the cycle) nor one currency.
  const revenue = revenueOf(active, day);
  const quotable = active.filter((r) => r.total_gb > 0);
  const avgUsed = quotable.length
    ? quotable.reduce((s, r) => s + (Number(r.used_gb) || 0) / Number(r.total_gb), 0) / quotable.length
    : null;

  // Profit: what each active customer pays minus the catalogue cost of their
  // plan (see plans.js). Unknown plans are excluded rather than guessed.
  const profits = active.map(profitOf).filter((p) => p !== null);
  const profitMonthly = profits.length ? profits.reduce((a, b) => a + b, 0) : null;

  // Legacy base64 tokens cannot be revoked — worth knowing how many remain.
  const legacy = active.filter((r) => r.legacy).length;

  return {
    total: customerRows.length,
    allLinks: rows.length,
    generatedLinks: generated.length,
    generatedActive: generated.filter((r) => !r.revoked).length,
    active: active.length,
    revoked: revoked.length,
    overdue: overdue.length,
    expiring7: exp7.length,
    expiring30: exp30.length,
    unknownExpiry: unknownExp.length,
    unpaid: unpaid.length,
    mrr: revenue.mrr === null ? 0 : revenue.mrr,
    revenue,
    byCurrency: revenue.byCurrency,
    currency: revenue.currency,
    mixedCurrencies: revenue.mixedCurrencies,
    profitMonthly,
    avgQuotaUsedPct: avgUsed === null ? null : Math.round(avgUsed * 1000) / 10,
    legacy,
  };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Inline scripts live in a raw-text element: HTML entities such as &quot; and
// &gt; are not decoded there. Escape only sequences that can terminate or mangle
// the script tag; otherwise the dashboard client must remain real JavaScript.
const scriptEsc = (s) => String(s)
  .replace(/<\/script/gi, "<\\/script")
  .replace(/<!--/g, "<\\!--")
  .replace(/\u2028/g, "\\u2028")
  .replace(/\u2029/g, "\\u2029");

export function dashboardPage(host = "") {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0a0808">
<title>SP VPN — Dashboard</title>
<style>${CSS}</style>
</head><body>
<header class="topbar">
  <div class="wrap topbar-inner">
    <a class="brand" href="/admin" aria-label="SP VPN dashboard">
      <span class="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="none"><path d="M16 3.5 27 7.8v7.6c0 6.1-4.3 10.9-11 13.1C9.3 26.3 5 21.5 5 15.4V7.8L16 3.5Z" fill="currentColor" opacity=".18"/><path d="M16 4.5 26 8.3v7.1c0 5.4-3.6 9.8-10 12-6.4-2.2-10-6.6-10-12V8.3l10-3.8Z" stroke="currentColor" stroke-width="1.8"/><path d="m11 16 3.2 3.2 6.8-7" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
      <span class="brand-copy"><h1>SP VPN</h1><span>reseller dashboard</span></span>
    </a>
    <div class="top-actions">
      <button id="healthpill" class="pillbtn" title="System health — click for details" aria-label="System health">● checking…</button>
      <span class="live-status"><i></i><span>Live workspace</span></span>
      <a href="/qr" class="btn btn-secondary" style="text-decoration:none" title="Open QR Code Maker">📱 QR Maker</a>
      <button id="refresh" class="btn btn-secondary" aria-label="Refresh quota" title="Check supplier quota and expiry only; payments stay unchanged. Works through the customer book in pages, so a big list cannot be cut off — if it stops early, click again to resume.">
        <span class="btn-symbol" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M16.7 8A7 7 0 0 0 4.2 5.5L3 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M3 3.5V7h3.5M3.3 12A7 7 0 0 0 15.8 14.5L17 13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M17 16.5V13h-3.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span>
        <span class="btn-label">Refresh data</span>
      </button>
      <button id="add" class="btn btn-primary"><span class="plus" aria-hidden="true">＋</span> Add customer</button>
    </div>
  </div>
</header>

<main class="wrap page-main">
  <section class="hero" aria-labelledby="hero-title">
    <div class="hero-copy">
      <p class="eyebrow"><span class="eyebrow-line"></span> OPERATIONS OVERVIEW</p>
      <h2 id="hero-title">Keep every customer <em>connected.</em></h2>
      <p class="hero-lede">A clear view of renewals, usage, and revenue — so the next action is always easy to spot.</p>
      <div class="hero-foot"><span class="pulse-ring"><i></i></span><span id="sync">Waiting for your first sync</span></div>
    </div>
    <div class="hero-art" aria-hidden="true">
      <div class="art-glow"></div>
      <div class="art-orbit orbit-one"></div><div class="art-orbit orbit-two"></div>
      <div class="art-core"><span>SP</span><i></i></div>
      <span class="art-node node-one"></span><span class="art-node node-two"></span><span class="art-node node-three"></span>
      <div class="art-card art-card-top"><span class="art-card-icon">↗</span><span><b>Renewals</b><small>stay ahead</small></span></div>
      <div class="art-card art-card-bottom"><span class="art-card-icon green">✓</span><span><b>Protected</b><small>links stay private</small></span></div>
    </div>
  </section>

  <section id="stats" class="stats" aria-label="Key metrics"></section>

  <section class="customer-panel" aria-labelledby="customers-title">
    <div class="panel-heading">
      <div>
        <p class="eyebrow"><span class="eyebrow-line"></span> YOUR NETWORK</p>
        <h2 id="customers-title">Customer links</h2>
        <p class="panel-subtitle">Check updates supplier dates only. Use Pay to record each customer’s payment separately.</p>
      </div>
      <div class="panel-heading-side">
        <button type="button" id="find-shared" class="btn btn-secondary" title="Read-only scan: find customers backed by the same supplier subscription">
          <span class="btn-symbol" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M13.5 16.2v-1.1a3 3 0 0 0-3-3H5.8a3 3 0 0 0-3 3v1.1M8.2 9.1a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM13.1 3.3a3 3 0 0 1 0 5.8M14.2 12.2h.8a3 3 0 0 1 3 3v1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg></span>
          <span class="btn-label">Find shared links</span>
        </button>
        <button type="button" id="find-by-link" class="btn btn-secondary" title="Paste any link — original supplier or converted SP VPN — to see which customers it belongs to">
          <span class="btn-symbol" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><circle cx="8.8" cy="8.8" r="5.3" stroke="currentColor" stroke-width="1.7"/><path d="m13 13 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span>
          <span class="btn-label">Find by link</span>
        </button>
        <div class="tracked-count"><strong id="activeCount">—</strong><span>accounts tracked</span></div>
      </div>
    </div>

    <div class="toolbar">
      <label class="search-field" for="q">
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8.8" cy="8.8" r="5.3" stroke="currentColor" stroke-width="1.7"/><path d="m13 13 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
        <input id="q" type="search" placeholder="Search customers, supplier accounts, plans…" autocomplete="off">
      </label>
      <div class="toolbar-spacer"></div>
      <label class="select-wrap"><span class="sr-only">Filter customer links</span><select id="filter" aria-label="Filter customer links">
        <option value="all">Customers</option>
        <option value="action">Needs attention</option>
        <option value="generated">Anonymous quota checks</option>
        <option value="all-links">All links</option>
        <option value="expiring">Expiring ≤ 30 days</option>
        <option value="overdue">Overdue</option>
        <option value="unpaid">Unpaid</option>
        <option value="shared">Shared link customers</option>
        <option value="individual">Individual customers</option>
        <option value="legacy">Legacy links</option>
        <option value="revoked">Revoked</option>
      </select></label>
      <label class="select-wrap"><span class="sr-only">Sort customer links</span><select id="sort" aria-label="Sort customer links">
        <option value="expiry">Sort: expiry</option>
        <option value="name">Sort: name</option>
        <option value="price">Sort: price</option>
        <option value="created">Sort: newest</option>
      </select></label>
      <span id="meta" class="results-meta"></span>
    </div>

    <div class="tablewrap">
      <table>
        <thead><tr>
          <th>Customer</th><th>Plan &amp; billing</th><th>Renewal</th><th>Data usage</th><th>Payment</th><th>Share link</th><th><span class="sr-only">Actions</span></th>
        </tr></thead>
        <tbody id="rows"><tr><td colspan="7" class="loading"><span class="loader"></span> Loading your customers…</td></tr></tbody>
      </table>
    </div>
    <div class="panel-footer"><span class="footer-dot"></span> Supplier URLs are private and never shown here. Anonymous quota-check links are hidden from customer totals by default.</div>
  </section>
</main>

<div id="modal" class="modal" hidden role="dialog" aria-modal="true" aria-labelledby="mtitle">
  <div class="sheet">
    <div class="sheet-heading">
      <div><p class="eyebrow"><span class="eyebrow-line"></span> CUSTOMER PROFILE</p><h2 id="mtitle">Add customer</h2><p id="mhelp" class="sheet-help">Create a private link and keep its billing details close by.</p></div>
      <button type="button" id="close" class="icon-button" aria-label="Close dialog">×</button>
    </div>
    <form id="form">
      <input type="hidden" name="token">
      <input type="hidden" name="supplier_expires">
      <input type="hidden" name="total_gb">
      <input type="hidden" name="used_gb">
      <div class="form-section"><p class="form-section-title">Connection</p>
      <label>Customer type
        <select name="customer_type" id="customer-type">
          <option value="individual">Individual customer — original supplier link</option>
          <option value="shared">Shared link — use an existing customer's account</option>
        </select>
      </label>
      <label><span id="link-label">Original supplier link</span> <span class="req">*</span>
        <textarea name="link" rows="2" required placeholder="https://your-supplier/api/v1/client/subscribe?token=…"></textarea>
      </label>
      <p id="link-help" class="field-hint">Paste the link the SUPPLIER gave you — never one of our own customer or quota-check links.</p>
      <div id="shared-account" class="account-info" aria-live="polite" hidden></div>
      <label>Supplier account
        <input name="supplier_account" placeholder="Account name or email — not a password">
      </label>
      <p id="account-help" class="dim">Name the supplier account used by this link. Shared customers will inherit it.</p>
        <div id="peek" class="peek" hidden></div>
      </div>
      <div class="form-section"><p class="form-section-title">Customer details</p>
        <div class="two">
          <label>Customer name <input name="customer" placeholder="Ali"></label>
          <label>Plan <input name="plan" placeholder="200GB / 3 months"></label>
        </div>
        <div class="two">
          <label>Price <input name="price" type="number" step="0.01" placeholder="15.00"></label>
          <label>Currency <input name="currency" value="RMB" placeholder="RMB"></label>
        </div>
        <label>Billing cycle <input name="billing_cycle" placeholder="monthly"></label>
        <p class="field-hint">Payment is recorded separately with this customer's Pay button after saving.</p>
        <div class="two">
          <label>Panel account email <input name="account_email" type="email" placeholder="customer@gmail.com" title="Supplier panel login used to renew this customer"></label>
          <label>Panel password <input name="account_password" value="${esc(PANEL_PASSWORD_DEFAULT)}" title="Shared supplier panel password"></label>
        </div>
        <label>Notes <input name="notes" placeholder="Telegram @ali"></label>
      </div>
      <div id="result" class="result" aria-live="polite"></div>
      <div class="macts"><button type="button" id="cancel" class="btn btn-secondary">Cancel</button><button type="submit" class="btn btn-primary" id="save">Create private link</button></div>
    </form>
  </div>
</div>

<div id="healthmodal" class="modal" hidden role="dialog" aria-modal="true" aria-labelledby="health-title">
  <div class="sheet">
    <div class="sheet-heading"><div><p class="eyebrow"><span class="eyebrow-line"></span> SYSTEM STATUS</p><h2 id="health-title">System health</h2><p class="sheet-help">A quick end-to-end check of the store, supplier, and converter.</p></div><button type="button" id="healthclose" class="icon-button" aria-label="Close dialog">×</button></div>
    <div id="healthbody"><div class="loading"><span class="loader"></span> Checking…</div></div>
    <div class="macts"><button type="button" id="healthre" class="btn btn-secondary">↻ Re-check now</button><button type="button" id="healthdone" class="btn btn-primary">Done</button></div>
  </div>
</div>

<div id="pay-modal" class="modal" role="dialog" aria-modal="true" aria-labelledby="pay-title" hidden>
  <div class="sheet">
    <h2 id="pay-title">Record payment</h2>
    <p id="pay-info" class="dim"></p>
    <form id="pay-form">
      <input type="hidden" name="token">
      <label>Paid until <span class="req">*</span><input name="paid_until" type="date" required></label>
      <p class="dim">Confirm the date this customer has paid through. This records payment only; it does not charge them or renew the supplier account. Other customers stay unchanged.</p>
      <div id="pay-result" class="result" role="alert"></div>
      <div class="macts">
        <button type="button" id="pay-cancel" class="btn btn-secondary">Cancel</button>
        <button type="submit" id="pay-save" class="btn btn-primary">Pay — mark as paid</button>
      </div>
    </form>
  </div>
</div>
<div id="shared-modal" class="modal" hidden role="dialog" aria-modal="true" aria-labelledby="shared-title">
  <div class="sheet shared-sheet">
    <div class="sheet-heading">
      <div><p class="eyebrow"><span class="eyebrow-line"></span> SHARED SUBSCRIPTIONS</p><h2 id="shared-title">Find shared links</h2><p id="shared-help" class="sheet-help">Read-only scan of saved customer records. Nothing is changed, renewed or revoked.</p></div>
      <button type="button" id="shared-close" class="icon-button" aria-label="Close dialog">×</button>
    </div>
    <div id="shared-body" aria-live="polite"></div>
    <div class="macts"><button type="button" id="shared-done" class="btn btn-primary">Done</button></div>
  </div>
</div>

<div id="lookup-modal" class="modal" hidden role="dialog" aria-modal="true" aria-labelledby="lookup-title">
  <div class="sheet shared-sheet">
    <div class="sheet-heading">
      <div><p class="eyebrow"><span class="eyebrow-line"></span> LINK LOOKUP</p><h2 id="lookup-title">Find customers by link</h2><p id="lookup-help" class="sheet-help">Paste any link — the supplier's original link or one of our converted SP VPN links — and see which customers it belongs to. Read-only: nothing is changed.</p></div>
      <button type="button" id="lookup-close" class="icon-button" aria-label="Close dialog">×</button>
    </div>
    <label>Link
      <textarea id="lookup-link" rows="3" placeholder="https://your-supplier/subscribe?token=…  or  https://sp-vpn.netlify.app/all/SP%20VPN?t=…"></textarea>
    </label>
    <p class="field-hint">Original and converted links both work, on any of our domains. For a shared supplier account everyone on that account is listed, and the owner of the exact link pasted is marked.</p>
    <div id="lookup-result" aria-live="polite"></div>
    <div class="macts"><button type="button" id="lookup-cancel" class="btn btn-secondary">Close</button><button type="button" id="lookup-btn" class="btn btn-primary">Find customers</button></div>
  </div>
</div>

<div id="toast" class="toast" hidden role="status"></div>
<script>${scriptEsc(CLIENT)}</script>
</body></html>`;
}

const CSS = `
.account-info{padding:12px;border:1px solid var(--line);border-radius:10px;margin-bottom:12px;font-size:12px;line-height:1.6}
.account-name{overflow-wrap:anywhere;font-size:12px;font-weight:600}
.supplier-account{margin-top:7px;max-width:220px;padding-top:6px;border-top:1px solid var(--line)}
.customer-type{margin-top:5px}.paid-cell .mini,.renewal-cell .mini{margin-top:7px}
input:read-only{opacity:.75}

:root{
  --bg:#0a0808;--bg-deep:#050405;--surface:#141013;--surface-raised:#1a1418;--surface-soft:#100c0e;
  --line:rgba(255,110,122,.13);--line-strong:rgba(255,110,122,.22);--text:#f6f1f2;--muted:#a08e96;
  --muted-strong:#c2b1b9;--mint:#ff4d57;--mint-soft:rgba(255,77,87,.12);--violet:#d81b3f;
  --blue:#f0555f;--amber:#f7c96b;--red:#ff7d84;--shadow:0 24px 70px rgba(0,0,0,.28)
}
*{box-sizing:border-box}
[hidden]{display:none !important}
html{background:var(--bg-deep);scroll-behavior:smooth}
body{margin:0;min-width:320px;font-family:Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  color:var(--text);background:radial-gradient(900px 520px at 74% -12%,rgba(220,38,38,.17),transparent 65%),radial-gradient(700px 480px at 3% 38%,rgba(220,38,38,.07),transparent 68%),var(--bg);line-height:1.45}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.32;background-image:linear-gradient(rgba(255,255,255,.018) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.018) 1px,transparent 1px);background-size:48px 48px;mask-image:linear-gradient(to bottom,black,transparent 76%)}
button,input,textarea,select{font:inherit}
button{appearance:none}
button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:2px solid var(--mint);outline-offset:2px}
.wrap{width:100%;max-width:1320px;margin:0 auto;padding-left:32px;padding-right:32px}
.topbar{position:sticky;top:0;z-index:20;border-bottom:1px solid var(--line);background:rgba(10,8,9,.78);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}
.topbar-inner{min-height:78px;display:flex;align-items:center;justify-content:space-between;gap:24px}
.brand{display:inline-flex;align-items:center;gap:12px;color:var(--text);text-decoration:none;min-width:190px}
.brand-mark{display:grid;place-items:center;width:38px;height:38px;border:1px solid rgba(255,77,87,.28);border-radius:12px;color:var(--mint);background:linear-gradient(145deg,rgba(255,77,87,.16),rgba(216,27,63,.14));box-shadow:inset 0 1px rgba(255,255,255,.08)}
.brand-mark svg{width:26px;height:26px}.brand-copy{display:flex;flex-direction:column;line-height:1}.brand-copy h1{margin:0 0 5px;font-size:15px;letter-spacing:.04em;font-weight:800}.brand-copy span{color:var(--muted);font-size:10px;letter-spacing:.14em;text-transform:uppercase;font-weight:700}
.top-actions{display:flex;align-items:center;gap:10px}.live-status{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;color:var(--muted-strong);font-size:12px;border:1px solid var(--line);border-radius:999px;background:rgba(18,13,16,.55)}.live-status i,.pulse-ring i{display:block;width:7px;height:7px;border-radius:50%;background:var(--mint);box-shadow:0 0 0 4px rgba(255,77,87,.1),0 0 13px rgba(255,77,87,.8)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid transparent;border-radius:10px;padding:10px 14px;color:var(--text);font-size:12px;font-weight:750;line-height:1;cursor:pointer;transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease,background .18s ease}.btn:hover{transform:translateY(-1px)}.btn:active{transform:translateY(0)}.btn:disabled{opacity:.55;cursor:default;transform:none}.btn-primary{background:linear-gradient(135deg,#e8323f,#a3131f);color:#ffffff;box-shadow:0 8px 22px rgba(220,38,38,.16)}.btn-primary:hover{box-shadow:0 10px 28px rgba(220,38,38,.28)}.btn-secondary{background:rgba(24,18,22,.85);border-color:var(--line-strong);color:var(--muted-strong)}.btn-secondary:hover{border-color:rgba(255,77,87,.42);color:var(--text);background:rgba(32,22,27,.92)}.btn-symbol{display:grid;place-items:center}.btn-symbol svg{width:16px;height:16px}.plus{font-size:17px;font-weight:400;line-height:10px;margin-left:-2px}
.page-main{padding-top:44px;padding-bottom:88px;position:relative}.hero{min-height:224px;position:relative;display:grid;grid-template-columns:minmax(0,1fr) 360px;align-items:center;overflow:hidden;margin-bottom:27px;padding:34px 48px;border:1px solid var(--line);border-radius:24px;background:linear-gradient(110deg,rgba(26,18,22,.9),rgba(14,10,12,.7) 52%,rgba(43,15,20,.72));box-shadow:var(--shadow)}.hero:after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(90deg,rgba(255,77,87,.045),transparent 34%,rgba(216,27,63,.08))}.hero-copy{position:relative;z-index:2;max-width:600px}.eyebrow{display:flex;align-items:center;gap:9px;margin:0 0 12px;color:var(--mint);font-size:10px;font-weight:800;letter-spacing:.18em}.eyebrow-line{width:22px;height:1px;background:currentColor;opacity:.75}.hero h2{margin:0;font-size:clamp(28px,4vw,45px);letter-spacing:-.045em;line-height:1.08;font-weight:780}.hero h2 em{font-style:normal;color:var(--mint)}.hero-lede{max-width:490px;margin:14px 0 19px;color:var(--muted);font-size:14px;line-height:1.65}.hero-foot{display:flex;align-items:center;gap:9px;color:var(--muted-strong);font-size:11px}.pulse-ring{display:grid;place-items:center;width:16px;height:16px}.pulse-ring i{width:6px;height:6px}.hero-art{position:absolute;right:30px;top:0;width:400px;height:100%;opacity:.95}.art-glow{position:absolute;width:280px;height:220px;right:28px;top:4px;background:radial-gradient(circle,rgba(255,77,87,.14),rgba(216,27,63,.1) 36%,transparent 69%);filter:blur(8px)}.art-orbit{position:absolute;border:1px solid rgba(255,125,132,.18);border-radius:50%;transform:rotate(-24deg)}.orbit-one{width:270px;height:132px;right:47px;top:47px}.orbit-two{width:170px;height:250px;right:95px;top:-10px;transform:rotate(43deg)}.art-core{position:absolute;display:grid;place-items:center;right:150px;top:78px;width:80px;height:80px;border:1px solid rgba(255,77,87,.38);border-radius:50%;background:radial-gradient(circle at 35% 25%,rgba(255,77,87,.27),rgba(24,18,22,.9) 66%);box-shadow:0 0 0 12px rgba(255,77,87,.035),0 0 45px rgba(255,77,87,.18)}.art-core span{font-size:15px;letter-spacing:.1em;font-weight:850;color:var(--mint)}.art-core i{position:absolute;right:10px;top:10px;width:6px;height:6px;border-radius:50%;background:var(--mint);box-shadow:0 0 10px var(--mint)}.art-node{position:absolute;width:7px;height:7px;border-radius:50%;background:var(--violet);box-shadow:0 0 14px rgba(216,27,63,.9)}.node-one{right:66px;top:66px}.node-two{right:92px;bottom:36px;background:var(--mint);box-shadow:0 0 14px rgba(255,77,87,.9)}.node-three{right:274px;top:46px;background:var(--amber);box-shadow:0 0 14px rgba(247,201,107,.9)}.art-card{position:absolute;display:flex;align-items:center;gap:9px;padding:9px 12px;border:1px solid var(--line-strong);border-radius:11px;background:rgba(22,16,19,.82);box-shadow:0 12px 25px rgba(0,0,0,.22);backdrop-filter:blur(8px)}.art-card b,.art-card small{display:block}.art-card b{font-size:10px}.art-card small{color:var(--muted);font-size:9px;margin-top:2px}.art-card-top{right:4px;top:33px}.art-card-bottom{right:39px;bottom:24px}.art-card-icon{display:grid;place-items:center;width:22px;height:22px;border-radius:7px;color:var(--violet);background:rgba(216,27,63,.14);font-size:14px}.art-card-icon.green{color:var(--mint);background:rgba(255,77,87,.13)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:29px}.stat{position:relative;min-height:132px;overflow:hidden;padding:17px 18px;border:1px solid var(--line);border-radius:16px;background:linear-gradient(145deg,rgba(24,18,22,.9),rgba(15,11,14,.84));box-shadow:0 12px 26px rgba(0,0,0,.1);transition:border-color .2s ease,transform .2s ease}.stat:after{content:"";position:absolute;right:-25px;bottom:-45px;width:110px;height:110px;border-radius:50%;background:var(--stat-glow,rgba(255,77,87,.07));filter:blur(4px)}.stat:hover{transform:translateY(-2px);border-color:var(--line-strong)}.stat-head{position:relative;z-index:1;display:flex;align-items:center;gap:9px}.stat-icon{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;color:var(--mint);background:var(--mint-soft)}.stat-icon svg{width:14px;height:14px}.stat-kicker{color:var(--muted);font-size:10px;font-weight:750;letter-spacing:.08em;text-transform:uppercase}.stat-value{position:relative;z-index:1;display:block;margin-top:17px;color:var(--text);font-size:27px;letter-spacing:-.04em;line-height:1;font-weight:790}.stat-caption{position:relative;z-index:1;display:block;margin-top:9px;color:var(--muted);font-size:11px}.stat-caption .bad{color:#ffabb0;font-weight:700}.stat-caption .warn{color:#f9d98d;font-weight:700}.sub .warn{color:#f9d98d;font-weight:700}.stat.bad{--stat-glow:rgba(255,125,132,.1)}.stat.bad .stat-icon{color:var(--red);background:rgba(255,125,132,.11)}.stat.bad .stat-value{color:#ffabb0}.stat.warn{--stat-glow:rgba(247,201,107,.1)}.stat.warn .stat-icon{color:var(--amber);background:rgba(247,201,107,.11)}.stat.warn .stat-value{color:#f9d98d}.stat.good .stat-icon{color:var(--mint)}
.customer-panel{padding:27px 27px 0;border:1px solid var(--line);border-radius:22px;background:linear-gradient(145deg,rgba(19,14,17,.94),rgba(12,9,11,.92));box-shadow:var(--shadow)}.panel-heading{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;padding:0 2px 24px}.panel-heading .eyebrow{margin-bottom:8px}.panel-heading h2{margin:0;font-size:23px;letter-spacing:-.03em}.panel-subtitle{margin:5px 0 0;color:var(--muted);font-size:12px}.dim{color:var(--muted);font-size:11px}.tracked-count{display:flex;align-items:flex-end;gap:9px;padding-bottom:2px}.tracked-count strong{font-size:24px;letter-spacing:-.04em}.tracked-count span{color:var(--muted);font-size:11px;padding-bottom:3px}.toolbar{display:flex;align-items:center;gap:9px;min-height:54px;padding:8px 10px;margin-bottom:12px;border:1px solid var(--line);border-radius:13px;background:rgba(12,9,11,.65)}.search-field{display:flex;align-items:center;gap:9px;flex:1;min-width:190px;color:var(--muted)}.search-field svg{width:17px;height:17px;flex:none}.search-field input{width:100%;min-width:0;border:0;background:transparent;color:var(--text);font-size:12px;outline:0}.search-field input::placeholder{color:#9c828c}.toolbar-spacer{flex:1}.select-wrap{position:relative}.select-wrap:after{content:"⌄";position:absolute;right:11px;top:7px;color:var(--muted);font-size:14px;pointer-events:none}.toolbar select{appearance:none;min-width:144px;padding:8px 29px 8px 11px;border:1px solid var(--line);border-radius:8px;outline:0;background:var(--surface-soft);color:var(--muted-strong);font-size:11px;cursor:pointer}.toolbar select:hover{border-color:var(--line-strong);color:var(--text)}.results-meta{display:inline-block;min-width:78px;color:var(--muted);font-size:11px;text-align:right;white-space:nowrap}.tablewrap{overflow-x:auto;border:1px solid var(--line);border-radius:14px;background:rgba(10,8,9,.48)}table{width:100%;min-width:1110px;border-collapse:collapse;font-size:12px}th{padding:13px 15px;text-align:left;border-bottom:1px solid var(--line);color:#a58a93;font-size:10px;font-weight:750;letter-spacing:.1em;text-transform:uppercase;white-space:nowrap}td{padding:15px;border-bottom:1px solid var(--line);vertical-align:middle}tbody tr:last-child td{border-bottom:0}tbody tr{transition:background .18s ease}tbody tr:hover{background:rgba(255,77,87,.035)}tr.revoked{opacity:.54}tr.generated{background:rgba(247,201,107,.025)}tr.generated .avatar{color:var(--amber);background:rgba(247,201,107,.12)}.customer-cell{display:flex;align-items:center;gap:11px;min-width:170px}.avatar{display:grid;place-items:center;flex:none;width:34px;height:34px;border-radius:11px;color:#ffb3b8;background:linear-gradient(145deg,rgba(255,77,87,.22),rgba(216,27,63,.24));font-size:11px;font-weight:850;letter-spacing:.04em}.nm{font-size:12px;font-weight:750;white-space:nowrap}.sub{display:block;margin-top:3px;color:var(--muted);font-size:10px;line-height:1.35}.plan-cell{min-width:150px;color:var(--muted-strong);font-weight:650}.renewal-cell{min-width:130px}.date{margin-top:4px;color:var(--muted);font-size:10px}.usage-cell{width:186px;min-width:186px}.usage-top{display:flex;justify-content:space-between;gap:8px;margin-bottom:6px;color:var(--muted-strong);font-size:10px}.usage-top b{color:var(--text);font-weight:700}.bar{height:6px;overflow:hidden;border-radius:99px;background:#0a0808;box-shadow:inset 0 0 0 1px rgba(255,255,255,.035)}.bar i{display:block;height:100%;min-width:3px;border-radius:inherit;background:linear-gradient(90deg,var(--mint),#dc2626);box-shadow:0 0 9px rgba(255,77,87,.25)}.bar i.hot{background:linear-gradient(90deg,var(--amber),var(--red));box-shadow:0 0 9px rgba(255,125,132,.25)}.paid-cell{min-width:130px;color:var(--muted-strong);font-size:11px;white-space:nowrap}.paid-cell .pill{margin-left:4px}.lnk{display:block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--blue);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px}.link-cell{min-width:190px}.link-caption{display:flex;align-items:center;gap:5px;margin-top:4px;color:var(--muted);font-size:10px}.link-caption svg{width:11px;height:11px}.pill{display:inline-flex;align-items:center;gap:5px;padding:4px 8px;border-radius:999px;font-size:10px;font-weight:750;white-space:nowrap}.pill:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}.pill.red{color:var(--red);background:rgba(255,125,132,.11)}.pill.amber{color:var(--amber);background:rgba(247,201,107,.11)}.pill.green{color:var(--mint);background:rgba(255,77,87,.11)}.pill.gray{color:var(--muted);background:rgba(255,125,132,.11)}.mini{display:inline-flex;align-items:center;justify-content:center;padding:6px 8px;margin:0 3px 3px 0;border:1px solid var(--line);border-radius:7px;background:rgba(24,18,22,.76);color:var(--muted-strong);font-size:10px;cursor:pointer;transition:all .18s ease}.mini:hover{border-color:rgba(255,77,87,.45);color:var(--mint);background:rgba(255,77,87,.07)}.mini.danger:hover{border-color:rgba(255,125,132,.48);color:var(--red);background:rgba(255,125,132,.07)}
.mini[data-a="renew"]{border-color:rgba(255,77,87,.38);color:var(--mint);font-weight:800}
.mini[data-a="renew"]:hover{border-color:rgba(255,77,87,.62);background:rgba(255,77,87,.12);color:var(--mint)}
.mini:disabled{opacity:.55;cursor:default}
.delta{margin-top:6px;font-size:10px;font-weight:750;line-height:1.45;word-break:break-word}
.delta.up{color:var(--amber)}
.delta.reset{color:var(--mint)}
.delta.flat{color:var(--muted)}.actions-cell{min-width:250px;white-space:nowrap}.panel-footer{display:flex;align-items:center;gap:7px;padding:13px 2px 15px;color:var(--muted);font-size:10px}.footer-dot{width:5px;height:5px;border-radius:50%;background:var(--mint);box-shadow:0 0 8px rgba(255,77,87,.65)}.loading{text-align:center!important;padding:52px!important;color:var(--muted);font-size:12px}.loader{display:inline-block;width:13px;height:13px;margin-right:7px;vertical-align:-2px;border:2px solid rgba(255,77,87,.2);border-top-color:var(--mint);border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
.modal{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:38px 18px;background:rgba(8,5,6,.76);backdrop-filter:blur(7px);-webkit-backdrop-filter:blur(7px)}.sheet{width:100%;max-width:570px;padding:27px;border:1px solid var(--line-strong);border-radius:22px;background:linear-gradient(145deg,#1a1418,#0f0b0d);box-shadow:0 30px 90px rgba(0,0,0,.5)}.sheet-heading{display:flex;justify-content:space-between;gap:18px;margin-bottom:23px}.sheet-heading .eyebrow{margin-bottom:9px}.sheet h2{margin:0;font-size:22px;letter-spacing:-.03em}.sheet-help{margin:5px 0 0;color:var(--muted);font-size:12px}.icon-button{display:grid;place-items:center;flex:none;width:31px;height:31px;border:1px solid var(--line);border-radius:9px;background:rgba(10,8,9,.5);color:var(--muted);font-size:22px;line-height:1;cursor:pointer}.icon-button:hover{border-color:var(--line-strong);color:var(--text)}.form-section{padding-top:2px}.form-section+.form-section{margin-top:21px;padding-top:19px;border-top:1px solid var(--line)}.form-section-title{margin:0 0 13px;color:var(--muted-strong);font-size:10px;font-weight:800;letter-spacing:.13em;text-transform:uppercase}label{display:block;margin-bottom:13px;color:var(--muted-strong);font-size:11px;font-weight:700}label input,label textarea{display:block;width:100%;margin-top:6px;padding:10px 11px;border:1px solid var(--line);border-radius:9px;outline:0;background:rgba(10,8,9,.64);color:var(--text);font-size:12px;line-height:1.35;transition:border-color .18s ease,background .18s ease}label input:hover,label textarea:hover{border-color:var(--line-strong)}label input:focus,label textarea:focus{border-color:rgba(255,77,87,.6);background:rgba(10,8,9,.85)}label textarea{resize:vertical;min-height:64px}.field-hint{display:block;margin-top:6px;color:var(--muted);font-size:10px;font-weight:400;line-height:1.5}.req{color:var(--red)}.two{display:grid;grid-template-columns:1fr 1fr;gap:13px}.result{min-height:0;margin:5px 0;color:var(--muted);font-size:11px;line-height:1.6;word-break:break-word}.result.ok{color:var(--mint)}.result.err{color:var(--red)}.macts{display:flex;justify-content:flex-end;gap:9px;margin-top:14px}.pillbtn{display:inline-flex;align-items:center;gap:6px;padding:8px 11px;border:1px solid var(--line);border-radius:999px;background:rgba(18,13,16,.7);color:var(--muted);font-size:10px;font-weight:800;white-space:nowrap;cursor:pointer;transition:all .18s ease}.pillbtn:hover{border-color:var(--line-strong);color:var(--text)}.pillbtn.ok{border-color:rgba(255,77,87,.5);color:var(--mint);background:rgba(255,77,87,.08)}.pillbtn.warn{border-color:rgba(247,201,107,.5);color:var(--amber);background:rgba(247,201,107,.08)}.pillbtn.bad{border-color:rgba(255,125,132,.5);color:var(--red);background:rgba(255,125,132,.08)}.peek{margin-top:7px;color:var(--muted);font-size:10px;line-height:1.55;word-break:break-word}.peek.ok{color:var(--mint)}.peek.err{color:var(--red)}.hrow{display:flex;gap:10px;align-items:flex-start;padding:11px 0;border-bottom:1px solid var(--line);font-size:11px;line-height:1.5}.hrow:last-child{border-bottom:0}.hdot{width:8px;height:8px;flex:none;margin-top:4px;border-radius:50%;background:var(--muted)}.hdot.ok{background:var(--mint);box-shadow:0 0 8px rgba(255,77,87,.7)}.hdot.bad{background:var(--red);box-shadow:0 0 8px rgba(255,125,132,.6)}.hname{min-width:100px;color:var(--muted-strong);font-weight:750}.hdetail{flex:1;color:var(--muted)}.onelink{padding:9px 11px;margin:8px 0;border:1px solid var(--line);border-radius:9px;background:rgba(10,8,9,.62);color:var(--blue);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;word-break:break-all;user-select:all}.msgbox{padding:10px 11px;margin:8px 0;border:1px solid var(--line);border-radius:9px;background:rgba(10,8,9,.62);color:var(--muted-strong);font-size:11px;line-height:1.6;white-space:pre-line;word-break:break-word}.mcpy{display:flex;gap:8px;flex-wrap:wrap}
.toast{position:fixed;right:28px;bottom:27px;z-index:60;max-width:min(380px,calc(100vw - 40px));padding:12px 16px;border:1px solid var(--line-strong);border-radius:11px;background:#1a1418;color:var(--text);box-shadow:0 14px 38px rgba(0,0,0,.4);font-size:12px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media(max-width:1020px){.stats{grid-template-columns:repeat(4,minmax(0,1fr))}.hero{grid-template-columns:1fr;padding-left:34px}.hero-art{right:-80px;opacity:.58}.hero-copy{max-width:560px}.top-actions .live-status{display:none}}
@media(max-width:760px){.pillbtn{font-size:0;padding:9px}.pillbtn:before{content:"●";font-size:10px}.wrap{padding-left:18px;padding-right:18px}.topbar-inner{min-height:68px}.brand{min-width:0}.top-actions{gap:7px}.btn{padding:10px}.btn-secondary .btn-label{display:none}.page-main{padding-top:25px;padding-bottom:55px}.hero{min-height:285px;margin-bottom:18px;padding:27px 23px;align-items:start;border-radius:18px}.hero h2{font-size:32px;max-width:390px}.hero-art{right:-105px;top:73px;opacity:.5;transform:scale(.86);transform-origin:top right}.stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-bottom:18px}.stat{min-height:119px;padding:14px}.stat-value{margin-top:14px;font-size:24px}.customer-panel{padding:21px 14px 0;border-radius:17px}.panel-heading{align-items:flex-start;padding:0 4px 18px}.panel-heading h2{font-size:21px}.panel-subtitle{max-width:230px}.tracked-count{display:none}.toolbar{align-items:stretch;flex-wrap:wrap;padding:8px}.search-field{flex-basis:100%;height:31px}.toolbar-spacer{display:none}.select-wrap{flex:1}.toolbar select{width:100%;min-width:0}.results-meta{width:100%;padding:0 2px;text-align:left}.tablewrap{margin:0 -1px}.sheet{padding:22px 18px}.toast{right:20px;bottom:20px}}
@media(max-width:480px){.brand-copy span{font-size:9px}.top-actions .btn-primary{padding:10px 11px}.hero{min-height:300px}.hero-lede{font-size:13px}.hero-art{right:-141px;top:91px}.two{grid-template-columns:1fr;gap:0}.sheet-heading{margin-bottom:18px}.macts{flex-direction:column-reverse}.macts .btn{width:100%}}
/* --- mobile horizontal-overflow fix: only the table may scroll sideways --- */
html,body{max-width:100%;overflow-x:clip}
@supports not (overflow:clip){html,body{overflow-x:hidden}}
.topbar,.topbar-inner,.page-main,.wrap,.hero,.stats,.customer-panel,.toolbar,.tablewrap{max-width:100%;min-width:0}
.hero{overflow:hidden}
.tablewrap{overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;background:var(--bg-deep)}
.tablewrap table{background:rgba(10,8,9,.48)}
.tablewrap thead th{background:#120d0f}
@media(max-width:760px){
.tablewrap{margin:0;box-shadow:inset -16px 0 16px -16px rgba(0,0,0,.75)}
.tablewrap table{min-width:940px;font-size:11px}
.tablewrap th,.tablewrap td{padding:11px 10px}
.usage-cell{width:150px;min-width:150px}
.lnk{max-width:140px}
.link-cell{min-width:150px}
.customer-cell{min-width:140px}
.hero-art{display:none}
}
@media(max-width:480px){
.tablewrap table{min-width:860px}
.toast{right:12px;left:12px;max-width:none}
}
.panel-heading-side{display:flex;align-items:center;gap:16px;padding-bottom:2px;flex-wrap:wrap}
.shared-users-btn{margin-top:7px}
.shared-sheet{max-width:640px}
.shared-state{padding:26px 12px;text-align:center;color:var(--muted);font-size:12px;line-height:1.65}
.shared-note{margin-top:14px;padding:11px 13px;border:1px solid var(--line);border-radius:10px;background:rgba(10,8,9,.62);color:var(--muted);font-size:11px;line-height:1.6}
.shared-group{border:1px solid var(--line);border-radius:13px;background:rgba(10,8,9,.48);padding:14px 15px;margin-bottom:12px}
.shared-group-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.shared-group-head .account-name{font-size:13px}
.shared-count{font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--mint);background:var(--mint-soft);border-radius:999px;padding:5px 9px;white-space:nowrap}
.shared-members{list-style:none;margin:0;padding:0}
.shared-member{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 4px;border-bottom:1px solid var(--line);font-size:11px;line-height:1.5;flex-wrap:wrap}
.shared-member:last-child{border-bottom:0}
.shared-member.shared-selected{background:rgba(255,77,87,.08);border-radius:9px;padding-left:10px;padding-right:10px;border-bottom-color:transparent;margin-bottom:2px}
.shared-member .who{min-width:130px;font-weight:750;color:var(--text)}
.shared-member .who .sub{font-weight:400;margin-top:2px}
.shared-member .meta{flex:1;color:var(--muted);min-width:160px}
.shared-member .meta b{color:var(--muted-strong);font-weight:700}
.shared-revoked{margin-top:10px;border-top:1px solid var(--line);padding-top:8px}
.shared-revoked summary{cursor:pointer;color:var(--muted);font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;padding:4px 0}
.shared-revoked .shared-member{opacity:.65}
.shared-warning{display:flex;gap:9px;align-items:flex-start;padding:10px 12px;border:1px solid rgba(247,201,107,.35);border-radius:10px;background:rgba(247,201,107,.08);color:#f9d98d;font-size:11px;line-height:1.55;margin-bottom:9px}
.shared-warning .pill{flex:none}
.shared-retry{margin-top:10px}
@media(max-width:760px){.panel-heading-side{gap:10px}.shared-sheet{padding:22px 16px}.shared-member{gap:7px}.shared-member .meta{min-width:100%;flex-basis:100%}}
.lookup-summary{padding:2px 2px 12px;font-size:12px;line-height:1.6;color:var(--muted-strong)}
.lookup-summary b{color:var(--text)}
.lookup-account{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.lookup-caveat{margin-top:12px;color:var(--muted);font-size:10px;line-height:1.6}
[hidden]{display:none!important}
`;

const CLIENT = `
let DATA = [], FILTER = "all", SORT = "expiry", Q = "";
let EDIT_ROW = null, sharedTimer, sharedSequence = 0;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

const ICONS = {
  users: '<svg viewBox="0 0 20 20" fill="none"><path d="M13.5 16.2v-1.1a3 3 0 0 0-3-3H5.8a3 3 0 0 0-3 3v1.1M8.2 9.1a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM13.1 3.3a3 3 0 0 1 0 5.8M14.2 12.2h.8a3 3 0 0 1 3 3v1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
  alert: '<svg viewBox="0 0 20 20" fill="none"><path d="m10 2.5 7.1 13a1.1 1.1 0 0 1-1 1.6H3.9a1.1 1.1 0 0 1-1-1.6l7.1-13Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M10 7v4M10 14.2v.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  calendar: '<svg viewBox="0 0 20 20" fill="none"><rect x="2.8" y="4.4" width="14.4" height="13" rx="2" stroke="currentColor" stroke-width="1.45"/><path d="M6 2.8v3.1M14 2.8v3.1M2.8 8.2h14.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
  warning: '<svg viewBox="0 0 20 20" fill="none"><path d="M10 2.7v8.1M10 14.2v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.45"/></svg>',
  coin: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.3" stroke="currentColor" stroke-width="1.45"/><path d="M12.4 7.3c-.5-.5-1.2-.8-2.1-.8-1.2 0-2 .6-2 1.5 0 2.3 4.1 1 4.1 3.3 0 .9-.8 1.6-2 1.6-.9 0-1.7-.3-2.3-.9M10.3 5.2v9.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>',
  link: '<svg viewBox="0 0 20 20" fill="none"><path d="M7.8 12.2 12.2 7.8M7 8.8l-.9.9a3 3 0 0 0 4.2 4.2l.9-.9M13 11.2l.9-.9a3 3 0 0 0-4.2-4.2l-.9.9" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>',
  shield: '<svg viewBox="0 0 20 20" fill="none"><path d="M10 2.5 16 5v4.2c0 3.3-2.1 6.1-6 7.5-3.9-1.4-6-4.2-6-7.5V5l6-2.5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="m7 9.9 2 2 4-4" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const daysTo = (d) => {
  if (!d) return null;
  const t = Date.parse(String(d).slice(0, 10) + "T00:00:00Z");
  return isNaN(t) ? null : Math.round((t - Date.parse(new Date().toISOString().slice(0,10) + "T00:00:00Z")) / 864e5);
};
const money = (r) => r.price == null ? "" : (r.currency || "") + " " + Number(r.price).toFixed(2);
const oneLinkOf = (r) => location.origin + "/all/" + encodeURIComponent(r.label || "SP VPN") + "?t=" + r.token;
// The ready-to-send message uses the fresh link returned by /admin/mint.
// Backslashes are doubled here because CLIENT itself is an outer template literal.
const readyMessage = (link) =>
  "Here is your official SP Connect link: 🔗\\n\\n" + link +
  "\\n\\nYour data package will be valid for 30 days from the activation date. Your data will be renewed every 30 days once you renew your package.\\n\\n" +
  "I'll send you a reminder 3 days before your renewal date, so you'll have enough time to renew without any interruption.\\n\\n" +
  "Thank you for choosing SP Connect! ❤️";
const prettyDate = (d) => {
  if (!d) return "";
  const p = String(d).slice(0, 10).split("-");
  if (p.length !== 3) return String(d);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]))));
};
// "read 4 min ago" for the renewal cell. A blank date and a stale one used to look
// identical, and they mean opposite things: blank = never successfully checked (a
// failed check writes nothing, on purpose), stale = checked, supplier says this.
// No regex in here on purpose: CLIENT is one outer template literal, so every
// backslash would have to be doubled and that is easy to get wrong by eye.
const readAgo = (iso) => {
  const t = Date.parse(String(iso || ""));
  if (!Number.isFinite(t) || t <= 0) return "";
  let s = Math.round((Date.now() - t) / 1000);
  // V8 reads short junk as a date ("0" parses as 1 Jan 2000), which would render
  // as a real-looking "read 26 years ago". Anything past ~10 years is not a
  // check this book ever made, so show nothing — a blank beats a confident lie.
  if (s > 315576000) return "";
  if (s < 0) s = 0; // clock skew between the function and the browser
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " min ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + (h === 1 ? " hour ago" : " hours ago");
  const d = Math.floor(h / 24);
  if (d < 31) return d + (d === 1 ? " day ago" : " days ago");
  return prettyDate(String(iso)); // older than a month: the date is more useful
};
const initials = (name) => String(name || "SP").trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((x) => x[0]).join("").toUpperCase() || "SP";

function toast(msg, ms) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), ms || 3000);
}

function expPill(r) {
  if (r.revoked) return '<span class="pill gray">revoked</span>';
  const d = daysTo(r.supplier_expires);
  if (d === null) return '<span class="pill gray">unknown</span>';
  if (d < 0) return '<span class="pill red">' + (-d) + 'd overdue</span>';
  if (d === 0) return '<span class="pill red">expires today</span>';
  if (d <= 7) return '<span class="pill red">' + d + 'd left</span>';
  if (d <= 30) return '<span class="pill amber">' + d + 'd left</span>';
  return '<span class="pill green">' + d + 'd left</span>';
}

// Usage movement since the previous successful check. The sentence itself is
// computed server-side (renewal.js) so the dashboard, the API and the tests
// can never drift apart. Empty string on a customer's FIRST successful check —
// there is no previous value, so there is nothing honest to say.
function usageDelta(r) {
  if (!r.usage_message) return "";
  const k = r.usage_change;
  const cls = k === "increase" ? "up" : k === "reset" ? "reset" : "flat";
  return '<div class="delta ' + cls + '">' + esc(r.usage_message) + '</div>';
}

function quotaCell(r) {
  const d = usageDelta(r);
  if (!r.total_gb) return '<span class="dim">No usage data</span>' + d;
  const total = Number(r.total_gb) || 0;
  const used = Math.max(0, Number(r.used_gb) || 0);
  const pct = Math.min(100, total ? (used / total) * 100 : 0);
  const left = Math.max(0, total - used);
  return '<div class="usage-top"><span>' + used.toFixed(1) + ' GB used</span><b>' + pct.toFixed(0) + '%</b></div>' +
    '<div class="bar"><i class="' + (pct > 85 ? "hot" : "") + '" style="width:' + pct.toFixed(1) + '%"></i></div>' +
    '<div class="sub">' + left.toFixed(1) + ' / ' + total + ' GB remaining</div>' + d;
}

function paymentCell(r) {
  const paid = daysTo(r.paid_until);
  return '<span class="pill ' + (paid !== null && paid >= 0 ? 'green">Paid' : 'red">Unpaid') + '</span>' +
    '<div class="sub">' + (r.paid_until ? 'Until ' + esc(r.paid_until) : 'No payment recorded') + '</div>';
}

function accountCell(r) {
  const a = r.supplier_account;
  if (!a) return '<span class="dim">No account recorded</span>';
  return '<div class="account-name">' + esc(a.name) + '</div>' + (a.email && a.email !== a.name ? '<div class="sub">' + esc(a.email) + '</div>' : '') + '<div class="sub">' + esc(a.host) + ' · ' +
    esc(a.id.slice(0, 8)) + '</div><div class="sub">' + a.customers + ' customer' + (a.customers === 1 ? '' : 's') + '</div>';
}

function needsAction(r) {
  const e = daysTo(r.supplier_expires), p = daysTo(r.paid_until);
  return r.revoked || e === null || e <= 30 || (p === null || p < 0) || r.legacy;
}

function isGenerated(r) { return !!(r && !r.customer && (r.system_generated || r.label === "quota-page" || r.label === "seller-tool")); }
function displayName(r) { return r.customer || (isGenerated(r) ? (r.label === "quota-page" ? "Anonymous quota check" : r.label === "seller-tool" ? "Seller-tool generated link" : "System-generated link") : (r.label || "Unnamed customer")); }

function rowsToShow() {
  let rs = DATA.slice();
  if (FILTER === "generated") rs = rs.filter(isGenerated);
  else if (FILTER !== "all-links") rs = rs.filter((r) => !isGenerated(r));
  const q = Q.toLowerCase();
  if (q) rs = rs.filter((r) => [r.customer, r.label, r.plan, r.token, r.notes, r.account_email, r.supplier_account?.name, r.supplier_account?.host, displayName(r)]
    .some((v) => String(v || "").toLowerCase().includes(q)));
  if (FILTER === "action") rs = rs.filter(needsAction);
  if (FILTER === "expiring") rs = rs.filter((r) => { const d = daysTo(r.supplier_expires); return d !== null && d >= 0 && d <= 30; });
  if (FILTER === "overdue") rs = rs.filter((r) => { const d = daysTo(r.supplier_expires); return d !== null && d < 0; });
  if (FILTER === "unpaid") rs = rs.filter((r) => !r.revoked && (daysTo(r.paid_until) === null || daysTo(r.paid_until) < 0));
  if (FILTER === "shared" || FILTER === "individual") rs = rs.filter((r) => r.customer_type === FILTER);
  if (FILTER === "legacy") rs = rs.filter((r) => r.legacy);
  if (FILTER === "revoked") rs = rs.filter((r) => r.revoked);
  const num = (v) => (v == null ? -Infinity : Number(v));
  rs.sort((a, b) => {
    if (SORT === "name") return String(a.customer || a.label || "").localeCompare(String(b.customer || b.label || ""));
    if (SORT === "price") return num(b.price) - num(a.price);
    if (SORT === "created") return String(b.created_at || "").localeCompare(String(a.created_at || ""));
    const da = daysTo(a.supplier_expires), db = daysTo(b.supplier_expires);
    return (da === null ? 1e6 : da) - (db === null ? 1e6 : db);
  });
  return rs;
}

function actionButton(action, token, label, danger) {
  const key = (action === "copy" || action === "qr") ? "data-v" : "data-t";
  return '<button class="mini' + (danger ? ' danger' : '') + '" data-a="' + action + '" ' + key + '="' + esc(token) + '" aria-label="' + label + '">' + label + '</button>';
}

function render() {
  const rs = rowsToShow();
  const customers = DATA.filter((r) => !isGenerated(r));
  const generated = DATA.filter(isGenerated);
  const active = customers.filter((r) => !r.revoked).length;
  $("#activeCount").textContent = active;
  $("#meta").textContent = FILTER === "generated"
    ? rs.length + " of " + generated.length + " generated links"
    : FILTER === "all-links"
      ? rs.length + " of " + DATA.length + " links" + (generated.length ? " · " + generated.length + " generated" : "")
      : rs.length + " of " + customers.length + " customers" + (generated.length ? " · " + generated.length + " hidden generated" : "");
  $("#rows").innerHTML = rs.length ? rs.map((r) => {
    const generatedRow = isGenerated(r);
    const name = displayName(r);
    const one = oneLinkOf(r);
    const paidDays = daysTo(r.paid_until);
    const isPaid = r.paid_until != null && paidDays !== null && paidDays >= 0;
    const paid = paymentCell(r);
    return '<tr class="' + (r.revoked ? "revoked " : "") + (generatedRow ? "generated" : "") + '">' +
      '<td><div class="customer-cell"><span class="avatar">' + esc(initials(name)) + '</span><div><div class="nm">' + esc(name) + '</div>' +
        (generatedRow ? '' : '<div class="customer-type"><span class="pill ' + (r.customer_type === 'shared' ? 'amber">Shared link' : 'gray">Individual') + '</span></div><div class="supplier-account"><span class="sub">Supplier account</span>' + accountCell(r) + '<div class="shared-users-btn">' + actionButton("shared-users", r.token, "Find shared users") + '</div></div>') +
        '<div class="sub">' + esc(String(r.token || "").slice(0, 10)) + '…' + (r.legacy ? ' · legacy' : '') + (generatedRow ? ' · generated' : '') + '</div>' + (r.account_email ? '<div class="sub">✉ ' + esc(r.account_email) + '</div>' : '') + (generatedRow ? '<div class="sub">Not counted as a customer or profit.</div>' : '') + '</div></div></td>' +
      '<td class="plan-cell">' + esc(r.plan || (generatedRow ? "Not a customer record" : "No plan set")) + '<div class="sub">' + (generatedRow ? "Created by quota/tool page" : (esc(money(r)) + (r.billing_cycle ? " · " + esc(r.billing_cycle) : "") + (r.price != null && r.months ? " · ≈ " + (Number(r.price) / r.months).toFixed(2) + "/mo" : r.price != null ? " · <span class=warn>no billing cycle → assumed monthly</span>" : "") + (r.profit != null ? ' · <span style="color:var(--mint)">' + (r.profit > 0 ? "+" : "") + r.profit + ' net</span>' : ""))) + '</div></td>' +
      // The renewal cell shows WHEN it was last read, not just what it says, because
      // a blank here means the row was never checked — a different fact from "checked
      // and the date is old". (A failed check also writes nothing, by design.)
      '<td class="renewal-cell">' + expPill(r) + '<div class="date">' + (esc(prettyDate(r.supplier_expires) || "Not checked") + (r.checked_at ? ' <span class=sub>· read ' + esc(readAgo(r.checked_at)) + '</span>' : '')) + '</div>' + (r.revoked || generatedRow ? "" : actionButton("check", r.token, "Check")) + '</td>' +
      '<td class="usage-cell">' + quotaCell(r) + '</td>' +
      '<td class="paid-cell">' + paid + (r.revoked || generatedRow ? "" : actionButton("pay", r.token, "Pay") + (isPaid ? actionButton("unpaid", r.token, "Mark unpaid") : "")) + '</td>' +
      '<td class="link-cell"><span class="lnk" title="' + esc(one) + '">' + esc(one) + '</span><span class="link-caption"><svg viewBox="0 0 20 20" fill="none"><path d="M7.5 12.5 12.5 7.5M6 14a3 3 0 0 1 0-4.2l1.6-1.6M14 6a3 3 0 0 1 0 4.2l-1.6 1.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg> private link</span></td>' +
      '<td class="actions-cell">' + actionButton("copy", one, "Copy") + actionButton("qr", one, "QR") + actionButton("edit", r.token, generatedRow ? "Convert/Edit" : "Edit") + actionButton("rotate", r.token, "Rotate") + (r.revoked ? "" : actionButton("revoke", r.token, "Revoke", true)) + actionButton("delete", r.token, "Delete", true) + '</td>' +
      '</tr>';
  }).join("") : '<tr><td colspan="7" class="loading">No customers match these filters.</td></tr>';
}

// The revenue card, worded the way the number actually holds up. summarise()
// normalises every price to one month and keeps currencies apart, so:
//   * one currency  -> show the figure and name the currency;
//   * several       -> show the split, never a meaningless cross-currency sum;
//   * rows with no determinable period are NOT guessed, they are counted here.
function revenueCard(s) {
  const rev = s.revenue || { currencies: [], cycleBlind: 0 };
  const list = rev.currencies || [];
  const per = (c) => { const b = (s.byCurrency || {})[c]; return b && b.mrr != null ? Number(b.mrr).toFixed(2) : "0"; };
  if (!list.length) return { value: "0", cls: "", cap: "no prices recorded yet" };
  if (list.length > 1) {
    return { value: list.length + " currencies", cls: "warn",
      cap: list.map((c) => esc(c) + " " + per(c)).join(" · ") + " · not summed" };
  }
  const c0 = list[0];
  const bits = [esc(c0) + " · monthly-normalised, before costs"];
  const risk = (s.byCurrency[c0] || {}).atRisk30;
  if (risk) bits.push("<span class=bad>" + Number(risk).toFixed(2) + " at risk ≤30d</span>");
  if (rev.cycleBlind) bits.push("<span class=warn>" + rev.cycleBlind + " row" + (rev.cycleBlind > 1 ? "s" : "") + " priced without a billing cycle (excluded)</span>");
  return { value: (s.mrr || 0).toFixed(2), cls: rev.assumedMonthly ? "warn" : "", cap: bits.join(" · ") };
}

function renderStats(s) {
  if (!s) return;
  const rev = revenueCard(s);
  const card = (v, l, cls, icon, caption) => '<article class="stat ' + (cls || "") + '"><div class="stat-head"><span class="stat-icon">' + icon + '</span><span class="stat-kicker">' + l + '</span></div><strong class="stat-value">' + v + '</strong><span class="stat-caption">' + caption + '</span></article>';
  $("#stats").innerHTML =
    card(s.active, "Active customers", "good", ICONS.users, "currently connected") +
    card(s.expiring7, "Expiring soon", s.expiring7 ? "bad" : "good", ICONS.alert, "within the next 7 days") +
    card(s.expiring30, "Renewal window", s.expiring30 ? "warn" : "good", ICONS.calendar, "8–30 days from now") +
    card(s.overdue, "Expired / overdue", s.overdue ? "bad" : "good", ICONS.warning, "needs a follow-up") +
    card(s.unpaid, "Unpaid", s.unpaid ? "bad" : "good", ICONS.coin, "not recorded or overdue") +
    card(s.unknownExpiry, "Expiry unknown", s.unknownExpiry ? "warn" : "good", ICONS.calendar, "refresh to check status") +
    card(rev.value, "Revenue / month", rev.cls, ICONS.coin, rev.cap) +
    card(s.profitMonthly == null ? "—" : s.profitMonthly.toFixed(2), "Profit / month", s.profitMonthly == null ? "" : s.profitMonthly > 0 ? "good" : s.profitMonthly < 0 ? "bad" : "", ICONS.coin, "after catalogue cost") +
    card(s.generatedLinks || 0, "Anonymous checks", s.generatedLinks ? "warn" : "good", ICONS.link, "hidden from customer totals") +
    card(s.legacy, "Legacy links", s.legacy ? "warn" : "good", ICONS.shield, s.legacy ? "migrate when convenient" : "all links protected");
}

function setSync(generated) {
  const el = $("#sync");
  if (!generated) { el.textContent = "Ready for your first sync"; return; }
  const stamp = new Date(generated);
  el.textContent = isNaN(stamp.getTime()) ? "Data synced just now" : "Last synced " + stamp.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

async function load() {
  try {
    const r = await fetch("/admin/dashboard.json");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    DATA = j.customers || [];
    renderStats(j.stats); render(); setSync(j.generated);
  } catch (err) {
    $("#rows").innerHTML = '<tr><td colspan="7" class="loading">Could not load customers. <button class="mini" data-a="reload">Try again</button></td></tr>';
    $("#sync").textContent = "Waiting for a connection";
    toast("Could not load dashboard: " + err.message);
  }
}

$("#q").addEventListener("input", (e) => { Q = e.target.value; render(); });
$("#filter").addEventListener("change", (e) => { FILTER = e.target.value; render(); });
$("#sort").addEventListener("change", (e) => { SORT = e.target.value; render(); });

$("#refresh").addEventListener("click", async (e) => {
  const button = e.currentTarget, label = button.querySelector(".btn-label");
  button.disabled = true;
  if (label) label.textContent = "Checking supplier…";
  // Paged on purpose. One request may only spend ~8 s of the platform's 10 s
  // function ceiling, so /admin/refresh does a slice and hands back a cursor;
  // we follow it until the book is done. Before this, a sweep of every customer
  // was ONE request that Netlify killed mid-way, and the only thing the panel
  // could report was "Refresh failed" — indistinguishable from the supplier
  // being down, when in fact the supplier was answering fine.
  let after = 0, checked = 0, updated = 0, failed = 0, total = 0, why = null, pages = 0, cut = false;
  let throttlePages = 0, selfRef = 0, repaired = 0, backedOff = false;
  const hostNotes = [];
  for (;;) {
    if (++pages > 80) { cut = true; break; } // ~13k customers; bail rather than spin
    let j;
    try {
      const r = await fetch("/admin/refresh?after=" + after);
      if (!r.ok) throw new Error("HTTP " + r.status);
      j = await r.json();
    } catch (err) {
      // A dead request is not a supplier verdict. Say how far we got.
      why = (checked ? "stopped after " + checked + " of " + total + " (" + err.message + ") — click again to continue"
                      : err.message);
      cut = true;
      break;
    }
    total = j.total || total;
    checked += j.checked || 0; updated += j.updated || 0; failed += j.failed || 0;
    throttlePages += j.throttled || 0; selfRef += j.self_referential || 0; repaired += j.repaired || 0;
    if (j.backed_off) { backedOff = true; }
    if (j.throttle_hosts) for (const h of j.throttle_hosts) if (hostNotes.indexOf(h) < 0) hostNotes.push(h);
    if (!why) { const bad = (j.results || []).find((x) => x && x.ok === false); if (bad) why = (bad.customer ? bad.customer + ": " : "") + bad.error; }
    if (!j.partial || !j.next) break;
    if (j.next <= after) { cut = true; break; } // no forward progress: never loop
    after = j.next;
    if (label) label.textContent = "Checking " + checked + " of " + total + "…";
  }
  button.disabled = false;
  if (label) label.textContent = "Refresh data";
  const parts = ["Payments unchanged. Updated " + updated + " of " + checked + " checked"];
  if (total > checked) parts.push(backedOff ? "resumed where it stopped next time" : (cut ? "sweep stopped early" : (total - checked) + " not checked"));
  // "failed" means nothing on its own. The sweep now returns the reason class, so
  // the owner is told what to DO: wait, fix a link, or contact the supplier.
  // Two different situations, one number. A sweep that STOPPED because a panel kept
  // challenging us is "wait and resume"; a sweep that carried on past one
  // challenged row is that row's problem, and saying "rate-limiting, resume" would
  // make the owner think the whole book failed.
  if (throttlePages) parts.push((backedOff
    ? "the supplier's panel is rate-limiting us after " + throttlePages + " row(s) — wait a minute, then click again to resume"
    : throttlePages + " row(s) hit the panel's bot check and kept their old values") +
    (hostNotes.length ? " (" + hostNotes.join(", ") + ")" : ""));
  if (repaired) parts.push(repaired + " row(s) had a quota-check link saved by mistake — corrected to the supplier's link");
  if (selfRef) parts.push(selfRef + " row(s) have one of our own links saved as the supplier link — paste the SUPPLIER's link in Edit");
  if (failed) parts.push(failed + " could not be read");
  if (why) parts.push("first one: " + why);
  toast(parts.join(" · "));
  await load();
  // The health pill caches its report for 2 minutes (it fetches the panel, so
  // an open dashboard must not hammer it). We just proved the pipeline works,
  // so force one re-read rather than leave "supplier issue" on screen.
  await loadHealth(true);
});

// ---- auto-detect: paste a supplier link, the form fills itself ------------
let peekTimer = null, peekReq = 0, peekPromise = null;

function peekSay(msg, cls) {
  const p = $("#peek");
  p.textContent = msg || "";
  p.className = "peek" + (cls ? " " + cls : "");
  p.hidden = !msg;
}

async function peek(link) {
  const myReq = ++peekReq;
  peekSay("⏳ Reading the link — fetching quota, expiry & nodes…");
  const pr = (async () => {
    const r = await fetch("/admin/inspect", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ link }).toString(),
    });
    const j = await r.json().catch(() => ({ ok: false, error: "HTTP " + r.status }));
    if (!r.ok || !j.ok) throw new Error(j.error || ("HTTP " + r.status));
    return j;
  })();
  peekPromise = pr;
  try {
    const j = await pr;
    if (myReq !== peekReq) return;
    const f = $("#form");
    f.elements.supplier_expires.value = j.expires || "";
    f.elements.total_gb.value = j.total_gb == null ? "" : String(j.total_gb);
    f.elements.used_gb.value = j.used_gb == null ? "" : String(j.used_gb);
    const bits = [];
    if (j.total_gb != null) bits.push(j.total_gb + " GB total · " + (j.used_gb || 0) + " GB used" + (j.used_pct != null ? " (" + j.used_pct + "%)" : ""));
    if (j.expires) bits.push("expires " + j.expires);
    if (j.pricing) bits.push(j.pricing.price + " " + j.pricing.currency + " / " + j.pricing.billing_cycle + (j.pricing.cost != null ? " (cost " + j.pricing.cost + ", profit " + (j.pricing.price - j.pricing.cost) + ")" : ""));
    if (j.nodes) bits.push(j.nodes + " node" + (j.nodes === 1 ? "" : "s"));
    peekSay(bits.length ? "✓ " + bits.join(" · ") : "✓ link readable, but it carries no quota/expiry info", "ok");
    if (!f.elements.link.disabled) {
      if (j.total_gb > 0 && !f.elements.plan.value) f.elements.plan.value = j.total_gb + "GB";
      if (j.pricing) {
        if (!f.elements.price.value) f.elements.price.value = j.pricing.price;
        if (!f.elements.currency.value) f.elements.currency.value = j.pricing.currency;
        if (!f.elements.billing_cycle.value) f.elements.billing_cycle.value = j.pricing.billing_cycle;
      }
    }
  } catch (err) {
    if (myReq !== peekReq) return;
    const f = $("#form");
    f.elements.supplier_expires.value = ""; f.elements.total_gb.value = ""; f.elements.used_gb.value = "";
    peekSay("✗ " + err.message, "err");
  } finally {
    if (peekPromise === pr) peekPromise = null;
  }
}

function syncCustomerType() {
  const f = $("#form").elements;
  const shared = f.customer_type.value === "shared";
  f.supplier_account.readOnly = shared;
  f.account_email.readOnly = shared;
  f.account_password.readOnly = shared;
  clearTimeout(peekTimer); peekReq++; peekPromise = null;
  if (!EDIT_ROW) {
    for (const key of ["supplier_expires", "total_gb", "used_gb"]) f[key].value = "";
    peekSay("");
    if (shared) { f.account_email.value = ""; f.account_password.value = ""; }
    else if (!f.account_password.value) f.account_password.value = f.account_password.defaultValue;
  }
  $("#link-label").textContent = shared ? "Existing customer's link" : "Original supplier link";
  f.link.placeholder = shared ? "Paste the first customer's SP VPN link (or their registered supplier URL)" : "https://your-supplier/api/v1/client/subscribe?token=…";
  $("#link-help").textContent = EDIT_ROW
    ? "Leave blank to keep the current supplier link, or paste the SUPPLIER's link to replace it (blank on reopen — supplier links are private)."
    : "Paste the link the SUPPLIER gave you — never one of our own customer or quota-check links.";
  $("#account-help").textContent = shared
    ? "The supplier account is inherited automatically. This customer keeps a separate payment record."
    : "Name the supplier account used by this link. Shared customers will inherit it.";
  $("#shared-account").hidden = !shared;
  clearTimeout(sharedTimer); sharedSequence++;
  if (!shared) return;
  if (EDIT_ROW) {
    $("#shared-account").textContent = "Uses supplier account: " + (EDIT_ROW.supplier_account?.name || "Not recorded");
    return;
  }
  f.supplier_account.value = "";
  $("#shared-account").textContent = "Paste the original customer's link to find their supplier account.";
  if (f.link.value.trim()) lookupSharedAccount();
}

async function lookupSharedAccount() {
  const f = $("#form").elements;
  if (EDIT_ROW || f.customer_type.value !== "shared") return;
  const seq = ++sharedSequence;
  f.supplier_account.value = "";
  const box = $("#shared-account");
  if (!f.link.value.trim()) { box.textContent = "Paste the original customer's link to find their supplier account."; return; }
  box.textContent = "Finding supplier account…";
  try {
    const response = await fetch("/admin/shared-link", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ link: f.link.value.trim() }).toString(),
    });
    const j = await response.json();
    if (seq !== sharedSequence) return;
    if (!response.ok) throw new Error(j.error || ("HTTP " + response.status));
    f.supplier_account.value = j.account.name;
    f.account_email.value = j.account.email || "";
    box.textContent = "Supplier account: " + j.account.name + " · " + j.account.host +
      " · currently used by " + j.account.customers + " customer(s). Payment is tracked separately.";
  } catch (err) {
    if (seq === sharedSequence) box.textContent = err.message;
  }
}

$("#customer-type").addEventListener("change", syncCustomerType);
$("#form").elements.link.addEventListener("input", () => {
  clearTimeout(peekTimer); clearTimeout(sharedTimer);
  peekReq++; sharedSequence++; peekPromise = null;
  const f = $("#form").elements;
  for (const key of ["supplier_expires", "total_gb", "used_gb"]) f[key].value = "";
  if (f.customer_type.value === "shared") {
    f.supplier_account.value = ""; f.account_email.value = "";
    $("#shared-account").textContent = "Finding supplier account…";
    sharedTimer = setTimeout(lookupSharedAccount, 300);
    return;
  }
  const v = f.link.value.trim();
  if (!v) { peekSay(""); return; }
  peekTimer = setTimeout(() => peek(v), 700);
});

function closeModal() { $("#modal").hidden = true; clearTimeout(peekTimer); clearTimeout(sharedTimer); peekReq++; sharedSequence++; peekPromise = null; }
function openModal(row) {
  EDIT_ROW = row;
  const f = $("#form"); f.reset(); $("#result").textContent = ""; $("#result").className = "result";
  clearTimeout(peekTimer); peekReq++; peekPromise = null; peekSay("");
  if (row && (row.supplier_expires || row.total_gb || row.used_gb != null)) {
    const bits = [];
    if (row.total_gb) bits.push(row.total_gb + " GB total · " + (row.used_gb || 0) + " GB used");
    if (row.supplier_expires) bits.push("expires " + row.supplier_expires);
    peekSay("On file: " + bits.join(" · ") + " — use ⟳ Refresh quota to update");
  }
  $("#mtitle").textContent = row ? "Edit " + (row.customer || row.label || "customer") : "Add customer";
  $("#mhelp").textContent = row ? "Update the details you use to keep this account on track." : "Create a private link and keep its billing details close by.";
  f.elements.token.value = row ? row.token : "";
  // Supplier URLs are never sent to the browser, so on Edit this field is
  // blank: leave it empty to keep the link, or paste a new SUPPLIER link to
  // repair a row that was saved with one of our own links.
  f.elements.link.disabled = false;
  f.elements.link.required = !row;
  f.elements.link.value = "";
  f.elements.customer_type.value = row?.customer_type || "individual";
  f.elements.supplier_account.value = row?.supplier_account?.name || "";
  $("#save").disabled = false;
  $("#save").textContent = row ? "Save changes" : "Create private link";
  $("#cancel").textContent = "Cancel";
  if (row) {
    for (const k of ["customer", "plan", "price", "currency", "billing_cycle", "notes", "label", "account_email", "account_password", "supplier_expires", "total_gb", "used_gb"])
      if (row[k] != null && f.elements[k]) f.elements[k].value = row[k];
  }
  syncCustomerType();
  $("#modal").hidden = false;
  setTimeout(() => (row ? f.elements.customer : f.elements.link).focus(), 0);
}
$("#add").addEventListener("click", () => openModal(null));
$("#cancel").addEventListener("click", closeModal);
$("#close").addEventListener("click", closeModal);
$("#modal").addEventListener("click", (e) => { if (e.target === $("#modal")) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#modal").hidden) closeModal(); });

function openPay(row) {
  const form = $("#pay-form"), f = form.elements;
  form.reset(); f.token.value = row.token;
  const today = new Date().toISOString().slice(0, 10);
  f.paid_until.min = today;
  // A suggestion only: nothing is saved until Pay is explicitly confirmed.
  f.paid_until.value = [row.paid_until, row.supplier_expires].filter((d) => d && d >= today).sort().pop() || "";
  $("#pay-title").textContent = "Record payment — " + (row.customer || row.label || "customer");
  $("#pay-info").textContent = "Previously paid until: " + (row.paid_until || "not recorded") +
    ". Supplier expiry (last checked): " + (row.supplier_expires || "unknown") + ".";
  $("#pay-result").textContent = "";
  $("#pay-save").disabled = false;
  $("#pay-modal").hidden = false;
  f.paid_until.focus();
}
$("#pay-cancel").addEventListener("click", () => ($("#pay-modal").hidden = true));
$("#pay-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target, f = form.elements, button = $("#pay-save"), result = $("#pay-result");
  if (button.disabled || !form.reportValidity()) return;
  button.disabled = true; $("#pay-cancel").disabled = true; result.textContent = "";
  try {
    const response = await fetch("/admin/link/" + encodeURIComponent(f.token.value) + "?action=pay", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ paid_until: f.paid_until.value }).toString(),
    });
    const j = await response.json();
    if (!response.ok) throw new Error(j.error || ("HTTP " + response.status));
    $("#pay-modal").hidden = true;
    toast("Payment recorded for this customer only, until " + j.paid_until);
    try { await load(); } catch (err) { toast("Payment saved. Reload the dashboard to see it."); }
  } catch (err) {
    result.className = "result err"; result.textContent = err.message;
  } finally { button.disabled = false; $("#pay-cancel").disabled = false; }
});

$("#form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const editing = !!f.elements.token.value;
  const res = $("#result"), save = $("#save");
  if (save.disabled) return;
  save.disabled = true;
  if (!editing && f.elements.customer_type.value === "individual" && peekPromise) {
    res.className = "result"; res.textContent = "Reading the link before saving…";
    try { await peekPromise; } catch (err) {}
    if ($("#modal").hidden) return;
  }
  const d = Object.fromEntries(new FormData(f));
  try {
    const r = await fetch(editing ? "/admin/customer" : "/admin/mint", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(d).toString(),
    });
    const j = await r.json();
    if (!r.ok) { res.className = "result err"; res.textContent = j.error || ("HTTP " + r.status); save.disabled = false; return; }
    res.className = "result ok";
    const link = editing ? oneLinkOf({ label: d.label, token: d.token }) : j.oneLink;
    const msg = editing ? "" : readyMessage(link);
    res.innerHTML = (editing ? "Saved ✓ — the customer's one-link" : "Created ✓ — send this ready message to the customer") +
      ':<div class="onelink">' + esc(link) + '</div>' +
      (msg ? '<div class="msgbox">' + esc(msg) + '</div>' : "") +
      '<div class="mcpy"><button type="button" class="btn btn-primary" data-copy="' + esc(link) + '" data-label="📋 Copy one-link">📋 Copy one-link</button>' +
      (msg ? '<button type="button" class="btn btn-secondary" data-copy="' + esc(msg) + '" data-label="📋 Copy ready message">📋 Copy ready message</button>' : "") + '</div>';
    await load();
    if (!editing) { save.disabled = true; save.textContent = "Created ✓"; }
    $("#cancel").textContent = "Close";
  } catch (err) { res.className = "result err"; res.textContent = err.message; save.disabled = false; }
});

$("#result").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-copy]");
  if (!b) return;
  const label = b.dataset.label || "📋 Copy one-link";
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    toast(label.includes("ready message") ? "Ready message copied" : "One-link copied");
    b.textContent = "✓ Copied";
    setTimeout(() => (b.textContent = label), 1600);
  } catch (err) { toast("Copy blocked — select the text manually, then copy"); }
});

$("#rows").addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const a = b.dataset.a;
  if (a === "reload") { load(); return; }
  if (a === "copy") {
    try { await navigator.clipboard.writeText(b.dataset.v); toast("Private link copied"); }
    catch (err) { toast("Copy failed — select the link manually"); }
    return;
  }
  if (a === "qr") {
    window.open("/qr?text=" + encodeURIComponent(b.dataset.v), "_blank");
    return;
  }
  if (a === "edit") { openModal(DATA.find((r) => r.token === b.dataset.t)); return; }
  if (a === "shared-users") { openShared(b, b.dataset.t); return; }
  if (b.disabled) return;
  if (a === "pay") { openPay(DATA.find((r) => r.token === b.dataset.t)); return; }
  if (a === "check") {
    // You already renewed this customer with the supplier by hand. This only
    // re-reads THAT ONE customer's subscription and reports what it now says.
    // It cannot buy or renew anything.
    const row = DATA.find((r) => r.token === b.dataset.t);
    const name = (row && (row.customer || row.label)) || "this customer";
    b.disabled = true; b.textContent = "Checking…";
    try {
      const response = await fetch("/admin/link/" + b.dataset.t + "?action=check");
      const j = await response.json().catch(() => ({}));
      if (response.ok && j.ok) {
        toast(name + " — " + j.message + (j.usage_message ? " · " + j.usage_message : "") +
          (j.resolved_supplier ? " · Quota-check link replaced with the supplier's link." : "") +
          " · Payment unchanged.", 6000);
        await load();
        // Contradiction check. The pill's report is memoised at the origin for 2
        // minutes, and its supplier probe only ever tries ONE representative row
        // per host — so it can be sitting on "supplier issue" from a momentary
        // blip while this very customer's subscription just answered. A live read
        // beating the pill is evidence; make the pill account for it. (Only on
        // success: forcing a re-read for every FAILURE would hammer the panel with
        // extra fetches during an actual outage.)
        if (HEALTH && (HEALTH.level === "degraded" || HEALTH.level === "down")) await loadHealth(true);
        return;
      }
      // Same three-way split for a single row. j.throttled / j.self_referential
      // come from the API's check result; a bare "HTTP 502" taught the owner
      // nothing about which of the two problems to fix.
      toast((j.throttled ? name + " — the supplier's panel is rate-limiting us (bot check). Nothing changed; try again in a minute."
        : j.self_referential ? name + " — " + (j.error || "the saved supplier link points back at this converter. Edit this row and paste the SUPPLIER's link.")
        : "Could not check " + name + ": " + (j.error || ("HTTP " + response.status))), 6000);
    } catch (err) {
      toast("Could not check " + name + ": " + err.message, 6000);
    }
    b.disabled = false; b.textContent = "Check";
    return;
  }
  if (a === "unpaid") {
    const row = DATA.find((r) => r.token === b.dataset.t);
    const name = (row && (row.customer || row.label)) || "this customer";
    if (a === "unpaid" && !confirm("Mark " + name + " as not paid? This clears their paid-through date.")) return;
    const label = b.textContent;
    b.disabled = true; b.textContent = a === "paid" ? "Saving…" : "Clearing…";
    try {
      const response = await fetch("/admin/link/" + b.dataset.t + "?action=" + a, { method: "POST" });
      const j = await response.json().catch(() => ({}));
      if (response.ok && j.ok) {
        toast(a === "paid"
          ? name + " marked paid through " + prettyDate(j.paid_until)
          : name + " marked unpaid", 5000);
        await load();
        return;
      }
      toast("Could not update " + name + ": " + (j.error || ("HTTP " + response.status)), 6000);
    } catch (err) {
      toast("Could not update " + name + ": " + err.message, 6000);
    }
    b.disabled = false; b.textContent = label;
    return;
  }
  if (a === "revoke") {
    if (!confirm("Revoke this link? The customer's VPN stops immediately.")) return;
    const response = await fetch("/admin/link/" + b.dataset.t + "?action=revoke");
    if (!response.ok) { toast("Could not revoke this link"); return; }
    toast("Link revoked"); await load(); return;
  }
  if (a === "delete") {
    const row = DATA.find((r) => r.token === b.dataset.t);
    const name = (row && (row.customer || row.label)) || "this customer";
    if (!confirm('Delete "' + name + '" permanently?\\n\\nThe customer record and its link are removed for good. If you only want the link dead, use revoke instead.')) return;
    const response = await fetch("/admin/link/" + b.dataset.t + "?action=delete");
    const j = await response.json().catch(() => ({}));
    toast(response.ok ? "Deleted " + name : "Delete failed: " + (j.error || ("HTTP " + response.status)));
    await load(); return;
  }
  if (a === "rotate") {
    if (!confirm("Rotate? The old link dies and you must send the new one.")) return;
    const j = await (await fetch("/admin/link/" + b.dataset.t + "?action=rotate")).json();
    await load();
    try { await navigator.clipboard.writeText(location.origin + "/all/SP%20VPN?t=" + j.newToken); toast("Rotated — new link copied"); }
    catch (err) { toast("Rotated: " + j.newToken); }
  }
});

// ---- Find shared links / Find shared users (read-only discovery) -----------
let sharedSeq = 0, sharedContext = null, sharedOpener = null;

function sharedLoading() {
  $("#shared-body").innerHTML = '<div class="loading"><span class="loader"></span> Scanning saved customer records…</div>';
}

function sharedErrorBox() {
  // Keep sharedContext intact so Retry re-runs the same selected customer.
  $("#shared-body").innerHTML =
    '<div class="shared-state">Could not run the shared-link scan.<br>No customer data was changed.</div>' +
    '<div class="macts"><button type="button" id="shared-retry" class="btn btn-secondary shared-retry">↻ Try again</button></div>';
}

function sharedWarnings(list) {
  if (!list || !list.length) return "";
  return list.map((u) =>
    '<div class="shared-warning"><span class="pill amber">Needs review</span><div>' +
    esc(u.name || "Unnamed customer") + " — " + esc(u.reason_detail || "The saved link could not be resolved.") +
    "</div></div>").join("");
}

function sharedMember(m) {
  const paid = m.paid_state === "paid";
  return '<li class="shared-member' + (m.selected ? " shared-selected" : "") + '">' +
    '<div class="who">' + esc(m.name) + (m.selected ? ' <span class="pill green">Selected</span>' : "") +
    '<div class="sub">' + esc(m.customer_type === "shared" ? "Shared link record" : "Individual record") +
    (m.revoked ? ' · <span class="pill gray">revoked</span>' : "") + "</div></div>" +
    '<div class="meta"><b>' + esc(m.plan || "No plan set") + "</b>" +
    '<div class="sub">Payment: <span class="pill ' + (paid ? 'green">Paid' : 'red">Unpaid') + "</span> " +
    esc(m.paid_until ? "until " + m.paid_until : "no payment recorded") + "</div>" +
    '<div class="sub">Supplier expiry (last checked): ' + esc(m.supplier_expires || "Not checked") + "</div></div></li>";
}

function sharedGroup(g) {
  const head = '<div class="shared-group-head"><div><div class="account-name">' + esc(g.account.name) + "</div>" +
    '<div class="sub">' + esc(g.account.host) + (g.account.email && g.account.email !== g.account.name ? " · " + esc(g.account.email) : "") + "</div></div>" +
    '<span class="shared-count">' + g.active_count + " active · " + g.revoked_count + " revoked</span></div>";
  const members = '<ul class="shared-members">' + g.active.map(sharedMember).join("") + "</ul>";
  const revoked = g.revoked.length
    ? '<details class="shared-revoked"><summary>Revoked / old records (' + g.revoked.length + ") — not counted as active people</summary>" +
      '<ul class="shared-members">' + g.revoked.map(sharedMember).join("") + "</ul></details>"
    : "";
  return '<div class="shared-group">' + head + members + revoked + "</div>";
}

function renderSharedReport(j, token) {
  let html = sharedWarnings(j.unresolved);
  if (token) {
    if (j.selected && j.selected.resolved === false) {
      html += '<div class="shared-warning"><span class="pill amber">Needs review</span><div>' +
        esc(j.selected.name) + " — " + esc(j.selected.reason_detail || "The saved link could not be resolved.") +
        "<br>This record is not claimed to have an independent subscription.</div></div>";
    } else if (j.group) {
      const others = j.other_active_count;
      html += '<div class="shared-state" style="padding:6px 2px 12px;text-align:left">' +
        (others === 0
          ? "<b>No other active customer records found</b> sharing this supplier link."
          : "<b>" + others + " other active customer record" + (others === 1 ? "" : "s") +
            "</b> share this supplier link. A supplier renewal reaches everyone listed here together.") +
        "</div>" + sharedGroup(j.group);
    } else {
      html += '<div class="shared-state">No other active customer records found.</div>';
    }
  } else if (j.groups && j.groups.length) {
    html += '<div class="shared-state" style="padding:4px 2px 12px;text-align:left">' +
      j.groups.length + " supplier subscription" + (j.groups.length === 1 ? "" : "s") +
      " are used by two or more active customer records. Separate private links do not separate the supplier subscription: each group is renewed together.</div>";
    html += j.groups.map(sharedGroup).join("");
  } else {
    html += '<div class="shared-state">No shared supplier subscriptions found. Every active customer record currently resolves to its own supplier subscription.</div>';
  }
  html += '<div class="shared-note">' + esc(j.note || "") + "</div>";
  $("#shared-body").innerHTML = html;
}

async function runSharedScan() {
  const ctx = sharedContext;
  const mySeq = ++sharedSeq;
  sharedLoading();
  try {
    const path = "/admin/shared-users" + (ctx && ctx.token ? "?token=" + encodeURIComponent(ctx.token) : "");
    const r = await fetch(path);
    const j = await r.json().catch(() => ({}));
    if (mySeq !== sharedSeq || $("#shared-modal").hidden) return; // closed or superseded
    if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
    renderSharedReport(j, ctx && ctx.token);
  } catch (err) {
    if (mySeq !== sharedSeq || $("#shared-modal").hidden) return;
    sharedErrorBox();
  }
}

function openShared(button, token) {
  sharedOpener = button;
  sharedContext = token ? { token: token } : { all: true };
  $("#shared-title").textContent = token ? "Find shared users" : "Find shared links";
  $("#shared-help").textContent = token
    ? "Read-only view of the saved customer records backed by the same supplier subscription."
    : "Read-only scan of every saved customer record, ignoring the current search and filters.";
  $("#shared-modal").hidden = false;
  runSharedScan();
}

function closeShared() {
  sharedSeq++; // any reply still in flight is now stale and must not render
  $("#shared-modal").hidden = true;
  if (sharedOpener && typeof sharedOpener.focus === "function") {
    try { sharedOpener.focus(); } catch (e) {}
  }
  sharedOpener = null;
}

$("#find-shared").addEventListener("click", (e) => openShared(e.currentTarget, null));
$("#shared-close").addEventListener("click", closeShared);
$("#shared-done").addEventListener("click", closeShared);
$("#shared-modal").addEventListener("click", (e) => { if (e.target === $("#shared-modal")) closeShared(); });
$("#shared-body").addEventListener("click", (e) => {
  if (e.target.closest("#shared-retry")) runSharedScan();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#shared-modal").hidden) closeShared();
});

// ---- Find by link: paste any link, see which customers it belongs to -------
let lookupSeq = 0, lookupOpener = null;

function lookupKindText(j) {
  if (j.kind === "converted") return j.matched_customer
    ? "This is a converted SP VPN link belonging to <b>" + esc(j.matched_customer) + "</b>."
    : "This is a converted SP VPN link, but no saved customer here matches it.";
  if (j.kind === "quota-check") return j.count
    ? "This is an anonymous quota-check link, not a customer link — the supplier link behind it belongs to:"
    : "This is an anonymous quota-check link, not a customer link.";
  if (j.kind === "seller-tool") return j.count
    ? "This is a seller-tool generated link, not a customer link — the supplier link behind it belongs to:"
    : "This is a seller-tool generated link, not a customer link.";
  if (j.kind === "legacy") return "This is an old-style converted link (the supplier link is encoded in it).";
  if (j.kind === "direct") return "This is a direct node link.";
  if (j.kind === "original") return "This is an original supplier link.";
  return "Link looked up.";
}

function lookupMember(m) {
  const paid = m.paid_state === "paid";
  return '<li class="shared-member' + (m.exact ? " shared-selected" : "") + '">' +
    '<div class="who">' + esc(m.name) +
      (m.exact ? ' <span class="pill green">This exact link</span>' : "") +
      (m.revoked ? ' <span class="pill gray">revoked</span>' : "") +
      '<div class="sub">' + esc(m.customer_type === "shared" ? "Shared link customer" : "Individual customer") + "</div></div>" +
    '<div class="meta"><b>' + esc(m.plan || "No plan set") + "</b>" +
      '<div class="sub">Payment: <span class="pill ' + (paid ? 'green">Paid' : 'red">Unpaid') + "</span> " +
      esc(m.paid_until ? "until " + m.paid_until : "no payment recorded") + "</div>" +
      '<div class="sub">Supplier expiry (last checked): ' + esc(m.supplier_expires || "Not checked") + "</div></div></li>";
}

function renderLookup(j) {
  let html = '<div class="lookup-summary">' + lookupKindText(j) + "</div>";
  if (j.account && j.customers.length) {
    html += '<div class="lookup-account"><div><div class="account-name">' + esc(j.account.name) + "</div>" +
      '<div class="sub">' + esc(j.account.host) + (j.account.email && j.account.email !== j.account.name ? " · " + esc(j.account.email) : "") + "</div></div>" +
      '<span class="shared-count">' + j.active_count + " active" + (j.revoked_count ? " · " + j.revoked_count + " revoked" : "") + "</span></div>";
  }
  if (j.customers.length) {
    html += '<div class="shared-group"><ul class="shared-members">' + j.customers.map(lookupMember).join("") + "</ul></div>";
    if (j.detail) html += '<div class="shared-warning"><span class="pill amber">Needs review</span><div>' + esc(j.detail) + "</div></div>";
  } else {
    html += '<div class="shared-warning"><span class="pill amber">No match</span><div>' + esc(j.detail || "No customer in the book uses this link.") + "</div></div>";
  }
  if (j.note) html += '<p class="lookup-caveat">' + esc(j.note) + "</p>";
  $("#lookup-result").innerHTML = html;
}

async function runLookup() {
  const button = $("#lookup-btn");
  const box = $("#lookup-result");
  const link = $("#lookup-link").value.trim();
  if (!link) {
    box.innerHTML = '<div class="result err">Paste a link first — an original supplier link or a converted SP VPN link.</div>';
    $("#lookup-link").focus();
    return;
  }
  const mySeq = ++lookupSeq;
  const oldLabel = button.textContent;
  button.disabled = true; button.textContent = "Finding…";
  box.innerHTML = '<div class="loading"><span class="loader"></span> Matching against saved customers…</div>';
  try {
    const response = await fetch("/admin/link-lookup", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ link }).toString(),
    });
    const j = await response.json().catch(() => ({}));
    if (mySeq !== lookupSeq || $("#lookup-modal").hidden) return; // closed or superseded
    if (!response.ok) throw new Error(j.error || ("HTTP " + response.status));
    renderLookup(j);
  } catch (err) {
    if (mySeq === lookupSeq && !$("#lookup-modal").hidden) {
      box.innerHTML = '<div class="result err">' + esc(err.message) + "</div>";
    }
  } finally {
    if (mySeq === lookupSeq) { button.disabled = false; button.textContent = oldLabel; }
  }
}

function openLookup(button) {
  lookupOpener = button;
  $("#lookup-result").innerHTML = "";
  $("#lookup-modal").hidden = false;
  $("#lookup-link").focus();
}

function closeLookup() {
  lookupSeq++; // any reply still in flight is now stale and must not render
  $("#lookup-modal").hidden = true;
  if (lookupOpener && typeof lookupOpener.focus === "function") {
    try { lookupOpener.focus(); } catch (e) {}
  }
  lookupOpener = null;
}

$("#find-by-link").addEventListener("click", (e) => openLookup(e.currentTarget));
$("#lookup-btn").addEventListener("click", runLookup);
$("#lookup-close").addEventListener("click", closeLookup);
$("#lookup-cancel").addEventListener("click", closeLookup);
$("#lookup-modal").addEventListener("click", (e) => { if (e.target === $("#lookup-modal")) closeLookup(); });
$("#lookup-link").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runLookup(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#lookup-modal").hidden) closeLookup();
});


// ---- live health: store -> supplier -> converter end-to-end -------------------
let HEALTH = null;

function renderHealth() {
  const b = $("#healthbody");
  if (!HEALTH) { b.innerHTML = '<div class="loading"><span class="loader"></span> Checking…</div>'; return; }
  const row = (ok, name, detail) => '<div class="hrow"><div class="hdot ' + (ok ? "ok" : "bad") + '"></div><div class="hname">' + esc(name) + '</div><div class="hdetail">' + detail + '</div></div>';
  let h = "";
  const st = HEALTH.checks.store;
  if (st) h += row(st.ok, "Token store", st.ok ? esc(st.backend) + " · " + st.customers + " customers (" + st.active + " active) · " + st.ms + " ms" : esc(st.error || "failed"));
  const sup = HEALTH.checks.supplier;
  if (sup) for (const [host, d] of Object.entries(sup.hosts || {}))
    h += row(d.ok, "Supplier", d.ok ? esc(host) + " · " + d.nodes + " nodes · " + (d.quota_parsed ? "quota OK" : "no quota info") + (d.expires ? " · expires " + esc(d.expires) : "") + " · " + d.ms + " ms" : esc(host) + " — " + esc(d.error || "failed"));
  const pf = HEALTH.checks.profile;
  if (pf) h += row(pf.ok !== false, "Deployed build", pf.ok !== false
    ? "profile policy current — " + esc(pf.label || "unknown")
    : "<b>serving an OLD or regressed build</b> (" + esc((pf.problems || []).join(", ") || "unknown") + " — redeploy)");
  const cv = HEALTH.checks.converter;
  if (cv) h += row(cv.ok, "Converter", cv.ok ? (cv.skipped ? esc(cv.skipped) : "one-link served " + cv.nodes + " nodes" + (cv.quota_parsed ? " with quota header" : "") + " · " + cv.ms + " ms") : esc(cv.error || "failed"));
  h += '<div class="dim" style="padding:11px 0 0;line-height:1.55">' + esc(HEALTH.note || "") + "<br>Checked " + esc(HEALTH.generated) + (HEALTH.cached ? " (cached " + Math.round((HEALTH.age_ms || 0) / 1000) + "s ago)" : "") + '</div>';
  b.innerHTML = h;
}

async function loadHealth(force) {
  const pill = $("#healthpill");
  try {
    const r = await fetch("/admin/health" + (force ? "?force=1" : ""));
    if (!r.ok) throw new Error("HTTP " + r.status);
    HEALTH = await r.json();
    const lvl = HEALTH.level || (HEALTH.ok ? "ok" : "down");
    pill.className = "pillbtn " + (lvl === "ok" ? "ok" : lvl === "degraded" ? "warn" : "bad");
    // A stale deploy has its own wording: "degraded" here almost always means the
    // build did not take, not that the supplier is unhappy, and the fix is
    // "redeploy" rather than "wait".
    const stale = ((HEALTH.checks || {}).profile || {}).ok === false;
    // A rate limit and an outage need different sentences, because they have
    // different fixes: wait, versus go shout at the supplier. Collapsing them into
    // "supplier issue" is what this pill was wrong about.
    const sup = (HEALTH.checks || {}).supplier || {};
    const throttled = lvl === "degraded" && sup.throttled === true;
    pill.textContent = stale ? "● old build deployed — redeploy"
      : lvl === "ok" ? "● all systems healthy"
      : lvl === "degraded" ? (throttled ? "● supplier throttling us — retry in a minute" : "● supplier issue — serving cached") : "● system down";
    if (throttled) pill.title = "The supplier's panel answered with a bot check / rate limit, not an error. Data being served is from cache. Checking the whole customer book at once is what triggers it — check one row, or wait a minute.";
    if (stale) pill.title = ((HEALTH.checks.profile.problems || []).join(", ") || "profile guard failed") + " — the code on GitHub is newer than what is serving you";
    renderHealth();
  } catch (err) { pill.className = "pillbtn bad"; pill.textContent = "● health unknown"; }
}

$("#healthpill").addEventListener("click", () => {
  renderHealth(); $("#healthmodal").hidden = false;
  if (!HEALTH || HEALTH.cached) loadHealth(false);
});
$("#healthclose").addEventListener("click", () => ($("#healthmodal").hidden = true));
$("#healthdone").addEventListener("click", () => ($("#healthmodal").hidden = true));
$("#healthre").addEventListener("click", async (e) => {
  e.currentTarget.disabled = true; e.currentTarget.textContent = "↻ Checking…";
  await loadHealth(true);
  e.currentTarget.disabled = false; e.currentTarget.textContent = "↻ Re-check now";
});

loadHealth(false);
setInterval(() => loadHealth(false), 300000);

load();
`;
