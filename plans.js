// ============================================================================
// PLANS — the reseller's plan catalogue: prices, costs and profit in ONE place.
//
//   512GB:  cost 4 RMB  ->  sell 10 RMB  ->  6 RMB profit / month
//   1024GB: cost 6 RMB  ->  sell 16 RMB  ->  10 RMB profit / month
//
// The key is the quota in GB exactly as the supplier reports it (TOT:512GB).
// /admin/inspect uses this to auto-fill pricing in the Add-customer form;
// summarise()/redact() use it to compute profit for the dashboard.
//
// Profit is derived at read time (price the customer pays minus the catalogue
// cost of their plan), so every existing row shows profit immediately with no
// migration, and selling a plan at a custom price still computes correctly.
// Change prices/costs here when your supplier's prices change.
// ============================================================================

export const PLAN_CATALOG = {
  512: { price: 10, cost: 4, currency: "RMB", billing_cycle: "monthly" },
  1024: { price: 16, cost: 6, currency: "RMB", billing_cycle: "monthly" },
};

// This book prices in RMB only — the catalogue above, the costs it subtracts,
// and every price actually charged. Hand-typed labels in the wild include
// "CNY", "¥", "rmb", blank, and even "USD" (the form's old placeholder); all
// of them are the same RMB price, and treating them as distinct currencies
// fragmented the revenue card into phantom buckets ("3 currencies": RMB +
// USD + "(none)"). canonicalCurrency() is the single normalizer every
// boundary (save, display, revenue, profit, reminders) goes through, so an
// old database row reads as RMB without a migration and new rows are stored
// as RMB. If the business ever sells in a second currency for real, this
// function is the one place to teach it — deliberately.
const RMB_ALIASES = new Set(["", "RMB", "CNY", "YUAN", "CHINESEYUAN", "¥", "￥", "人民币", "元"]);
export function canonicalCurrency(value) {
  const key = String(value ?? "").trim().toUpperCase().replace(/[\s._\-¥￥]/g, "");
  if (RMB_ALIASES.has(key)) return "RMB";
  // A non-alias label ("USD" from the old placeholder, "EUR", …) on a row in
  // this book is a mislabelled RMB price, not a foreign-currency sale:
  // catalogue prices and costs are RMB, and profitOf() already refused such
  // rows entirely. Normalize instead of inventing a second currency.
  return "RMB";
}

// The shared password the reseller uses for the supplier-panel accounts they
// create per customer. Pre-filled in the Add-customer form; change it here if
// the scheme ever changes.
export const PANEL_PASSWORD_DEFAULT = "shevinx123";

/** The catalogue entry for a quota in GB (as the supplier reports it), or null. */
export function planFor(quotaGb) {
  if (quotaGb == null || quotaGb === "") return null;
  const q = Number(quotaGb);
  return PLAN_CATALOG[q] || null;
}

/**
 * Per-cycle profit for a customer row: what they pay minus the catalogue cost
 * of their plan. Only computed when the row's quota matches a catalogue plan
 * AND the currency + billing cycle line up — anything else is unknown (null),
 * never a wrong number. Revoked rows are filtered by the caller.
 */
export function profitOf(row) {
  const plan = planFor(row && row.total_gb);
  if (!plan || row.price == null) return null;
  // Canonicalized: "CNY"/"¥"/blank/"USD"-placeholder labels are RMB prices in
  // this book (see canonicalCurrency), so they no longer void the profit.
  if (canonicalCurrency(row.currency) !== plan.currency) return null;
  if (row.billing_cycle && row.billing_cycle !== plan.billing_cycle) return null;
  const p = Number(row.price) - plan.cost;
  return Number.isFinite(p) ? Math.round(p * 100) / 100 : null;
}
