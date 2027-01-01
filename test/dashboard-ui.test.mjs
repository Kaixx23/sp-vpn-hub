// Execute the actual inline dashboard script against a DOM and the real worker.
// This catches broken inline JS, form wiring and accidental payment side effects
// that HTML substring checks cannot detect. No browser/CDN/network is required.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import worker from "../sp-vpn-worker.js";
import * as store from "../token-store.js";

const HOST = "https://preview.example.com";
const SUPPLIER = "https://supplier.example/api/subscribe?token=PRIVATE-ACCOUNT";
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
async function waitFor(check, message) {
  const end = Date.now() + 2500;
  while (!check()) {
    if (Date.now() > end) assert.fail("Timed out: " + message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("dashboard: add original, inherit shared account, Check without paying, then Pay one person", async (t) => {
  store.setBackend(new store.MemoryBackend());
  await store.ensureInit();
  const realFetch = globalThis.fetch;
  let expiry = day(35), failPay = false;
  globalThis.fetch = async () => new Response([
    `STATUS=↑:1GB,↓:3GB,TOT:200GB Expires:${expiry}`,
    "vless://11111111-1111-4111-8111-111111111111@hk.example.com:443?security=reality&sni=a.com&pbk=X%3D&type=tcp#HongKong",
  ].join("\n"));
  t.after(() => { globalThis.fetch = realFetch; });

  const html = await (await worker.fetch(new Request(HOST + "/admin"), {}, {})).text();
  const errors = [], calls = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM(html, {
    url: HOST + "/admin", runScripts: "dangerously", virtualConsole: console,
    beforeParse(window) {
      window.confirm = () => true;
      window.fetch = async (path, init = {}) => {
        calls.push({ path, method: init.method || "GET", body: init.body || "" });
        assert.ok(String(path).startsWith("/"), "browser requests must be relative, never localhost");
        if (failPay && String(path).includes("action=pay")) {
          return new Response(JSON.stringify({ error: "Payment could not be saved. Try again." }), {
            status: 503, headers: { "Content-Type": "application/json" },
          });
        }
        return worker.fetch(new Request(new URL(path, HOST), init), {}, {});
      };
    },
  });
  t.after(() => dom.window.close());
  const { window } = dom, doc = window.document;
  const $ = (s) => doc.querySelector(s);
  const click = (s) => { assert.ok($(s), s); $(s).click(); };
  const change = (field, value) => { field.value = value; field.dispatchEvent(new window.Event("change", { bubbles: true })); };
  const input = (field, value) => { field.value = value; field.dispatchEvent(new window.Event("input", { bubbles: true })); };
  const rowFor = (token) => $(`[data-a="pay"][data-t="${token}"]`)?.closest("tr");
  const paymentPill = (token) => rowFor(token)?.querySelector(".paid-cell .pill")?.textContent;
  const payRequests = () => calls.filter((c) => c.path.includes("action=pay"));

  await waitFor(() => $("#meta").textContent.includes("0 of 0"), "initial render");
  assert.deepEqual(errors, [], "inline script executes, rather than being HTML-escaped");
  assert.equal(window.getComputedStyle($("#modal")).display, "none", "hidden dialogs do not cover the dashboard");
  assert.equal(window.getComputedStyle($("#pay-modal")).display, "none");

  click("#add");
  const f = $("#form").elements;
  assert.equal(f.customer_type.value, "individual");
  assert.equal(f.supplier_account.readOnly, false);
  assert.equal(f.namedItem("paid_until"), null, "customer Save cannot record a payment");
  input(f.link, SUPPLIER);
  input(f.customer, "Aisha");
  input(f.supplier_account, "Supplier account 01");
  input(f.account_email, "supplier01@example.test");
  input(f.account_password, "test-only-panel-password");
  click("#save");
  await waitFor(() => $("#meta").textContent.includes("1 of 1"), "original customer created");
  const first = (await store.listAll()).find((r) => r.customer === "Aisha");
  assert.ok(first);
  assert.equal(first.supplier_account, "Supplier account 01");
  assert.equal(paymentPill(first.token), "Unpaid");
  assert.equal(first.paid_until, undefined);
  click("#cancel");

  click("#add");
  change(f.customer_type, "shared");
  assert.equal(f.supplier_account.readOnly, true);
  assert.equal($("#shared-account").hidden, false);
  input(f.link, HOST + "/all/SP%20VPN?t=" + first.token);
  input(f.customer, "Bella");
  await waitFor(() => f.supplier_account.value === "Supplier account 01", "shared-account lookup");
  assert.match($("#shared-account").textContent, /currently used by 1/);
  assert.equal(f.account_email.value, "supplier01@example.test");
  assert.equal(f.account_email.readOnly, true);
  assert.equal(f.account_password.value, "", "lookup never returns the supplier password");
  click("#save");
  await waitFor(() => $("#meta").textContent.includes("2 of 2"), "shared customer created");
  const second = (await store.listAll()).find((r) => r.customer === "Bella");
  assert.equal(second.customer_type, "shared");
  assert.equal(second.supplier_url, first.supplier_url);
  assert.equal(second.supplier_account, "Supplier account 01");
  assert.equal(second.account_email, first.account_email);
  assert.equal(second.account_password, first.account_password);
  assert.notEqual(first.token, second.token);
  assert.match(rowFor(second.token).querySelector(".customer-cell").textContent, /Shared link/);
  assert.match(rowFor(second.token).querySelector(".supplier-account").textContent, /Supplier account 01/);
  assert.equal(paymentPill(second.token), "Unpaid");
  click("#cancel");

  click(`[data-a="check"][data-t="${first.token}"]`);
  await waitFor(() => rowFor(first.token).querySelector(".renewal-cell").textContent.includes("35d left"), "single check");
  assert.equal(paymentPill(first.token), "Unpaid");
  assert.equal(paymentPill(second.token), "Unpaid");
  assert.match($("#toast").textContent, /Payment unchanged/);
  expiry = day(60);
  click("#refresh");
  await waitFor(() => rowFor(second.token).querySelector(".renewal-cell").textContent.includes("60d left"), "bulk refresh");
  assert.equal(paymentPill(first.token), "Unpaid");
  assert.equal(paymentPill(second.token), "Unpaid");
  assert.equal(payRequests().length, 0);

  click(`[data-a="pay"][data-t="${second.token}"]`);
  assert.match($("#pay-title").textContent, /Bella/);
  assert.equal($("#pay-modal").hidden, false);
  assert.equal($("#pay-form").elements.paid_until.value, expiry);
  click("#pay-cancel");
  assert.equal(payRequests().length, 0, "opening or cancelling Pay is not a payment");
  assert.equal(paymentPill(second.token), "Unpaid");

  click(`[data-a="pay"][data-t="${second.token}"]`);
  $("#pay-form").elements.paid_until.value = day(20);
  click("#pay-save");
  await waitFor(() => paymentPill(second.token) === "Paid", "explicit payment");
  assert.equal(paymentPill(first.token), "Unpaid");
  assert.equal($("#pay-modal").hidden, true);
  assert.equal(payRequests().length, 1);
  assert.equal(payRequests()[0].method, "POST");
  assert.equal(new URLSearchParams(payRequests()[0].body).get("paid_until"), day(20));
  assert.equal((await store.backend().get(first.token)).paid_until, undefined);

  failPay = true;
  click(`[data-a="pay"][data-t="${first.token}"]`);
  click("#pay-save");
  await waitFor(() => $("#pay-result").textContent.includes("Try again"), "payment error");
  assert.equal($("#pay-modal").hidden, false);
  assert.equal($("#pay-save").disabled, false);
  assert.equal(paymentPill(first.token), "Unpaid");
  failPay = false;
  click("#pay-save");
  await waitFor(() => paymentPill(first.token) === "Paid", "payment retry");
  assert.equal((await store.backend().get(second.token)).paid_until, day(20));
  click(`[data-a="unpaid"][data-t="${first.token}"]`);
  await waitFor(() => paymentPill(first.token) === "Unpaid", "explicit unpaid correction");
  assert.equal(paymentPill(second.token), "Paid");
  assert.equal(calls.find((c) => c.path.includes("action=unpaid")).method, "POST");
  click(`[data-a="pay"][data-t="${first.token}"]`);
  click("#pay-save");
  await waitFor(() => paymentPill(first.token) === "Paid", "record corrected payment");

  change($("#filter"), "shared");
  assert.match($("#meta").textContent, /1 of 2/);
  assert.equal($("#rows").rows.length, 1);
  assert.match($("#rows").textContent, /Bella/);
  change($("#filter"), "all");
  input($("#q"), "Supplier account 01");
  assert.match($("#meta").textContent, /2 of 2/);
  input($("#q"), "");

  click(`[data-a="edit"][data-t="${first.token}"]`);
  assert.equal(f.link.disabled, false, "Edit allows repairing a bad supplier link");
  assert.equal(f.link.required, false, "blank link on Edit means keep the current supplier link");
  assert.equal(f.link.value, "", "the private supplier URL is never sent to the browser");
  assert.equal(f.supplier_account.readOnly, false);
  input(f.supplier_account, "New <img src=x onerror=alert(1)> account");
  click("#save");
  await waitFor(() => rowFor(second.token).querySelector(".supplier-account").textContent.includes("New <img"), "account rename");
  click("#cancel");
  for (const token of [first.token, second.token]) {
    assert.match(rowFor(token).querySelector(".supplier-account").textContent, /New <img/);
    assert.equal(rowFor(token).querySelector(".supplier-account").querySelector("img"), null, "account labels are escaped");
    assert.equal(paymentPill(token), "Paid", "account edits do not alter payments");
  }
  click(`[data-a="edit"][data-t="${second.token}"]`);
  assert.equal(f.supplier_account.readOnly, true);
  assert.match(f.supplier_account.value, /New <img/);
  click("#cancel");

  click("#add");
  change(f.customer_type, "shared");
  input(f.link, HOST + "/all/SP%20VPN?t=" + "0".repeat(48));
  await waitFor(() => $("#shared-account").textContent.includes("not registered"), "unknown shared-link warning");
  assert.equal(f.supplier_account.value, "", "failed lookup cannot retain a stale account");
  input(f.customer, "Not created");
  click("#save");
  await waitFor(() => $("#result").textContent.includes("not registered"), "invalid source rejected on submit too");
  assert.equal((await store.listAll()).length, 2);
  assert.deepEqual(errors, [], "no client-side exceptions during the complete flow");
});

// The revenue card is the one number on this page a reseller might act on, so
// it is checked as RENDERED TEXT, not as a stats field. This book is RMB-only:
// the owner saw "3 currencies" because blank / "USD" (old form placeholder) /
// "RMB" labels fragmented one RMB price book. Label variants must collapse
// into the single RMB figure (monthly-normalised), never "N currencies".
test("dashboard: revenue card is monthly-normalised in RMB, label variants collapse", async (t) => {
  store.setBackend(new store.MemoryBackend());
  await store.ensureInit();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("STATUS=↑:1GB,↓:1GB,TOT:512GB Expires:" + day(60));
  t.after(() => { globalThis.fetch = realFetch; });

  await store.mint(SUPPLIER, "one", { customer: "Annual", plan: "512GB", price: 120, currency: "USD", billing_cycle: "annual" });
  await store.mint(SUPPLIER, "two", { customer: "Monthly RMB", plan: "512GB", price: 10, currency: "RMB", billing_cycle: "monthly" });
  await store.mint(SUPPLIER, "three", { customer: "Monthly CNY", plan: "512GB", price: 6, currency: "CNY", billing_cycle: "monthly" });

  const html = await (await worker.fetch(new Request(HOST + "/admin"), {}, {})).text();
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM(html, {
    url: HOST + "/admin", runScripts: "dangerously", virtualConsole: console,
    beforeParse(window) {
      window.fetch = async (path) => worker.fetch(new Request(HOST + path), {}, {});
    },
  });
  t.after(() => dom.window.close());
  const $ = (s) => dom.window.document.querySelector(s);
  const stats = () => dom.window.document.querySelectorAll("#stats .stat");
  await waitFor(() => stats().length > 0, "stats rendered");

  const cardOf = (label) => [...stats()].find((el) => el.querySelector(".stat-kicker").textContent === label);
  const rev = cardOf("Revenue / month");
  const text = rev.textContent.replace(/\s+/g, " ");

  // 120/12mo + 10 + 6 = 26.00/mo, one RMB figure — not "3 currencies".
  assert.equal(rev.querySelector(".stat-value").textContent, "26.00", "label variants sum into one monthly RMB figure: " + text);
  assert.match(rev.querySelector(".stat-caption").textContent, /RMB/, "the single currency is named as RMB");
  assert.doesNotMatch(text, /currencies/, "no phantom multi-currency split: " + text);
  assert.doesNotMatch(text, /USD|CNY/, "no stray label variants on the card: " + text);
  assert.deepEqual(errors, [], "no client-side exceptions rendering revenue");
});

// A customer whose saved supplier link is a "YOUR personal link" copied from
// the public quota-check page used to get "saved supplier link is our own
// customer link (it belongs to quota-page)". Check now repairs that row from
// the anonymous quota-page record, and Edit can repair a genuinely broken one.
test("dashboard: Check repairs a quota-page link; Edit can paste the supplier's link", async (t) => {
  store.setBackend(new store.MemoryBackend());
  await store.ensureInit();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response([
    `STATUS=↑:2GB,↓:3GB,TOT:512GB Expires:${day(35)}`,
    "vless://11111111-1111-4111-8111-111111111111@hk.example.com:443?security=reality&sni=a.com&pbk=X%3D&type=tcp#HongKong",
  ].join("\n"));
  t.after(() => { globalThis.fetch = realFetch; });

  const qtok = await store.mint(SUPPLIER, "quota-page");
  const bhuv = await store.mint(HOST + "/all/SP%20VPN?t=" + qtok, "Bhuvaneswari", {
    customer: "Bhuvaneswari",
  });
  const emptyQ = await store.mint("", "quota-page");
  const broken = await store.mint(HOST + "/all/SP%20VPN?t=" + emptyQ, "Unfixable", {
    customer: "Unfixable",
    supplier_expires: day(-3),
  });

  const html = await (await worker.fetch(new Request(HOST + "/admin"), {}, {})).text();
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM(html, {
    url: HOST + "/admin", runScripts: "dangerously", virtualConsole: console,
    beforeParse(window) {
      window.fetch = async (path, init = {}) => worker.fetch(new Request(new URL(path, HOST), init), {}, {});
    },
  });
  t.after(() => dom.window.close());
  const { window } = dom, doc = window.document;
  const $ = (s) => doc.querySelector(s);
  const click = (s) => { assert.ok($(s), s); $(s).click(); };
  const input = (field, value) => { field.value = value; field.dispatchEvent(new window.Event("input", { bubbles: true })); };
  const rowFor = (token) => $(`[data-a="check"][data-t="${token}"]`)?.closest("tr");
  await waitFor(() => rowFor(bhuv), "rows rendered");

  click(`[data-a="check"][data-t="${bhuv}"]`);
  await waitFor(() => rowFor(bhuv).querySelector(".renewal-cell").textContent.includes("35d left"), "auto-repaired check");
  assert.match($("#toast").textContent, /Quota-check link replaced/, "the toast says the link was repaired");
  assert.equal((await store.backend().get(bhuv)).supplier_url, SUPPLIER);

  click(`[data-a="check"][data-t="${broken}"]`);
  await waitFor(() => $("#toast").textContent.includes("anonymous quota-check"), "accurate error for an unresolvable quota link");
  assert.doesNotMatch($("#toast").textContent, /belongs to quota-page/, "quota-page is no longer named as a customer");

  // The error's instruction is now actually actionable in Edit.
  click(`[data-a="edit"][data-t="${broken}"]`);
  const f = $("#form").elements;
  assert.equal(f.link.disabled, false);
  assert.equal(f.link.required, false);
  assert.equal(f.link.value, "", "Edit never exposes the current supplier URL");
  input(f.link, HOST + "/all/SP%20VPN?t=" + qtok);
  click("#save");
  await waitFor(() => $("#result").textContent.includes("one of our own"), "our own link is rejected in Edit");
  assert.equal((await store.backend().get(broken)).supplier_url, HOST + "/all/SP%20VPN?t=" + emptyQ);

  input(f.link, SUPPLIER);
  click("#save");
  await waitFor(() => $("#result").textContent.includes("Saved"), "supplier link saved");
  assert.equal((await store.backend().get(broken)).supplier_url, SUPPLIER);
  assert.equal((await store.backend().get(broken)).supplier_expires, null, "stale expiry from the old link is cleared");
  click("#cancel");

  click(`[data-a="check"][data-t="${broken}"]`);
  await waitFor(() => rowFor(broken).querySelector(".renewal-cell").textContent.includes("35d left"), "repaired row checks cleanly");
  assert.deepEqual(errors, [], "no client-side exceptions during repair");
});

// Find by link: paste the supplier's original link OR a converted SP VPN
// link and the dashboard names the customers behind it.
test("dashboard: Find by link matches original and converted links to their customers", async (t) => {
  store.setBackend(new store.MemoryBackend());
  await store.ensureInit();
  const OTHER = "https://supplier.example/api/subscribe?token=OTHER-ACCOUNT-SECRET";
  const aishaTok = await store.mint(SUPPLIER, "Aisha", {
    customer: "Aisha", supplier_account: "Account 01", plan: "512GB",
    paid_until: day(30), supplier_expires: day(35),
  });
  const bellaTok = await store.mint(SUPPLIER, "Bella", {
    customer: "Bella", customer_type: "shared", supplier_account: "Account 01", plan: "512GB",
  });
  await store.mint(OTHER, "Chloe", { customer: "Chloe", supplier_account: "Account 02" });

  const html = await (await worker.fetch(new Request(HOST + "/admin"), {}, {})).text();
  const errors = [];
  const console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM(html, {
    url: HOST + "/admin", runScripts: "dangerously", virtualConsole: console,
    beforeParse(window) {
      window.fetch = async (path, init = {}) => worker.fetch(new Request(new URL(path, HOST), init), {}, {});
    },
  });
  t.after(() => dom.window.close());
  const { window } = dom, doc = window.document;
  const $ = (s) => doc.querySelector(s);
  const click = (s) => { assert.ok($(s), s); $(s).click(); };
  await waitFor(() => $("#meta").textContent.includes("customers"), "rows rendered");

  assert.equal($("#lookup-modal").hidden, true, "lookup dialog starts hidden");
  click("#find-by-link");
  assert.equal($("#lookup-modal").hidden, false, "Find by link opens the dialog");
  const result = () => $("#lookup-result").textContent;

  // 1. The ORIGINAL supplier link names everyone sharing that subscription.
  $("#lookup-link").value = SUPPLIER;
  click("#lookup-btn");
  await waitFor(() => result().includes("Bella"), "original link lookup renders");
  assert.match(result(), /original supplier link/);
  assert.match(result(), /Aisha/);
  assert.match(result(), /Bella/);
  assert.doesNotMatch(result(), /Chloe/, "a different supplier account must not be listed");
  assert.doesNotMatch(result(), /PRIVATE-ACCOUNT/, "the supplier secret in the pasted link is never echoed back");

  // 2. A CONVERTED link names its exact owner, marked as such.
  $("#lookup-link").value = HOST + "/all/SP%20VPN?t=" + bellaTok;
  click("#lookup-btn");
  await waitFor(() => result().includes("This exact link"), "converted link lookup renders");
  assert.match(result(), /belonging to/);
  assert.match(result(), /Bella/);
  assert.match(result(), /Aisha/, "the rest of the shared account is listed too");
  assert.doesNotMatch(result(), /Chloe/);
  assert.ok($("#lookup-result").querySelector(".shared-selected"), "the exact owner is highlighted");

  // 3. An unknown link says so plainly, with no names.
  $("#lookup-link").value = "https://supplier.example/api/subscribe?token=UNKNOWN-SECRET";
  click("#lookup-btn");
  await waitFor(() => result().includes("No customer in the book"), "unknown link renders");
  assert.doesNotMatch(result(), /Aisha/);
  assert.doesNotMatch(result(), /UNKNOWN-SECRET/, "unknown supplier secret is not echoed either");

  // 4. Empty paste is handled in the dialog, without a request.
  $("#lookup-link").value = "   ";
  click("#lookup-btn");
  await waitFor(() => result().includes("Paste a link first"), "empty lookup is explained");
  void aishaTok;

  // Escape closes and focus goes back to the button that opened it.
  doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal($("#lookup-modal").hidden, true, "Escape closes the lookup dialog");
  assert.equal(doc.activeElement, $("#find-by-link"), "focus returns to Find by link");
  assert.deepEqual(errors, [], "no client-side exceptions during link lookup");
});
