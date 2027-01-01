// "I have a link — whose is it?" Paste-any-link lookup: original supplier
// links, every converted-link shape, quota-page chains, legacy tokens and
// the privacy guarantees (the pasted/resolved supplier URL is never echoed).
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../sp-vpn-worker.js";
import * as store from "../token-store.js";
import { lookupCustomersByLink } from "../shared-users.js";

const HOST = "https://sp.example.com";
const SUP = "https://panel.example/sub/account-one?token=PRIVATE-SUPPLIER-SECRET";
const SUP2 = "https://panel.example/sub/account-two?token=OTHER-SUPPLIER-SECRET";
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

const post = (path, data) => worker.fetch(new Request(HOST + path, {
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(data).toString(),
}), {}, {});
const get = (path) => worker.fetch(new Request(HOST + path), {}, {});
async function jsonOK(response) {
  const r = await response;
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  return body;
}
const mint = (data) => jsonOK(post("/admin/mint", data));
async function lookup(link) {
  const r = await post("/admin/link-lookup", { link });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
}
async function reset() {
  store.setBackend(new store.MemoryBackend());
  store.clearCache();
  await store.ensureInit();
}

// Aisha (original) + Bella (shared) on SUP; Dave revoked on SUP; Chloe on
// SUP2; Bhuvaneswari saved with a quota-page personal link over SUP (the
// previous fix's case — lookup must still find her through the chain).
async function seed() {
  await reset();
  const aisha = await mint({ link: SUP, customer: "Aisha", supplier_account: "Account 01", plan: "512GB" });
  const bella = await mint({ link: aisha.oneLink, customer: "Bella", customer_type: "shared", plan: "512GB" });
  const chloe = await mint({ link: SUP2, customer: "Chloe", supplier_account: "Account 02" });
  const dave = await mint({ link: SUP, customer: "Dave", customer_type: "shared" });
  await store.updateRow(aisha.token, { paid_until: day(20), supplier_expires: day(40) });
  await store.updateRow(dave.token, { revoked: true });
  const multi = await mint({
    link: "https://panel.example/sub/account-three?b=2&token=MULTI-SECRET&a=1",
    customer: "Erin", supplier_account: "Account 03",
  });
  const qtok = await store.mint(SUP, "quota-page");
  const bhuv = await store.mint(HOST + "/all/SP%20VPN?t=" + qtok, "Bhuvaneswari", { customer: "Bhuvaneswari" });
  const emptyQ = await store.mint("", "quota-page");
  return { aisha, bella, chloe, dave, multi, qtok, bhuv, emptyQ };
}
const names = (body) => body.customers.map((c) => c.name).sort();
const exactOf = (body) => body.customers.find((c) => c.exact) || null;

test("original supplier link finds everyone on that subscription — and only them", async () => {
  const s = await seed();
  const { status, text, body } = await lookup(SUP);
  assert.equal(status, 200);
  assert.equal(body.kind, "original");
  assert.equal(body.matched_token, null);
  assert.deepEqual(names(body), ["Aisha", "Bella", "Bhuvaneswari", "Dave"]);
  assert.equal(body.active_count, 3);
  assert.equal(body.revoked_count, 1);
  assert.equal(body.customers.find((c) => c.name === "Dave").revoked, true);
  assert.equal(body.account.name, "Account 01");
  assert.equal(body.account.host, "panel.example");
  assert.ok(!names(body).includes("Chloe"), "a different subscription on the same panel host must not match");
  // The pasted secret and the resolved supplier URL never come back out.
  assert.ok(!text.includes("PRIVATE-SUPPLIER-SECRET"), "supplier secret leaked");
  assert.ok(!text.includes(SUP), "supplier URL echoed");
  assert.ok(!text.includes("supplier_url"), "raw supplier_url key leaked");
  assert.ok(!text.includes("panel.example/sub/account-one"), "supplier path leaked");
  assert.equal(body.customers.find((c) => c.name === "Aisha").paid_state, "paid");
  assert.equal(body.customers.find((c) => c.name === "Bella").paid_state, "unpaid", "payments stay per-customer");

  // Same subscription with its query parameters in a different order: still
  // Erin's multi-parameter link, not a new unknown subscription.
  const reordered = await lookup("https://panel.example/sub/account-three?a=1&token=MULTI-SECRET&b=2");
  assert.equal(reordered.body.kind, "original");
  assert.deepEqual(names(reordered.body), ["Erin"]);
  assert.ok(!reordered.text.includes("MULTI-SECRET"), "multi-param supplier secret leaked");
  void s;
});

test("every converted-link shape finds its exact owner plus the shared group", async () => {
  const s = await seed();
  const variants = [
    [s.aisha.oneLink, s.aisha.token, "Aisha"],
    [`${HOST}/sub/${s.bella.token}`, s.bella.token, "Bella"],
    [`${HOST}/share/${s.bella.token}`, s.bella.token, "Bella"],
    [`${HOST}/q/${s.bella.token}`, s.bella.token, "Bella"],
    [`${HOST}/sr/SP%20VPN?t=${s.bella.token}`, s.bella.token, "Bella"],
    [`${HOST}/all/SP%20VPN?t=${s.bella.token}&fmt=yaml`, s.bella.token, "Bella"],
    [`${HOST}/sub/${s.bella.token}.yaml`, s.bella.token, "Bella"],
    // Converted links minted on our other domains: the token is the proof.
    [`https://sp-connect.netlify.app/all/SP%20VPN?t=${s.bella.token}`, s.bella.token, "Bella"],
    // A bare token is accepted too.
    [s.bella.token, s.bella.token, "Bella"],
  ];
  for (const [link, token, who] of variants) {
    const { status, body } = await lookup(link);
    assert.equal(status, 200, link);
    assert.equal(body.kind, "converted", link);
    assert.equal(body.matched_token, token, link);
    assert.equal(body.matched_customer, who, link);
    assert.equal(exactOf(body)?.name, who, link + " — exact owner marked");
    assert.deepEqual(names(body), ["Aisha", "Bella", "Bhuvaneswari", "Dave"], link);
    assert.equal(body.customers.filter((c) => c.exact).length, 1, link);
  }
  // Chloe's converted link belongs to Chloe alone — separate subscription.
  const chloe = await lookup(s.chloe.oneLink);
  assert.deepEqual(names(chloe.body), ["Chloe"]);
  assert.equal(chloe.body.matched_customer, "Chloe");
});

test("a quota-page personal link resolves to the customers behind its supplier link", async () => {
  const s = await seed();
  const { status, body } = await lookup(`${HOST}/all/SP%20VPN?t=${s.qtok}`);
  assert.equal(status, 200);
  assert.equal(body.kind, "quota-check");
  assert.equal(body.generated, true);
  assert.equal(body.matched_customer, null, "quota-page is not a customer");
  assert.equal(body.matched_token, s.qtok);
  assert.deepEqual(names(body), ["Aisha", "Bella", "Bhuvaneswari", "Dave"]);
  assert.equal(exactOf(body), null, "no single customer owns an anonymous quota-check link");

  // The empty quota-check record (nothing upstream) matches nobody, honestly.
  const empty = await lookup(`${HOST}/all/SP%20VPN?t=${s.emptyQ}`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.kind, "quota-check");
  assert.equal(empty.body.count, 0);
  assert.equal(empty.body.unmatched_reason, "unresolvable");
  assert.match(empty.body.detail, /no supplier link behind it/i);
});

test("legacy base64 converted links decode to their supplier's customers", async () => {
  const s = await seed();
  const legacyToken = Buffer.from(SUP, "utf8").toString("base64url");
  const { status, body } = await lookup(`${HOST}/all/SP%20VPN?t=${legacyToken}`);
  assert.equal(status, 200);
  assert.equal(body.kind, "legacy");
  assert.deepEqual(names(body), ["Aisha", "Bella", "Bhuvaneswari", "Dave"]);
  void s;
});

test("unknown links answer empty with a reason — and never echo the secret back", async () => {
  await seed();
  const unknownOriginal = "https://panel.example/sub/account-nine?token=UNKNOWN-SECRET-99";
  const r1 = await lookup(unknownOriginal);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.kind, "original");
  assert.equal(r1.body.count, 0);
  assert.equal(r1.body.account, null);
  assert.equal(r1.body.unmatched_reason, "no-match");
  assert.ok(!r1.text.includes("UNKNOWN-SECRET-99"), "unknown supplier secret echoed");

  const r2 = await lookup(`${HOST}/all/SP%20VPN?t=${"0".repeat(48)}`);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.kind, "converted");
  assert.equal(r2.body.matched_token, null);
  assert.equal(r2.body.unmatched_reason, "unknown-token");
  assert.match(r2.body.detail, /not registered|rotated/i);

  const r3 = await lookup("0".repeat(48));
  assert.equal(r3.body.unmatched_reason, "unknown-token");
});

test("garbage input is a 400 with words, not a crash", async () => {
  await seed();
  for (const bad of ["", "   ", "not a link", `${HOST}/all/SP%20VPN`]) {
    const { status, body } = await lookup(bad);
    assert.equal(status, 400, JSON.stringify(bad));
    assert.ok(body.error, JSON.stringify(bad));
  }
});

test("lookup is read-only: no writes, no supplier fetches", async (t) => {
  const s = await seed();
  const before = JSON.stringify(await store.listAll());
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return original.apply(globalThis, arguments); };
  t.after(() => { globalThis.fetch = original; });

  await lookup(SUP);
  await lookup(s.bella.oneLink);
  await lookup(`${HOST}/all/SP%20VPN?t=${s.qtok}`);
  assert.equal(calls, 0, "lookup must never contact the supplier");
  assert.equal(JSON.stringify(await store.listAll()), before, "lookup wrote to the store");
  void s;
});

test("the pure helper agrees with the endpoint and handles the unresolved exact row", async () => {
  const s = await seed();
  const rows = await store.listAll();
  const direct = lookupCustomersByLink(rows, HOST, SUP);
  assert.deepEqual(direct.customers.map((c) => c.name).sort(), ["Aisha", "Bella", "Bhuvaneswari", "Dave"]);

  // Bhuvaneswari's own converted link (her token) resolves through the
  // quota-page chain and marks her exact.
  const bhuvLink = `${HOST}/all/SP%20VPN?t=${s.bhuv}`;
  const viaHelper = lookupCustomersByLink(rows, HOST, bhuvLink);
  assert.equal(viaHelper.matched_customer, "Bhuvaneswari");
  assert.equal(exactOf(viaHelper).name, "Bhuvaneswari");

  // A customer whose saved link points at the empty quota record: the pasted
  // converted link still belongs to her, flagged Needs-review style.
  const broken = await store.mint(`${HOST}/all/SP%20VPN?t=${s.emptyQ}`, "Broken", { customer: "Broken" });
  const rows2 = await store.listAll();
  const brokenResult = lookupCustomersByLink(rows2, HOST, `${HOST}/all/SP%20VPN?t=${broken}`);
  assert.deepEqual(brokenResult.customers.map((c) => c.name), ["Broken"]);
  assert.equal(brokenResult.unresolved.length, 1);
  assert.match(brokenResult.detail, /could not be resolved/i);
  assert.equal((await get("/admin/dashboard.json")).status, 200, "worker still healthy after lookups");
});
