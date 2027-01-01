// ============================================================================
// SHARED-USERS — read-only discovery of customers backed by the same supplier
// subscription.
//
// This module is PURE: it receives the stored rows and returns plain report
// objects. It performs no fetch, no storage access and no writes, so a scan can
// never renew, revoke, rotate, delete or infer a payment. The worker is the
// only caller that touches the database.
//
// Matching rule: the COMPLETE underlying supplier subscription URL (normalized
// via supplierKey, which keeps account-identifying query parameters and drops
// fragments). Never the hostname, email, label, plan, dates, customer-type
// flag or the customer's outward-facing opaque link.
//
// Older records may store another customer's Hub link in `supplier_url`. Those
// references are followed in memory (with cycle/depth guards) until the
// original supplier source is found. Nothing in the stored rows is rewritten.
// ============================================================================

import { supplierKey, supplierHost } from "./customer-accounts.js";
import { isOpaque } from "./token-store.js";

// A copied chain longer than this is almost certainly a data problem. Bounded
// so a malformed chain can never hang a scan.
export const MAX_HOPS = 8;

// Subscription clients sometimes append a format suffix to /sub/<token>.
const FORMAT_SUFFIX = /\.(?:ya?ml|txt|conf|json)$/i;
const TOKEN_PATH = /^\/(?:q|sub|share)\/([^/]+)$/;
const ONE_LINK_PATH = /^\/(?:all|sr)\/[^/]+$/;
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

// The dashboard renders this verbatim so the UI and API never drift apart.
export const SHARED_USERS_NOTE =
  "This finds registered customer records, not live devices. Someone who received a copied link but was never added to this dashboard cannot be identified here.";

export const UNRESOLVED_REASONS = {
  "missing-record": "Points to a Hub link whose original customer record no longer exists.",
  cycle: "The saved link chain loops back to a record it already visited.",
  "too-deep": `The saved link chain is nested deeper than the supported limit of ${MAX_HOPS} hops.`,
  "invalid-link": "The saved supplier link is empty or malformed.",
};

// Anonymous quota-page and seller-tool rows are operational scratch records,
// never customers: they are excluded from member lists, groups and totals.
const isGeneratedRow = (r) => !r.customer && ["quota-page", "seller-tool"].includes(r.label);

// Legacy tokens were base64url(supplier URL). Kept byte-compatible with
// token-store's legacyResolve, but local so this module stays self-contained.
function decodeLegacyToken(token) {
  try {
    const s = String(token).replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (String(token).length % 4)) % 4);
    const decoded = decodeURIComponent(escape(atob(s)));
    if (decoded && SCHEME_URL.test(decoded)) {
      new URL(decoded); // throws on garbage; a decoded non-URL is not a legacy link
      return decoded;
    }
  } catch (e) {}
  return null;
}

/**
 * Decide whether `rawUrl` is a reference to one of THIS service's Hub links.
 * Returns:
 *   { kind: "ref", token }      – a stored customer/link row to follow
 *   { kind: "legacy", url }     – a same-host legacy base64 Hub link
 *   { kind: "missing" }         – a same-host Hub link with no stored record
 *   { kind: "invalid" }         – a same-host Hub link that is malformed
 *   null                        – an ordinary external supplier URL (terminal)
 */
function recognizeHubRef(rawUrl, serviceHost, byToken) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch (e) { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  let sameHost = false;
  try { sameHost = parsed.host === new URL(serviceHost).host; } catch (e) { sameHost = false; }

  let token = null;
  if (ONE_LINK_PATH.test(parsed.pathname)) {
    token = parsed.searchParams.get("t");
    if (!token) return sameHost ? { kind: "invalid" } : null;
  } else {
    const m = parsed.pathname.match(TOKEN_PATH);
    if (!m) return null; // genuine external supplier URL, e.g. supplier.example/sub/<id>
    token = m[1].replace(FORMAT_SUFFIX, "");
    if (!token) return sameHost ? { kind: "invalid" } : null;
  }

  if (byToken.has(token)) return { kind: "ref", token };
  if (!sameHost) return null; // external /sub/<id> must never be treated as ours

  // A link on this service's own host with no matching stored row.
  if (isOpaque(token)) return { kind: "missing" };
  const legacy = decodeLegacyToken(token);
  if (legacy) return { kind: "legacy", url: legacy };
  return { kind: "missing" };
}

/**
 * Follow a single customer's saved link chain in memory until the original
 * supplier subscription URL is reached. Never throws: every failure mode
 * resolves to a safe "needs review" reason instead of hanging or inventing an
 * independent subscription.
 */
function resolveRow(row, byToken, serviceHost) {
  const initial = typeof row.supplier_url === "string" ? row.supplier_url.trim() : "";
  if (!initial) return { ok: false, reason: "invalid-link" };

  let current = initial;
  const visited = new Set();

  for (let hops = 0; hops <= MAX_HOPS; hops++) {
    let parsed = null;
    try { parsed = new URL(current); } catch (e) {
      // Unparseable saved value: a "direct:" node list is a legitimate terminal
      // source (supplierKey keeps it as-is); anything else is malformed.
      if (/^direct:/i.test(current)) return { ok: true, key: supplierKey(current), host: supplierHost(current) };
      return { ok: false, reason: "invalid-link" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: true, key: supplierKey(current), host: supplierHost(current) };
    }

    const ref = recognizeHubRef(current, serviceHost, byToken);
    if (ref === null) {
      return { ok: true, key: supplierKey(current), host: supplierHost(current) };
    }
    if (ref.kind === "legacy") {
      try {
        const u = new URL(ref.url);
        return { ok: true, key: supplierKey(ref.url), host: u.host || "direct-node-list" };
      } catch (e) {
        return { ok: false, reason: "invalid-link" };
      }
    }
    if (ref.kind === "missing") return { ok: false, reason: "missing-record" };
    if (ref.kind === "invalid") return { ok: false, reason: "invalid-link" };

    if (visited.has(ref.token)) return { ok: false, reason: "cycle" };
    visited.add(ref.token);
    const target = byToken.get(ref.token);
    if (!target) return { ok: false, reason: "missing-record" };
    const next = typeof target.supplier_url === "string" ? target.supplier_url.trim() : "";
    if (!next) return { ok: false, reason: "invalid-link" };
    current = next;
  }
  return { ok: false, reason: "too-deep" };
}

const dayKey = (d) => {
  const t = Date.parse(String(d || "").slice(0, 10) + "T00:00:00Z");
  return Number.isNaN(t) ? null : t;
};

function paymentState(paidUntil, nowMs) {
  const t = dayKey(paidUntil);
  if (t === null) return "unpaid";
  const today = Date.parse(new Date(nowMs).toISOString().slice(0, 10) + "T00:00:00Z");
  return t >= today ? "paid" : "unpaid";
}

const displayName = (r) => r.customer || r.label || "Unnamed customer";

// Safe member projection. Deliberately omits supplier_url, account_password,
// raw matching keys and every encoded form of them.
function memberOf(row, nowMs, selectedToken) {
  return {
    token: row.token,
    name: displayName(row),
    plan: row.plan || null,
    customer_type: row.customer_type === "shared" ? "shared" : "individual",
    paid_state: paymentState(row.paid_until, nowMs),
    paid_until: row.paid_until || null,
    supplier_expires: row.supplier_expires || null,
    revoked: !!row.revoked,
    selected: row.token === selectedToken || false,
  };
}

// Safe account description for a resolved group, mirroring the ownership
// preference used elsewhere (earliest individual record, then earliest row).
function accountOf(members, host) {
  const ordered = members.slice().sort((a, b) =>
    String(a.row.created_at || "").localeCompare(String(b.row.created_at || "")) ||
    String(a.row.token || "").localeCompare(String(b.row.token || "")));
  const owner = ordered.find((m) => m.row.customer_type !== "shared")?.row || ordered[0].row;
  const named = ordered.map((m) => m.row).find((r) => r.supplier_account || r.account_email) || owner;
  const name = owner.supplier_account ||
    (!["seller-tool", "quota-page", "legacy"].includes(owner.label) && owner.label) ||
    named.supplier_account || named.account_email ||
    ("Account " + String(owner.token || "").slice(0, 8));
  return {
    id: owner.token,
    name: name || "Account " + String(owner.token || "").slice(0, 8),
    email: owner.account_email || named.account_email || null,
    host: host || "direct-node-list",
  };
}

function buildGroups(rows, serviceHost, nowMs, selectedToken = null) {
  const byToken = new Map(rows.map((r) => [r.token, r]));
  const customers = rows.filter((r) => !isGeneratedRow(r));
  const groups = new Map(); // internal matching key -> bucket (key is never emitted)
  const unresolved = [];

  for (const row of customers) {
    const result = resolveRow(row, byToken, serviceHost);
    if (!result.ok) {
      unresolved.push({
        token: row.token,
        name: displayName(row),
        revoked: !!row.revoked,
        reason: result.reason,
        reason_detail: UNRESOLVED_REASONS[result.reason] || UNRESOLVED_REASONS["invalid-link"],
        selected: row.token === selectedToken,
      });
      continue;
    }
    if (!groups.has(result.key)) groups.set(result.key, { host: result.host, active: [], revoked: [] });
    const bucket = groups.get(result.key);
    if (row.revoked) bucket.revoked.push({ row });
    else bucket.active.push({ row });
  }

  const reports = [...groups.values()].map((bucket) => {
    const all = [...bucket.active, ...bucket.revoked];
    const account = accountOf(all, bucket.host);
    const sortMembers = (list) => list.slice().sort((a, b) =>
      String(a.row.created_at || "").localeCompare(String(b.row.created_at || "")) ||
      String(a.row.token || "").localeCompare(String(b.row.token || "")));
    const active = sortMembers(bucket.active).map((m) => memberOf(m.row, nowMs, selectedToken));
    const revoked = sortMembers(bucket.revoked).map((m) => memberOf(m.row, nowMs, selectedToken));
    return {
      group_id: account.id,
      account,
      active_count: active.length,
      revoked_count: revoked.length,
      member_count: active.length + revoked.length,
      active,
      revoked,
    };
  });

  // groupsByKey stays internal: its keys ARE normalized supplier URLs, which
  // must never be serialized. Callers above pick only reports/unresolved;
  // lookupCustomersByLink below uses the map in-process and emits projections.
  return { reports, unresolved, customers, groupsByKey: groups };
}

const warningsOf = (unresolved) => unresolved.map((u) =>
  `Needs review — ${u.name}: ${u.reason_detail}`);

/** Global scan: only groups backed by two or more ACTIVE customer records. */
export function sharedUsersReport(rows, serviceHost, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const { reports, unresolved } = buildGroups(rows, serviceHost, nowMs);
  const groups = reports
    .filter((g) => g.active_count >= 2)
    .sort((a, b) => (b.active_count - a.active_count) || a.account.name.localeCompare(b.account.name));
  return {
    scope: "all",
    generated: new Date(nowMs).toISOString(),
    groups,
    group_count: groups.length,
    shared_customer_count: groups.reduce((n, g) => n + g.active_count, 0),
    unresolved_count: unresolved.length,
    unresolved,
    warnings: warningsOf(unresolved),
    note: SHARED_USERS_NOTE,
  };
}

/**
 * Inspect one customer's group. Returns null when the token is unknown or
 * belongs to a non-customer (system-generated) record, so the worker can answer
 * 404. Unique, revoked and unresolved customers still get a full 200 report.
 */
export function sharedUsersForToken(rows, serviceHost, token, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const byToken = new Map(rows.map((r) => [r.token, r]));
  const selected = byToken.get(String(token || ""));
  if (!selected || isGeneratedRow(selected)) return null;

  const { reports, unresolved } = buildGroups(rows, serviceHost, nowMs, String(token));
  const selectedUnresolved = unresolved.find((u) => u.token === selected.token) || null;
  const group = reports.find((g) =>
    g.active.some((m) => m.token === selected.token) || g.revoked.some((m) => m.token === selected.token)) || null;
  const otherActiveCount = group
    ? group.active.filter((m) => m.token !== selected.token).length
    : 0;

  return {
    scope: "customer",
    generated: new Date(nowMs).toISOString(),
    selected: {
      token: selected.token,
      name: displayName(selected),
      revoked: !!selected.revoked,
      resolved: !selectedUnresolved,
      reason: selectedUnresolved ? selectedUnresolved.reason : null,
      reason_detail: selectedUnresolved ? selectedUnresolved.reason_detail : null,
    },
    group,
    other_active_count: otherActiveCount,
    unresolved: selectedUnresolved ? [selectedUnresolved] : [],
    warnings: selectedUnresolved ? warningsOf([selectedUnresolved]) : [],
    note: SHARED_USERS_NOTE,
  };
}

// ---------------------------------------------------------------------------
// LINK LOOKUP — "I have a link; whose is it?"
//
// Paste-any-link discovery for the dashboard's Find-by-link tool. Accepts the
// supplier's ORIGINAL subscription URL, any of our CONVERTED links
// (/all/…?t=, /sr/…?t=, /q/<t>, /sub/<t>, /share/<t>, legacy base64 tokens,
// on any of our domains — the token is the proof), a bare converted-link
// token, or a direct node link. Returns every saved customer record backed
// by the same underlying supplier subscription, with the row the pasted
// converted link points at marked `exact`.
//
// Pure and read-only like the scans above: no fetch, no writes. The pasted
// link and the resolved supplier URL are NEVER echoed in the result — the
// response carries only the safe member/account projections used elsewhere.
// ---------------------------------------------------------------------------

export const LINK_LOOKUP_NOTE =
  "This only searches links already saved in the dashboard book. Someone who was sent a copied link but never added here cannot be identified.";

const linkLookupError = (message, status = 400) =>
  Object.assign(new Error(message), { status });

// Query-parameter order carries no meaning in a subscription URL, so a pasted
// original link still matches when the panel hands it back reordered. Buckets
// are keyed by supplierKey (order-sensitive), hence this canonical form.
function canonicalLinkKey(key) {
  try {
    const u = new URL(key);
    if (u.protocol !== "http:" && u.protocol !== "https:") return key;
    u.hash = "";
    const params = [...u.searchParams.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = new URLSearchParams(params).toString();
    return u.href;
  } catch (e) { return key; }
}

/**
 * Resolve a pasted link (original or converted) to the customer records it
 * belongs to. Throws a status-400 Error for empty/malformed input; an
 * unrecognized-but-valid link is a successful lookup with zero customers.
 */
export function lookupCustomersByLink(rows, serviceHost, input, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const allRows = Array.isArray(rows) ? rows : [];
  const byToken = new Map(allRows.map((r) => [r.token, r]));

  // A pasted message may carry surrounding text/lines; a subscription URL
  // never contains whitespace, so the first token is the link itself.
  const raw = String(input || "").trim().split(/\s+/).filter(Boolean)[0] || "";
  if (!raw) {
    throw linkLookupError("Paste a link to look up — an original supplier link or one of our converted links.");
  }

  let kind = null;
  let matchedToken = null;
  let exactRow = null;
  let targetKeys = [];
  let targetHost = null;
  let unknownToken = false;
  let hubToken = isOpaque(raw) ? raw : null;

  if (!hubToken) {
    let parsed = null;
    try { parsed = new URL(raw); } catch (e) { parsed = null; }
    if (!parsed) {
      throw linkLookupError("That does not look like a link. Paste the supplier's original link or one of our converted SP VPN links.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      // A direct node link (vless://…, ss://…) or its stored "direct:…" form.
      kind = "direct";
      targetKeys = [raw, "direct:" + raw];
      targetHost = "direct-node-list";
    } else {
      const ref = recognizeHubRef(raw, serviceHost, byToken);
      if (ref && ref.kind === "ref") {
        hubToken = ref.token;
      } else if (ref && ref.kind === "legacy") {
        kind = "legacy";
        targetKeys = [ref.url];
        try { targetHost = new URL(ref.url).host || null; } catch (e) { targetHost = null; }
      } else if (ref && ref.kind === "missing") {
        kind = "converted";
        unknownToken = true;
      } else if (ref && ref.kind === "invalid") {
        throw linkLookupError("That converted link is missing its customer token (the ?t=… part). Paste the full link you were sent.");
      } else {
        kind = "original";
        targetKeys = [raw];
        targetHost = parsed.host || null;
      }
    }
  }

  // A converted link (or bare token) names one stored row. Follow that row to
  // its underlying supplier subscription — an anonymous quota-check/seller-tool
  // row's "supplier_url" IS the original link somebody pasted, so its customers
  // are whoever shares that subscription.
  let exactUnresolved = null;
  if (hubToken) {
    exactRow = byToken.get(hubToken) || null;
    if (!exactRow) {
      kind = "converted";
    } else {
      matchedToken = hubToken;
      kind = isGeneratedRow(exactRow)
        ? (exactRow.label === "seller-tool" ? "seller-tool" : "quota-check")
        : "converted";
      const resolved = resolveRow(exactRow, byToken, serviceHost);
      if (resolved.ok) {
        targetKeys = [resolved.key];
        targetHost = resolved.host || targetHost;
      } else {
        exactUnresolved = {
          token: exactRow.token,
          name: displayName(exactRow),
          revoked: !!exactRow.revoked,
          reason: resolved.reason,
          reason_detail: UNRESOLVED_REASONS[resolved.reason] || UNRESOLVED_REASONS["invalid-link"],
        };
      }
    }
  }

  const { unresolved, groupsByKey } = buildGroups(allRows, serviceHost, nowMs, matchedToken);
  const wanted = new Set(targetKeys.map(canonicalLinkKey));
  const memberRows = [];
  let bucketHost = null;
  for (const [key, bucket] of groupsByKey) {
    if (!wanted.has(canonicalLinkKey(key))) continue;
    bucketHost = bucket.host || bucketHost;
    for (const m of bucket.active) memberRows.push(m.row);
    for (const m of bucket.revoked) memberRows.push(m.row);
  }

  // The exact row's own subscription may be unresolvable (e.g. it still points
  // at an empty quota-check record). The pasted link still belongs to that
  // customer, so show them — flagged, never silently dropped.
  if (!memberRows.length && exactRow && !isGeneratedRow(exactRow)) {
    memberRows.push(exactRow);
    exactUnresolved = exactUnresolved ||
      unresolved.find((u) => u.token === exactRow.token) || null;
  }

  const customers = memberRows
    .map((row) => ({ ...memberOf(row, nowMs, matchedToken), exact: row.token === matchedToken }))
    .sort((a, b) =>
      (b.exact - a.exact) ||
      (a.revoked - b.revoked) ||
      a.name.localeCompare(b.name));
  const activeCount = customers.filter((c) => !c.revoked).length;

  let unmatchedReason = null;
  let detail = null;
  if (!customers.length) {
    if (kind === "converted" && (hubToken || unknownToken) && !exactRow) {
      unmatchedReason = "unknown-token";
      detail = "No customer link with that token is registered here — it may have been rotated or deleted, or minted by a different deployment.";
    } else if (exactRow && isGeneratedRow(exactRow)) {
      unmatchedReason = "unresolvable";
      detail = "This anonymous generated link has no supplier link behind it in the book, so there is no customer to match. Paste the supplier's original link instead.";
    } else {
      unmatchedReason = "no-match";
      detail = "No customer in the book uses this link. If it is a new supplier link, add the customer first and it will show up here.";
    }
  } else if (exactUnresolved) {
    detail = displayName(exactRow) + "'s saved supplier link could not be resolved: " +
      exactUnresolved.reason_detail + " Edit that row to paste the SUPPLIER's link.";
  }

  return {
    ok: true,
    kind,
    matched_token: matchedToken,
    matched_customer: exactRow && !isGeneratedRow(exactRow) ? displayName(exactRow) : null,
    generated: !!(exactRow && isGeneratedRow(exactRow)),
    account: customers.length
      ? accountOf(memberRows.map((row) => ({ row })), targetHost || bucketHost)
      : null,
    customers,
    active_count: activeCount,
    revoked_count: customers.length - activeCount,
    count: customers.length,
    unresolved: exactUnresolved ? [exactUnresolved] : [],
    unmatched_reason: unmatchedReason,
    detail,
    note: LINK_LOOKUP_NOTE,
  };
}
