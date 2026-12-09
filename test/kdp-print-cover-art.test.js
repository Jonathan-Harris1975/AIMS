import assert from "node:assert/strict";
import test from "node:test";
import { coverArt } from "../services/kdp/printAssets.js";

const book = { coverArtUrl: "https://images.jonathan-harris.online/catalogue-cover" };
const image = () => new Response("fixture", { headers: { "content-type": "image/jpeg" } });
const redirect = (location) => new Response(null, { status: 301, headers: { location } });

test("print cover accepts one verified publisher ImageKit redirect", async () => {
  const seen = [];
  const result = await coverArt(book, async (url, options) => {
    seen.push([url.href, options.redirect]);
    return seen.length === 1 ? redirect("https://ik.imagekit.io/7lx48g355/catalogue-cover.webp") : image();
  });
  assert.deepEqual(seen, [
    [book.coverArtUrl, "manual"],
    ["https://ik.imagekit.io/7lx48g355/catalogue-cover.webp", "error"],
  ]);
  assert.equal(result.uri, "data:image/jpeg;base64,Zml4dHVyZQ==");
});

test("print cover refuses non-publisher, ambiguous and repeated redirects", async () => {
  for (const location of [
    "https://ik.imagekit.io/another-account/catalogue-cover.webp",
    "https://ik.imagekit.io/7lx48g355/%2fexternal.webp",
    "https://elsewhere.example/7lx48g355/catalogue-cover.webp",
    "http://ik.imagekit.io/7lx48g355/catalogue-cover.webp",
  ]) {
    let attempts = 0;
    await assert.rejects(coverArt(book, async () => { attempts++; return redirect(location); }), /outside the publisher/);
    assert.equal(attempts, 1);
  }
  let attempts = 0;
  await assert.rejects(coverArt(book, async () => {
    attempts++;
    return redirect("https://ik.imagekit.io/7lx48g355/catalogue-cover.webp");
  }), /could not be retrieved/);
  assert.equal(attempts, 2);
});

test("print cover preserves directly returned publisher images", async () => {
  const result = await coverArt(book, async () => image());
  assert.match(result.uri, /^data:image\/jpeg;base64,/);
});

test("print cover enforces the byte ceiling even without Content-Length", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(12 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  await assert.rejects(coverArt(book, async () =>
    new Response(stream, { headers: { "content-type": "image/jpeg" } })), /exceeds 12 MiB/);
});
