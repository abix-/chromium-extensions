// Tests for ad-auction and cookie-sync detection + kill-switch blocking
// in mainworld.js.

import { test } from "node:test";
import assert from "node:assert";
import { makeContext } from "./_harness.mjs";

function enableSpoofs(ctx, kinds) {
  ctx.document.documentElement.dataset.hushSpoof = kinds.join(",");
}

function captureSpoofHits(ctx) {
  const hits = [];
  const originalDispatch = ctx.document.dispatchEvent.bind(ctx.document);
  ctx.document.dispatchEvent = function (ev) {
    if (ev && ev.type === "__hush_spoof_hit__") {
      hits.push({
        kind: ev.detail && ev.detail.kind,
        detail: ev.detail && ev.detail.detail,
      });
    }
    return originalDispatch(ev);
  };
  return hits;
}

test("classifyAdBid detects OpenRTB paths, renamed OpenRTB JSON bodies, and TAM/Prebid endpoints", () => {
  const { ctx } = makeContext();
  const { classifyAdBid } = ctx.window.__hush_mainworld__;
  assert.strictEqual(typeof classifyAdBid, "function");

  assert.strictEqual(classifyAdBid("https://pbs.site.test/openrtb2/auction", null), "openrtb-path");
  assert.strictEqual(classifyAdBid("https://ib.adnxs.com/ut/v3/prebid", null), "prebid-endpoint");
  assert.strictEqual(classifyAdBid("https://c.amazon-adsystem.com/e/dtb/bid", null), "tam-bid");
  // Renamed first-party URL carrying an OpenRTB JSON body.
  const openrtbBody = '{"id":"1","imp":[{"id":"slot1","banner":{"format":[]}}],"tmax":1000}';
  assert.strictEqual(classifyAdBid("https://site.test/api/v2/slot", openrtbBody), "openrtb-body");
  // Normal API JSON must not trigger.
  assert.strictEqual(classifyAdBid("https://site.test/api/v2/profile", '{"user":"alice"}'), "");
});

test("isCookieSyncUrl detects ad-tech cookie syncs and ignores normal URLs", () => {
  const { ctx } = makeContext();
  const { isCookieSyncUrl } = ctx.window.__hush_mainworld__;
  assert.strictEqual(typeof isCookieSyncUrl, "function");

  assert.strictEqual(isCookieSyncUrl("https://pbs.ad.test/cookie_sync"), true);
  assert.strictEqual(isCookieSyncUrl("https://match.dsp.test/usersync?gdpr=1"), true);
  assert.strictEqual(isCookieSyncUrl("https://x.ad.test/setuid?bidder=appnexus&uid=123"), true);
  assert.strictEqual(isCookieSyncUrl("https://x.ad.test/load-cookie.html?gdpr=0"), true);
  assert.strictEqual(isCookieSyncUrl("https://x.ad.test/sync?gdpr=1&partner=foo"), true);

  assert.strictEqual(isCookieSyncUrl("https://cdn.site.test/images/hero.png"), false);
  assert.strictEqual(isCookieSyncUrl("https://api.site.test/sync/settings"), false);
  assert.strictEqual(isCookieSyncUrl("data:image/png;base64,AAA"), false);
});

test("ad-auction kill-switch blocks OpenRTB fetch with 204 and logs URL evidence", async () => {
  const { ctx, captured, originalCalled } = makeContext();
  enableSpoofs(ctx, ["ad-auction"]);
  const hits = captureSpoofHits(ctx);

  const resp = await ctx.window.fetch("https://pbs.site.test/openrtb2/auction", {
    method: "POST",
    body: '{"imp":[{"id":"1"}],"tmax":800}',
  });

  assert.strictEqual(resp.status, 204, "blocked bid returns synthetic 204");
  assert.strictEqual(originalCalled.fetch, 0, "real fetch must NOT be called");
  const ev = captured.find((c) => c.kind === "ad-bid");
  assert.ok(ev, "ad-bid observation emitted");
  assert.strictEqual(ev.url, "https://pbs.site.test/openrtb2/auction");
  assert.deepStrictEqual(hits, [
    { kind: "ad-auction", detail: "https://pbs.site.test/openrtb2/auction" },
  ]);
});

test("pollAuctionGlobals logs Prebid script and neutralizes pbjs.requestBids without hanging", async () => {
  const { ctx, captured } = makeContext();
  enableSpoofs(ctx, ["ad-auction", "cookie-sync"]);
  const hits = captureSpoofHits(ctx);

  let realBidsCalled = 0;
  let realSyncCalled = 0;
  ctx.window._pbjsGlobals = ["pbjs"];
  ctx.window.pbjs = {
    requestBids() {
      realBidsCalled += 1;
    },
    triggerUserSyncs() {
      realSyncCalled += 1;
    },
  };
  ctx.document._mockScripts.push({
    src: "https://cdn.site.test/assets/prebid.min.js",
  });

  ctx.window.__hush_mainworld__.pollAuctionGlobals();

  const ag = captured.find((c) => c.kind === "auction-global");
  assert.ok(ag, "auction-global observation emitted");
  assert.strictEqual(ag.frameworks[0].vendor, "Prebid.js");
  assert.strictEqual(
    ag.frameworks[0].scriptUrl,
    "https://cdn.site.test/assets/prebid.min.js"
  );
  assert.ok(
    hits.some(
      (h) =>
        h.kind === "ad-auction" &&
        h.detail === "https://cdn.site.test/assets/prebid.min.js"
    ),
    "Firewall Log spoof-hit records the auction script URL"
  );

  // Neutralized requestBids must invoke bidsBackHandler asynchronously and skip real call.
  let callbackResult = null;
  ctx.window.pbjs.requestBids({
    bidsBackHandler(bids) {
      callbackResult = bids;
    },
  });
  ctx.window.pbjs.triggerUserSyncs();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(realBidsCalled, 0, "real pbjs.requestBids must not run");
  assert.strictEqual(realSyncCalled, 0, "real pbjs.triggerUserSyncs must not run");
  assert.ok(callbackResult && typeof callbackResult === "object", "bidsBackHandler invoked");
  assert.deepStrictEqual({ ...callbackResult }, {}, "bidsBackHandler receives empty bids map");
});

test("cookie-sync kill-switch blocks fetch, img.src, and iframe.src syncs", async () => {
  const { ctx, captured, originalCalled } = makeContext();
  enableSpoofs(ctx, ["cookie-sync"]);
  const hits = captureSpoofHits(ctx);

  const resp = await ctx.window.fetch("https://pbs.ad.test/cookie_sync", {
    method: "POST",
    body: '{"bidders":["appnexus"]}',
  });
  assert.strictEqual(resp.status, 204);
  assert.strictEqual(originalCalled.fetch, 0);

  const img = new ctx.HTMLImageElement();
  img.src = "https://match.dsp.test/usersync?gdpr=1";
  assert.strictEqual(originalCalled.imgSrc, 0, "sync img.src blocked before setter");

  // Normal image still passes through.
  img.src = "https://cdn.site.test/photo.jpg";
  assert.strictEqual(originalCalled.imgSrc, 1, "normal img.src passes through");

  const iframe = new ctx.HTMLIFrameElement();
  iframe.src = "https://sync.ssp.test/load-cookie.html?gdpr=0";
  assert.strictEqual(originalCalled.iframeSrc, 0, "sync iframe.src blocked before setter");

  const syncEvents = captured.filter((c) => c.kind === "cookie-sync");
  assert.strictEqual(syncEvents.length, 3, "all three cookie-sync attempts emitted");
  assert.strictEqual(hits.filter((h) => h.kind === "cookie-sync").length, 3);
});
