import test from "node:test";
import assert from "node:assert/strict";
import { calculatePrintCover, parsePdfInfo, validatePrintSourceText } from "../services/kdp/printAssets.js";
import { calculatePrintPrice, planPrintPrices } from "../services/kdp/printPricePolicy.js";
import { utcPrintWeek, canAttemptPrintJob } from "../services/kdp/printState.js";
import { buildPrintDetails, categorySpecsFromKindle, existingPrintMatches, choosePrintCandidates, printWindowAllowsAction, isPlatformQuotaRejection,
  runPrintProduction, successfulPrintRun, printCapacityAvailable, inspectPrintBookshelfWithRetry, verifyKindleCatalogueInventory } from "../services/kdp/printProduction.js";
import { normalizeAiDeclaration } from "../services/kdp/printAiDisclosure.js";
import { publicPurchaseControls, verifyPrintIdentity } from "../services/kdp/printVerification.js";

test("print details retain the signed-in language and only valid, distinct catalogue keywords", () => {
  const book = { title: "Source title", author: "Example Author", description: "Approved copy",
    keywords: [" Valid phrase ", "x".repeat(72), "valid phrase", "", "y".repeat(50), "Second phrase"] };
  const details = buildPrintDetails(book, { language: "English" });
  assert.equal(details.language, "English");
  assert.equal(details.title, book.title);
  assert.deepEqual(details.keywords, ["Valid phrase", "y".repeat(50), "Second phrase"]);
  assert.throws(() => buildPrintDetails(book, { language: " " }), /source language/);
});

test("6x9 black-ink print cover geometry uses the official paperback spine formula", () => {
  const cover = calculatePrintCover("paperback", 178);
  assert.ok(Math.abs(cover.width - 12.650856) < .00001);
  assert.equal(cover.height, 9.25);
  assert.ok(calculatePrintCover("hardcover", 178).width > cover.width);
  assert.throws(() => calculatePrintCover("hardcover", 75), /76/);
  assert.throws(() => calculatePrintCover("paperback", 23), /Invalid/);
});

test("UK paperback and hardback estimated direct-sale royalties exceed £4.50", () => {
  for (const format of ["paperback","hardcover"]) {
    const uk = calculatePrintPrice(format, 178, "GBP");
    assert.ok(uk.estimatedRoyalty >= 4.50);
    assert.ok(Number(uk.price) > 7.99);
    assert.equal(uk.royaltyRate, .6);
    const us = calculatePrintPrice(format, 178, "USD");
    assert.ok(us.estimatedRoyalty >= 6);
    assert.deepEqual(planPrintPrices(format,178).pricing.prices, { GBP:uk.price,USD:us.price });
  }
  assert.equal(calculatePrintPrice("paperback", 50, "GBP").printCost, 1.93);
  assert.equal(calculatePrintPrice("hardcover", 85, "GBP").printCost, 5.23);
  assert.throws(() => calculatePrintPrice("hardcover", 560, "USD"), /Hardcover/);
});

test("PDF information and text readiness never pretend a missing interior is printable", () => {
  assert.deepEqual(parsePdfInfo("Pages: 178\nPage size: 432 x 648 pts\n"),
    { pages:178,widthPt:432,heightPt:648 });
  assert.throws(() => parsePdfInfo("Pages: 99\n"), /geometry/);
  assert.throws(() => validatePrintSourceText("short text"), /too little/);
  assert.equal(validatePrintSourceText(Array(1100).fill("print").join(" ")).words.length, 1100);
});

test("KDP print weekly accounting resets Sunday at 00:00 UTC, independently of London clocks", () => {
  assert.equal(utcPrintWeek(new Date("2026-11-17T19:00:00Z")),"2026-11-15");
  assert.equal(utcPrintWeek(new Date("2026-11-22T00:00:00Z")),"2026-11-22");
  assert.equal(canAttemptPrintJob(null),true);
  for (const state of ["creating","submitting","uncertain","submitted","live_verified"]) {
    assert.equal(canAttemptPrintJob({state}),false);
  }
  assert.equal(canAttemptPrintJob({state:"blocked",updatedAt:"2026-11-17T19:00:00Z"},
    new Date("2026-11-18T19:00:00Z")),false);
  assert.equal(canAttemptPrintJob({state:"blocked",updatedAt:"2026-11-15T18:00:00Z"},
    new Date("2026-11-18T19:00:00Z")),true);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T16:09:00Z"),{start:true}),false);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T16:10:00Z"),{start:true}),true);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T18:34:00Z"),{start:true}),true);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T18:35:00Z"),{start:true}),false);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T19:00:00Z")),false);
  assert.equal(printWindowAllowsAction(new Date("2026-11-18T22:15:00Z")),false);
  assert.equal(printWindowAllowsAction(new Date("2026-11-20T16:10:00Z")),false);
});

test("print worker sorts pilot title first and rejects uncertain duplicate KDP print identities", () => {
  const books = [{ebookId:2},{ebookId:7},{ebookId:1}];
  assert.deepEqual(choosePrintCandidates(books).map(b=>b.ebookId),[7,1,2]);
  assert.throws(() => choosePrintCandidates([{ebookId:3},{ebookId:3}]),/Invalid/);
  const shelf = {refs:[{titleId:"ABC1234567",format:"paperback",title:"Book Seven"}], pagesScanned:1};
  assert.equal(existingPrintMatches(shelf,{title:"Book Seven"},"paperback").length,1);
  assert.throws(() => existingPrintMatches({refs:[{format:"paperback",titleId:"AC0123456789"}],pagesScanned:1},
    {title:"Unknown"},"paperback"),/unverified title/);
});

test("AI declaration cannot be guessed: it must match signed-in Kindle fields", () => {
  assert.deepEqual(normalizeAiDeclaration({contains:"NO"}), {containsAiContent:false});
  assert.throws(() => normalizeAiDeclaration({}),/not verifiable/);
  assert.throws(() => normalizeAiDeclaration({contains:"YES"}),/incomplete/);
  assert.deepEqual(normalizeAiDeclaration({
    contains:"YES",textAmount:"some",textTool:"ChatGPT",
    imagesAmount:"none", translationsAmount:"none",
  }), {containsAiContent:true,aiTextAmount:"some",aiTextTool:"ChatGPT",
    aiImagesAmount:"none",aiTranslationsAmount:"none"});
});

test("retail verification demands matching title, print ISBN, separate ASIN and purchase button", () => {
  const book={title:"One Good Book",asin:"B012345678"};
  const job={titleId:"AC1234567890",isbn:"9781234567897"};
  const kdp={titleId:job.titleId,format:"paperback",isbn:job.isbn,asin:"123456789X",title:book.title,publishingStatus:"Live"};
  const retail={title:book.title,asin:kdp.asin,isbn13:job.isbn,price:"£16.99"};
  const data={book,format:"paperback",job,kdp,retail,hasPurchaseControl:true};
  assert.equal(verifyPrintIdentity(data),true);
  assert.equal(verifyPrintIdentity({...data,hasPurchaseControl:false}),false);
  assert.equal(verifyPrintIdentity({...data,kdp:{...kdp,asin:book.asin}}),false);
  assert.equal(verifyPrintIdentity({...data,retail:{...retail,isbn13:"9781111111111"}}),false);
  assert.equal(verifyPrintIdentity({...data,kdp:{...kdp,publishingStatus:"In Review"}}),false);
  assert.equal(publicPurchaseControls('<input id="add-to-cart-button">'),true);
  assert.equal(publicPurchaseControls('<div>Currently unavailable<input id="add-to-cart-button"></div>'),false);
});

test("dry-run never starts KDP login, D1 reservations or title creation", async () => {
  const result = await runPrintProduction({dryRun:true,
    listBooks:async()=>{throw new Error("Must not access KDP");},
    inspectBookshelf:async()=>{throw new Error("Must not access KDP");}});
  assert.equal(result.ok,true);
  assert.equal(result.kdpWritesPerformed,false);
});


test("print categories fall back only for evidence-matched AI books and verified marketplaces", () => {
  const book = { title: "The Dumbening", summary: "Artificial intelligence is changing human thinking." };
  assert.deepEqual(categorySpecsFromKindle([], book, "Amazon.com"),
    [{ path: ["Computers & Technology", "Computer Science", "AI & Machine Learning"] }]);
  assert.deepEqual(categorySpecsFromKindle([], book, "Amazon.co.uk"),
    [{ path: ["Computing & Internet", "Computer Science", "Artificial Intelligence"] }]);
  assert.deepEqual(categorySpecsFromKindle(
    ["Books › Computers & Technology › Computer Science › AI & Machine Learning"],
    book, "Amazon.com"),
    [{ path: ["Computers & Technology", "Computer Science", "AI & Machine Learning"] }]);
  assert.throws(() => categorySpecsFromKindle([], null, "Amazon.com"), /cannot be verified/);
  assert.throws(() => categorySpecsFromKindle([], { title: "Cooking for Beginners" }, "Amazon.com"),
    /cannot be verified/);
  assert.throws(() => categorySpecsFromKindle([], book, ""), /Unknown Kindle home marketplace/);
});


test("platform weekly limit denials trigger the unattended print circuit breaker", () => {
  assert.equal(isPlatformQuotaRejection(new Error("You have reached your weekly title creation limit.")),true);
  assert.equal(isPlatformQuotaRejection([{message:"Submission limit reached for this week"}]),true);
  assert.equal(isPlatformQuotaRejection(["Too many new titles"]),true);
  assert.equal(isPlatformQuotaRejection(new Error("Network timeout")),false);
  assert.equal(isPlatformQuotaRejection([{message:"Missing print cover"}]),false);
});

test("print production cannot report empty success while 80 catalogue editions remain", () => {
  assert.equal(successfulPrintRun([], 0, 80), false);
  assert.equal(successfulPrintRun([], 77, 80), false);
  assert.equal(successfulPrintRun([], 80, 80), true);
  assert.equal(successfulPrintRun([], 2, 2), true);
  assert.equal(successfulPrintRun([], 3, 2), false);
  assert.equal(successfulPrintRun([{status: "submitted_to_kdp_review"}], 0, 80), true);
  assert.equal(successfulPrintRun([{status: "weekly_quota_exhausted"}], 0, 80), false);
  assert.equal(successfulPrintRun([{status: "assets_ready_window_closed"}], 0, 80), false);
  assert.equal(successfulPrintRun([{status: "already_in_progress_or_submitted"}], 1, 80), false);
  assert.equal(successfulPrintRun([{status: "blocked"}], 0, 80), false);
  assert.equal(successfulPrintRun([{status: "submission_unverified"}], 0, 80), false);
});

test('read-only KDP Bookshelf timeout gets one bounded fresh scan, never an incomplete catalogue', async () => {
  const events = [];
  let attempts = 0;
  const complete = { refs: [{ titleId: 'A31ZRJGLFAETHB', format: 'kindle', asin: 'B0DMYF3YH3' }],
    pagesScanned: 4 };
  const actual = await inspectPrintBookshelfWithRetry(async () => {
    attempts++;
    events.push('scan');
    if (attempts === 1) throw Object.assign(new Error('page.waitForFunction timeout'), { name: 'TimeoutError' });
    return complete;
  }, { pause: async (ms) => { assert.equal(ms, 2000); events.push('pause'); } });
  assert.deepEqual(events, ['scan', 'pause', 'scan']);
  assert.equal(actual, complete);
});

test('failed authenticated print scan never retries a non-timeout error or invents a catalogue', async () => {
  let attempts = 0;
  await assert.rejects(inspectPrintBookshelfWithRetry(async () => {
    attempts++;
    throw Object.assign(new Error('MFA required'), { name: 'KdpAuthError' });
  }, { pause: async () => { throw new Error('must not retry'); } }), /MFA required/);
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(inspectPrintBookshelfWithRetry(async () => {
    attempts++;
    throw Object.assign(new Error('browser still timed out'), { name: 'TimeoutError' });
  }, { pause: async () => {} }), /still timed out/);
  assert.equal(attempts, 2);
});


test("Bookshelf preflight timeouts produce durable failure evidence without KDP writes", async () => {
  const saved = [];
  let released = 0;
  const error = new Error("page.waitForFunction: Timeout 30000ms exceeded.");
  error.name = "TimeoutError";
  const result = await runPrintProduction({
    now: () => new Date("2026-11-18T16:12:00Z"),
    claimLease: async () => ({ claimed: true, lease: { backend: "r2" } }),
    releaseLease: async () => { released++; },
    ensureTables: async () => {},
    inspectBookshelf: async () => { throw error; },
    listBooks: async () => { throw new Error("must not load candidates after scan failure"); },
    publish: async () => { throw new Error("KDP remote write must not be reached"); },
    record: async report => {
      saved.push(report);
      return { bucket: "kdp", key: "print/production/reports/test-failure.json" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.status, "preflight_failed");
  assert.equal(result.failureStage, "signed_in_bookshelf_scan");
  assert.equal(result.errorName, "TimeoutError");
  assert.equal(result.kdpWritesPerformed, false);
  assert.equal(result.safeToRetryWithoutKdpReconciliation, true);
  assert.deepEqual(result.reportRef, { bucket:"kdp", key:"print/production/reports/test-failure.json" });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "preflight_failed");
  assert.equal(released, 1);
});

test("Friday print submission stays closed even when a live run is requested", async () => {
  const result = await runPrintProduction({
    now: () => new Date("2026-11-20T16:10:00Z"),
    claimLease: async () => { throw new Error("must not claim a live Friday print lease"); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "outside_print_window");
  assert.equal(result.kdpWritesPerformed, false);
});

test("print inventory cannot substitute print rows for missing or conflicting Kindle identities", () => {
  const book = { ebookId: 7, asin: "B012345678" };
  const kindle = { titleId: "KINDLE7", format: "kindle", asin: book.asin };
  const print = { titleId: "PRINT7", format: "paperback", asin: book.asin };
  const checks = refs => verifyKindleCatalogueInventory({ refs, pagesScanned: 2 }, [book]);
  assert.doesNotThrow(() => checks([kindle, print]));
  assert.throws(() => checks([print]), /ebook 7/);
  assert.throws(() => checks([kindle, { ...kindle, titleId: "KINDLEDUP" }]), /ebook 7/);
  assert.throws(() => checks([{ ...kindle, asinConflict: true }]), /ebook 7/);
});

test("early capacity checks preserve independent creation and first submission limits", () => {
  const usage = { perFormat: { paperback: { create: 2, submit: 1 }, hardcover: { create: 0, submit: 0 } } };
  assert.equal(printCapacityAvailable(usage, "paperback", null, 2), false);
  assert.equal(printCapacityAvailable(usage, "paperback", { titleId: "KNOWN" }, 2), true);
  assert.equal(printCapacityAvailable(usage, "hardcover", null, 2), true);
  assert.equal(printCapacityAvailable(usage, "paperback", { titleId: "KNOWN" }, 1), false);
  assert.throws(() => printCapacityAvailable({}, "paperback", null, 2), /Invalid durable/);
  assert.throws(() => printCapacityAvailable(usage, "paperback", null, 10), /Invalid durable/);
});
