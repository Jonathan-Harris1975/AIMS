import assert from "node:assert/strict";
import test from "node:test";
import { assertNativePrintLayout, assertSafePrintReflow, printCoverBlurb } from "../services/kdp/printAssets.js";

const geometry = { pages: 2, widthPt: 432, heightPt: 648 };
const original = "Title page\n1\n\fA different page.\n2\n\f";

test("native font embedding must preserve trim and text on every page", () => {
  assert.doesNotThrow(() => assertNativePrintLayout(geometry, geometry, original,
    "Title   page\n1\fA different page.\n2\f"));
  assert.throws(() => assertNativePrintLayout(geometry, geometry, original,
    "Title page\f1 A different page. 2\f"), /changed the native interior/);
  assert.throws(() => assertNativePrintLayout(geometry, { ...geometry, widthPt: 440 },
    original, original), /changed the native interior/);
  assert.throws(() => assertNativePrintLayout(geometry, geometry, "", ""), /changed the native interior/);
});

test("plain text reflow refuses inherited page numbers and a numbered contents list", () => {
  assert.throws(() => assertSafePrintReflow(original), /layout-preserving print PDF/);
  assert.throws(() => assertSafePrintReflow("Contents\nIntroduction......4\nChapter 2......28\fBody\f"),
    /layout-preserving print PDF/);
  assert.doesNotThrow(() => assertSafePrintReflow("Our sample starts here.\fA second plain page follows.\f"));
});

test("the print cover retains the last word of an approved short blurb", () => {
  const approved = "A plain-English guide to AI and sharper questions.";
  assert.equal(printCoverBlurb(approved), approved);
  assert.equal(printCoverBlurb("Complete opening. " + "word ".repeat(160)), "Complete opening.");
  assert.throws(() => printCoverBlurb("word ".repeat(160)), /no full sentence/);
});
