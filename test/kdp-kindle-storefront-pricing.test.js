import test from "node:test";
import assert from "node:assert/strict";
import { previewKindleStorefrontPrices } from "../services/kdp/kindleStorefrontPricing.js";

const book = {
  asin: "B012345678", titleId: "A1234567890123", publishingStatus: "LIVE", royaltyPlan: "70_PERCENT", fileSizeKb: "400",
  territory: "worldwide",
  prices: { AU: "6.90", BR: "12.50", CA: "7.90", DE: "6.49", ES: "6,49", FR: "6.49",
    IN: "299", IT: "6.49", JP: "850", MX: "150.00", NL: "6.49", UK: "5.99", US: "7.99", USD: "7.99" },
};
const targets = { AU: 690, BR: 1250, CA: 790, DE: 649, ES: 649, FR: 649, IN: 29900,
  IT: 649, JP: 85000, MX: 15000, NL: 649, UK: 647, US: 799 };

test("13 signed-in controls are counted once, without inferring worldwide pricing mode or targets", () => {
  const result = previewKindleStorefrontPrices(book);
  assert.equal(result.status, "awaiting_approved_local_targets");
  assert.equal(result.completeCurrentAmounts, true);
  assert.equal(result.storefrontCount, 13);
  assert.equal(result.pricingMode, "unverified");
  assert.equal(result.eligibleForPublication, false);
  assert.equal(result.rows.find(row => row.marketplace === "ES").currentMinor, 649);
});

test("all exact targets must pass their local bands and never waive the UK royalty floor", () => {
  const complete = previewKindleStorefrontPrices(book, targets);
  assert.equal(complete.completeTargets, true);
  assert.equal(complete.status, "requires_provider_pricing_mode_verification");
  assert.equal(complete.eligibleForPublication, false);
  const bad = previewKindleStorefrontPrices(book, { ...targets, UK: 646, US: 1300 });
  assert.equal(bad.status, "target_outside_rule_band");
  assert.deepEqual(bad.rows.filter(row => row.targetStatus === "outside_rule_band").map(row => row.marketplace), ["UK", "US"]);
  assert.equal(previewKindleStorefrontPrices({ ...book, royaltyPlan: "35_PERCENT" }, targets).status, "unverified_title_or_royalty_basis");
});

test("missing, conflicting and unsupported current or proposed prices never establish complete coverage", () => {
  const { FR, ...partial } = targets;
  for (const invalid of [partial, { ...targets, GBP: 648 }, { ...targets, CN: 2000 }, { ...targets, JP: 85001 }]) {
    assert.equal(previewKindleStorefrontPrices(book, invalid).status, "invalid_or_incomplete_targets");
  }
  for (const invalid of [{ USD: "7.89" }, { MX: "$150 MXN" }, { IN: "1,299" }, { ZZ: "8.99" }]) {
    assert.equal(previewKindleStorefrontPrices({ ...book, prices: { ...book.prices, ...invalid } }, targets).status, "unverified_storefront_inventory");
  }
});
