// Hush main-world hooks.
//
// Runs in the page's own JS context at document_start. Because MV3
// main-world scripts have no chrome.runtime.getURL and strict page
// CSPs can block WASM in content scripts, these hooks stay pure JS
// and emit observations via CustomEvent("__hush_call__") to the
// isolated-world content script, which batches them to the Rust/WASM
// service worker where every payload is validated against the typed
// `SignalPayload` enum in `src/types.rs`.

(() => {
  // ---- Shared state ------------------------------------------------------
  const MAX_QUEUE = 2000;
  const q = (window.__hush_stub_q__ = []);

  // Emitted-spoof-kinds dedup. Per-page: mainworld.js runs fresh on
  // every navigation, so the set resets naturally. Fingerprint / API
  // kill-switches emit one FirewallEvent per (kind, page). For
  // `ad-auction` and `cookie-sync` with a URL/script detail, dedup
  // per (kind, detail) up to a per-page cap so the Firewall Log shows
  // the auction script AND each distinct blocked bid / sync URL.
  const hushSpoofEmitted = new Set();
  const MAX_DETAIL_SPOOF_HITS = 40;
  function emitSpoofHit(kind, detail) {
    const k = String(kind);
    const hasDetail = detail != null && String(detail).length > 0;
    const perDetail = hasDetail && (k === "ad-auction" || k === "cookie-sync");
    const dedupKey = perDetail ? k + "::" + String(detail) : k;
    if (hushSpoofEmitted.has(dedupKey)) return;
    if (perDetail && hushSpoofEmitted.size >= MAX_DETAIL_SPOOF_HITS) return;
    hushSpoofEmitted.add(dedupKey);
    try {
      const payload = { kind: k, t: new Date().toISOString() };
      if (hasDetail) payload.detail = String(detail);
      document.dispatchEvent(new CustomEvent("__hush_spoof_hit__", {
        detail: payload
      }));
    } catch (e) { /* ignore. Detached document */ }
  }

  // Check at call time whether the site has opted into spoofing a
  // given kind. Content script writes dataset.hushSpoof = cfg.spoof
  // .join(",") at document_start; reading at call time means the
  // install-time race between content.js and mainworld.js is moot
  // by the time any page script invokes the spoofed API.
  //
  // Uses comma-split exact-match (not substring) so kinds that are
  // prefixes of one another (e.g. a hypothetical "audio" vs
  // "audio-full") don't cross-trigger. Matches the splitting that
  // `datasetFilters` already does for hushNeuter / hushSilence.
  function hasSpoofTag(tag) {
    try {
      const el = document.documentElement;
      const v = el && el.dataset && el.dataset.hushSpoof;
      if (!v) return false;
      const parts = String(v).split(",");
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].trim() === tag) return true;
      }
      return false;
    } catch (e) { return false; }
  }

  // Constant 1x1 transparent PNG used as the bland return value from
  // canvas `toDataURL` / `toBlob` when the `canvas` spoof is active.
  // Fingerprinters rely on subpixel rendering differences across
  // GPUs / drivers to hash a unique value; returning a fixed byte
  // sequence takes that entropy to zero.
  const BLAND_PNG_DATAURL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAA" +
    "DUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const BLAND_PNG_BYTES = (() => {
    try {
      const b64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (e) { return new Uint8Array(0); }
  })();

  // Same dedup shape for neuter + silence. One event per
  // (type, origin, page). Each set is keyed by the matched origin
  // host so different replay vendors on the same page each get a
  // firewall-log row.
  const hushNeuterEmitted = new Set();
  const hushSilenceEmitted = new Set();
  function emitHit(type, origin, match) {
    const set = type === "neuter" ? hushNeuterEmitted : hushSilenceEmitted;
    if (set.has(origin)) return;
    set.add(origin);
    try {
      document.dispatchEvent(new CustomEvent("__hush_" + type + "_hit__", {
        detail: {
          t: new Date().toISOString(),
          origin: String(origin),
          match: String(match || "")
        }
      }));
    } catch (e) { /* ignore */ }
  }

  // Extract the initiating-script host from a V8 stack. Mirrors
  // src/stack.rs::script_origin_from_stack - can't call wasm from
  // mainworld (CSP), so reimplement the ~10 lines here.
  //
  // Hush's own frames are `chrome-extension://<id>/mainworld.js`;
  // they contain neither `http://` nor `https://`, so the anchor
  // search below naturally skips them. No special-case needed.
  function stackOriginHost(stack) {
    if (!Array.isArray(stack)) return "";
    for (let i = 0; i < stack.length; i++) {
      const frame = stack[i];
      if (typeof frame !== "string") continue;
      const http = frame.indexOf("http://");
      const https = frame.indexOf("https://");
      let start = -1;
      if (http >= 0 && https >= 0) start = Math.min(http, https);
      else if (http >= 0) start = http;
      else if (https >= 0) start = https;
      else continue;
      const rest = frame.slice(start);
      let end = rest.length;
      for (let j = 0; j < rest.length; j++) {
        const c = rest.charCodeAt(j);
        if (c === 41 /* ) */ || c === 32 /* space */ || c === 9 /* tab */) {
          end = j;
          break;
        }
      }
      try {
        const u = new URL(rest.slice(0, end));
        return u.host;
      } catch (e) { /* not a URL, keep scanning */ }
    }
    return "";
  }

  // Runtime self-test for the V8 stack-frame format. The parser in
  // stackOriginHost assumes V8 formats frames as
  // `    at name (url:line:col)`. V8 has changed this format before
  // and could again; without checking a real `new Error().stack`,
  // a format change would break attribution silently.
  //
  // We call a named probe function that captures a live
  // `new Error().stack`, verify the live V8 delimiter shape
  // (`at __hushStackProbe (path:L:C)`), substitute a synthetic
  // https:// URL into that live V8 frame, and assert
  // `stackOriginHost` extracts the host. Pure helper exposed on
  // `__hush_mainworld__` so unit tests can exercise failure paths.
  function runStackSelfTest(rawStack) {
    const lines = String(rawStack || "").split("\n");
    const probeLine = lines.find(l => l.indexOf("__hushStackProbe") >= 0);
    if (!probeLine) {
      return {
        reason: "probe function missing from Error().stack",
        rawStack: String(rawStack || "").slice(0, 300)
      };
    }
    const m = /at\s+__hushStackProbe\s+\((.+):\d+:\d+\)/.exec(probeLine);
    if (!m) {
      return {
        reason: "unexpected V8 stack-frame format",
        frame: probeLine
      };
    }
    const derived = probeLine.replace(m[1], "https://hush.selfcheck.invalid/probe.js");
    const got = stackOriginHost([derived]);
    if (got !== "hush.selfcheck.invalid") {
      return {
        reason: "stackOriginHost failed to parse live-derived V8 frame",
        expected: "hush.selfcheck.invalid",
        got,
        frame: derived
      };
    }
    return null;
  }

  // Structural classifiers for header-bidding / OpenRTB ad-auction
  // bid requests and ad-tech cookie-sync endpoints. Pure functions
  // exposed on `__hush_mainworld__` for direct unit testing.
  const AD_BID_PATH_MARKERS = [
    ["/openrtb2/auction", "openrtb-path"],
    ["/openrtb2/amp", "openrtb-path"],
    ["/openrtb2", "openrtb-path"],
    ["/openrtb", "openrtb-path"],
    ["/hb_pbs", "prebid-endpoint"],
    ["/pbs/openrtb", "prebid-endpoint"],
    ["/ut/v3/prebid", "prebid-endpoint"],
    ["/e/dtb/bid", "tam-bid"],
    ["/cygnus", "prebid-endpoint"],
    ["/gampad/ads", "gpt-ad-call"],
    ["/aax2/ap/px", "tam-bid"],
    ["/hb/bid", "prebid-endpoint"],
    ["/adserver/bid", "prebid-endpoint"]
  ];

  function classifyAdBid(url, bodyPreview) {
    if (typeof url === "string" && url.length > 0) {
      const lower = url.toLowerCase();
      for (let i = 0; i < AD_BID_PATH_MARKERS.length; i++) {
        if (lower.indexOf(AD_BID_PATH_MARKERS[i][0]) >= 0) {
          return AD_BID_PATH_MARKERS[i][1];
        }
      }
    }
    if (typeof bodyPreview === "string" && bodyPreview.length >= 16) {
      const hasImp = bodyPreview.indexOf('"imp":[') >= 0
        || bodyPreview.indexOf('"imp": [') >= 0;
      if (hasImp && (
        bodyPreview.indexOf('"tmax"') >= 0
        || bodyPreview.indexOf('"regs"') >= 0
        || bodyPreview.indexOf('"banner"') >= 0
        || bodyPreview.indexOf('"prebid"') >= 0
        || bodyPreview.indexOf('"bidder"') >= 0
        || bodyPreview.indexOf('"cur"') >= 0
      )) {
        return "openrtb-body";
      }
      if (bodyPreview.indexOf('"tags":[') >= 0
          && bodyPreview.indexOf('"ad_units"') >= 0) {
        return "prebid-body";
      }
    }
    return "";
  }

  const COOKIE_SYNC_PATHS = [
    "/cookie_sync",
    "/usersync",
    "/user_sync",
    "/usync",
    "/csync",
    "/sync.php",
    "/setuid",
    "/getuid",
    "/load-cookie",
    "/pixel/sync",
    "/cm?",
    "/ecm?"
  ];
  const COOKIE_SYNC_QUERY_HINTS = [
    "gdpr", "us_privacy", "uid=", "partner=", "redir=", "callback=", "bidder="
  ];

  function isCookieSyncUrl(url) {
    if (typeof url !== "string" || url.length < 12) return false;
    const lower = url.toLowerCase();
    if (lower.indexOf("http://") !== 0 && lower.indexOf("https://") !== 0) {
      return false;
    }
    // Fast-path bailout so normal images/scripts pay minimal cost.
    if (
      lower.indexOf("sync") < 0
      && lower.indexOf("uid") < 0
      && lower.indexOf("cookie") < 0
      && lower.indexOf("/cm?") < 0
      && lower.indexOf("/ecm?") < 0
    ) {
      return false;
    }
    for (let i = 0; i < COOKIE_SYNC_PATHS.length; i++) {
      if (lower.indexOf(COOKIE_SYNC_PATHS[i]) >= 0) return true;
    }
    if (lower.indexOf("/sync") >= 0) {
      const qIdx = lower.indexOf("?");
      if (qIdx >= 0) {
        const qs = lower.slice(qIdx + 1);
        for (let i = 0; i < COOKIE_SYNC_QUERY_HINTS.length; i++) {
          if (qs.indexOf(COOKIE_SYNC_QUERY_HINTS[i]) >= 0) return true;
        }
      }
    }
    return false;
  }

  // Test-reachable surface for unit tests. Pure functions of their
  // arguments; page JS can read them but cannot mutate Hush state.
  try {
    window.__hush_mainworld__ = {
      stackOriginHost,
      runStackSelfTest,
      classifyAdBid,
      isCookieSyncUrl
    };
  } catch (e) {}

  try {
    const liveStack = (function __hushStackProbe() {
      return new Error().stack || "";
    })();
    const failure = runStackSelfTest(liveStack);
    if (failure) {
      const msg = failure.reason + (failure.frame ? " (" + failure.frame + ")" : "");
      console.warn("[Hush] stack-origin self-test FAILED:", failure);
      try { window.__hush_stack_selftest_failed__ = failure; } catch (_) {}
      try {
        document.dispatchEvent(new CustomEvent("__hush_selftest_failed__", {
          detail: { msg }
        }));
      } catch (_) {}
    }
  } catch (e) {
    try { console.warn("[Hush] stack-origin self-test threw:", e); } catch (_) {}
  }

  // Host-anchor pattern match. Deliberately smaller grammar than
  // uBlock's URL filters because our enforcement point is a
  // pre-extracted script-origin HOST, not a URL:
  //
  //   `||host.example.com`  anchor: matches `host.example.com` and
  //                         any subdomain (`a.host.example.com`).
  //   `||host.example.com^` same; trailing `^` accepted as a
  //                         uBlock-compat no-op.
  //   `*` wildcard          zero or more of any character. Works
  //                         across DNS-label boundaries.
  //                         `||*.ads.example.com` matches
  //                         `tracker.ads.example.com`. `*ads*`
  //                         matches any host containing `ads`.
  //   bare pattern          substring match on host.
  //
  // The rest of uBlock's grammar (path matching, `$` options,
  // regex filters, `|` full anchors) is NOT accepted: mainworld
  // can't see the URL path, and the option syntax is
  // request-lifecycle-specific.
  //
  // Returns the raw filter string on match, "" on miss.
  function matchesHostPattern(host, rawFilter) {
    if (!host || !rawFilter) return "";
    const anchored = rawFilter.startsWith("||");
    let f = anchored ? rawFilter.slice(2) : rawFilter;
    if (f.endsWith("^")) f = f.slice(0, -1);
    if (!f) return "";

    // Fast path: literal pattern, no wildcards.
    if (f.indexOf("*") < 0) {
      if (anchored) {
        return (host === f || host.endsWith("." + f)) ? rawFilter : "";
      }
      return host.indexOf(f) >= 0 ? rawFilter : "";
    }

    // Wildcard path: compile a regex. Escape every regex metachar
    // except `*`, then substitute `*` for `.*`.
    const escaped = f
      .replace(/[-/\\^$+?.()|[\]{}]/g, "\\$&")
      .replace(/\*/g, ".*");
    const body = anchored ? `^(?:.+\\.)?${escaped}$` : escaped;
    try {
      return new RegExp(body).test(host) ? rawFilter : "";
    } catch (_e) {
      return "";
    }
  }

  // Expose matchesHostPattern alongside stackOriginHost so the
  // host-pattern regression tests can call it directly. Same
  // no-destructive-access property.
  try {
    if (window.__hush_mainworld__) {
      window.__hush_mainworld__.matchesHostPattern = matchesHostPattern;
    }
  } catch (e) {}

  // Parse the comma-separated dataset attribute into a filter list.
  // Caller filters empty entries so the list is always usable.
  function datasetFilters(name) {
    try {
      const raw = document.documentElement
        && document.documentElement.dataset
        && document.documentElement.dataset[name];
      if (!raw) return [];
      return String(raw).split(",").map(s => s.trim()).filter(Boolean);
    } catch (e) { return []; }
  }

  // Find the first host-anchor pattern in dataset.<attr> that
  // matches the host. Returns "" on no match.
  function findHostMatch(host, attr) {
    if (!host) return "";
    const filters = datasetFilters(attr);
    for (let i = 0; i < filters.length; i++) {
      const m = matchesHostPattern(host, filters[i]);
      if (m) return m;
    }
    return "";
  }

  // Interaction event types the neuter rule denies. Keep aligned
  // with the replay-listener detector's own set so "we detected
  // this signal, we neutralize it" is a 1:1 story.
  const NEUTER_EVENT_TYPES = new Set([
    "mousemove", "mousedown", "mouseup", "click",
    "keydown", "keyup", "keypress", "input",
    "scroll", "wheel",
    "touchmove", "touchstart", "touchend"
  ]);

  // Attention / page-lifecycle event types. Hooked by session-
  // replay vendors, A/B-test frameworks, and "engagement
  // analytics" to measure how long you keep the tab visible,
  // whether you tabbed away, and when you were about to leave.
  // Tracked for detection and neuterable at the same layer as
  // interaction listeners since the enforcement mechanism (deny
  // addEventListener) is identical.
  const ATTENTION_EVENT_TYPES = new Set([
    "visibilitychange", "focus", "blur",
    "pagehide", "pageshow", "beforeunload"
  ]);

  function cap() {
    try {
      const s = new Error().stack || "";
      return s.split("\n").slice(2, 8).map(l => l.trim()).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  function emit(detail) {
    detail.t = new Date().toISOString();
    // Push to the window-exposed queue (capture buffer for the jsdom
    // emit-contract tests, and a debug aid in live pages). Capped so
    // a long-running tab doesn't grow it unboundedly.
    q.push(detail);
    if (q.length > MAX_QUEUE) q.splice(0, q.length - MAX_QUEUE);
    // Dispatch a CustomEvent to the isolated-world content script,
    // which batches observations to the Rust/WASM service worker.
    // `background.rs::handle_js_calls` validates every event against
    // the typed `SignalPayload` enum and logs any schema violation.
    try {
      document.dispatchEvent(new CustomEvent("__hush_call__", { detail }));
    } catch (e) { /* CustomEvent may fail in deeply-strict contexts */ }
  }

  // ---- Main-world prototype hooks at document_start ----------------------

  // fetch
  try {
    const _fetch = window.fetch;
    window.fetch = function hushFetch(input, init) {
      const stack = cap();
      const reqUrl = urlOf(input);
      const reqMethod = (init && init.method) || (input && input.method) || "GET";
      const bodyPrev = previewBody(init && init.body);
      try {
        emit({
          kind: "fetch",
          url: reqUrl,
          method: reqMethod,
          bodyPreview: bodyPrev,
          stack
        });
      } catch (e) {}
      // Ad-auction / cookie-sync detection + kill-switch enforcement.
      try {
        const bidReason = classifyAdBid(reqUrl, bodyPrev);
        if (bidReason) {
          emit({ kind: "ad-bid", url: reqUrl, method: reqMethod, detail: bidReason, stack });
          if (hasSpoofTag("ad-auction")) {
            emitSpoofHit("ad-auction", reqUrl);
            return Promise.resolve(new Response(null, { status: 204 }));
          }
        } else if (isCookieSyncUrl(reqUrl)) {
          emit({ kind: "cookie-sync", url: reqUrl, method: reqMethod, stack });
          if (hasSpoofTag("cookie-sync")) {
            emitSpoofHit("cookie-sync", reqUrl);
            return Promise.resolve(new Response(null, { status: 204 }));
          }
        }
      } catch (e) {}
      // Silence: if the initiating-script origin matches a
      // silence rule, skip the real fetch and fake a 204.
      try {
        const origin = stackOriginHost(stack);
        const match = findHostMatch(origin, "hushSilence");
        if (match) {
          emitHit("silence", origin, match);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
      } catch (e) {}
      const p = _fetch.apply(this, arguments);
      if (p && typeof p.catch === "function") p.catch(() => {});
      return p;
    };
  } catch (e) {}

  // XMLHttpRequest
  try {
    const _open = XMLHttpRequest.prototype.open;
    const _send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function hushXhrOpen(method, url) {
      try { this.__hush_method = method; this.__hush_url = url; } catch (e) {}
      return _open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function hushXhrSend(body) {
      const stack = cap();
      const reqUrl = this.__hush_url || "";
      const reqMethod = this.__hush_method || "";
      const bodyPrev = previewBody(body);
      try {
        emit({
          kind: "xhr",
          url: reqUrl,
          method: reqMethod,
          bodyPreview: bodyPrev,
          stack
        });
      } catch (e) {}
      const fakeXhr204 = (xhr) => {
        setTimeout(() => {
          try {
            Object.defineProperty(xhr, "readyState", { value: 4, configurable: true });
            Object.defineProperty(xhr, "status", { value: 204, configurable: true });
            Object.defineProperty(xhr, "statusText", { value: "No Content", configurable: true });
            Object.defineProperty(xhr, "responseText", { value: "", configurable: true });
            xhr.dispatchEvent(new Event("readystatechange"));
            xhr.dispatchEvent(new Event("load"));
            xhr.dispatchEvent(new Event("loadend"));
          } catch (e) { /* XHR already finalized */ }
        }, 0);
      };
      // Ad-auction / cookie-sync detection + kill-switch enforcement.
      try {
        const bidReason = classifyAdBid(reqUrl, bodyPrev);
        if (bidReason) {
          emit({ kind: "ad-bid", url: reqUrl, method: reqMethod || "POST", detail: bidReason, stack });
          if (hasSpoofTag("ad-auction")) {
            emitSpoofHit("ad-auction", reqUrl);
            fakeXhr204(this);
            return;
          }
        } else if (isCookieSyncUrl(reqUrl)) {
          emit({ kind: "cookie-sync", url: reqUrl, method: reqMethod || "GET", stack });
          if (hasSpoofTag("cookie-sync")) {
            emitSpoofHit("cookie-sync", reqUrl);
            fakeXhr204(this);
            return;
          }
        }
      } catch (e) {}
      // Silence: fake a 204 completion without touching the wire.
      // The readystatechange dispatch mirrors what an HTTP 204
      // response would look like from the page's perspective so
      // callers that poll readyState don't hang.
      try {
        const origin = stackOriginHost(stack);
        const match = findHostMatch(origin, "hushSilence");
        if (match) {
          emitHit("silence", origin, match);
          fakeXhr204(this);
          return;
        }
      } catch (e) {}
      return _send.apply(this, arguments);
    };
  } catch (e) {}

  // navigator.sendBeacon
  try {
    if (navigator.sendBeacon) {
      const _sendBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function hushSendBeacon(url, body) {
        const stack = cap();
        const reqUrl = typeof url === "string" ? url : String(url);
        const bodyPrev = previewBody(body);
        try {
          emit({
            kind: "beacon",
            url: reqUrl,
            bodyPreview: bodyPrev,
            stack
          });
        } catch (e) {}
        try {
          const bidReason = classifyAdBid(reqUrl, bodyPrev);
          if (bidReason) {
            emit({ kind: "ad-bid", url: reqUrl, method: "BEACON", detail: bidReason, stack });
            if (hasSpoofTag("ad-auction")) {
              emitSpoofHit("ad-auction", reqUrl);
              return true;
            }
          } else if (isCookieSyncUrl(reqUrl)) {
            emit({ kind: "cookie-sync", url: reqUrl, method: "BEACON", stack });
            if (hasSpoofTag("cookie-sync")) {
              emitSpoofHit("cookie-sync", reqUrl);
              return true;
            }
          }
        } catch (e) {}
        // Global kill-switch spoof: sendBeacon's literal purpose is
        // page-unload telemetry and has no user-beneficial use.
        // When `spoof: ["sendbeacon"]` is set in Global scope, the
        // API returns `true` (queued) without actually firing the
        // request. Runs before the origin-matched Silence branch so
        // the global toggle wins.
        if (hasSpoofTag("sendbeacon")) {
          emitSpoofHit("sendbeacon");
          return true;
        }
        // Silence: per MDN, sendBeacon returns boolean indicating
        // whether the UA queued the transfer. `true` is the "all
        // good" answer the replay lib expects - we never send,
        // they never know.
        try {
          const origin = stackOriginHost(stack);
          const match = findHostMatch(origin, "hushSilence");
          if (match) {
            emitHit("silence", origin, match);
            return true;
          }
        } catch (e) {}
        return _sendBeacon(url, body);
      };
    }
  } catch (e) {}

  // WebSocket.send
  try {
    const _wsSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function hushWsSend(data) {
      try {
        emit({
          kind: "ws-send",
          url: this.url || "",
          bodyPreview: previewBody(data),
          stack: cap()
        });
      } catch (e) {}
      return _wsSend.apply(this, arguments);
    };
  } catch (e) {}

  // Canvas FP: toDataURL, toBlob.
  //
  // Detection emits a `canvas-fp` observation. Spoof (kind tag
  // `canvas`): when opted in, both return constant bland bytes. A
  // 1x1 transparent PNG. So the fingerprinter's hash is invariant
  // across users. Opt-in per site since legitimate uses (image
  // resize, drawing tools, thumbnail export) would break.
  try {
    const _toDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function hushToDataURL() {
      try { emit({ kind: "canvas-fp", method: "toDataURL", stack: cap() }); } catch (e) {}
      if (hasSpoofTag("canvas")) {
        emitSpoofHit("canvas");
        return BLAND_PNG_DATAURL;
      }
      return _toDataURL.apply(this, arguments);
    };
  } catch (e) {}
  try {
    if (HTMLCanvasElement.prototype.toBlob) {
      const _toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function hushToBlob(cb) {
        try { emit({ kind: "canvas-fp", method: "toBlob", stack: cap() }); } catch (e) {}
        if (hasSpoofTag("canvas")) {
          emitSpoofHit("canvas");
          try {
            const blob = new Blob([BLAND_PNG_BYTES], { type: "image/png" });
            // Spec: callback fires asynchronously.
            Promise.resolve().then(() => {
              try { cb && cb(blob); } catch (e) {}
            });
            return;
          } catch (e) { /* fall through to real toBlob */ }
        }
        return _toBlob.apply(this, arguments);
      };
    }
  } catch (e) {}

  // Canvas 2D getImageData + measureText.
  //
  // getImageData spoof (kind tag `canvas`): return a fresh ImageData
  // of the requested dimensions with all pixels transparent-black.
  // Kills the pixel-hash fingerprint while keeping the API surface
  // intact (instanceof, .data length, .width, .height all correct).
  //
  // measureText spoof (kind tag `font-enum`): return a synthetic
  // TextMetrics-shaped plain object whose fields depend only on
  // text length, not on font. Fingerprinters who compare
  // measureText widths across many font-family strings see the
  // same numbers every time → zero entropy. Note: returned object
  // is not an instanceof TextMetrics; that trade-off is acceptable
  // for opt-in spoof.
  try {
    if (typeof CanvasRenderingContext2D !== "undefined") {
      const _getImageData = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function hushGetImageData(x, y, w, h) {
        try { emit({ kind: "canvas-fp", method: "getImageData", stack: cap() }); } catch (e) {}
        if (hasSpoofTag("canvas")) {
          emitSpoofHit("canvas");
          try {
            const ww = (w | 0) > 0 ? (w | 0) : 1;
            const hh = (h | 0) > 0 ? (h | 0) : 1;
            return new ImageData(ww, hh);
          } catch (e) { /* fall through to real getImageData */ }
        }
        return _getImageData.apply(this, arguments);
      };
      const _measureText = CanvasRenderingContext2D.prototype.measureText;
      CanvasRenderingContext2D.prototype.measureText = function hushMeasureText(text) {
        try {
          emit({
            kind: "font-fp",
            font: this.font || "",
            text: text ? String(text).slice(0, 20) : "",
            stack: cap()
          });
        } catch (e) {}
        if (hasSpoofTag("font-enum")) {
          emitSpoofHit("font-enum");
          const chars = text == null ? 0 : String(text).length;
          const width = chars * 8;
          return {
            width: width,
            actualBoundingBoxLeft: 0,
            actualBoundingBoxRight: width,
            actualBoundingBoxAscent: 10,
            actualBoundingBoxDescent: 2,
            fontBoundingBoxAscent: 12,
            fontBoundingBoxDescent: 3,
            emHeightAscent: 12,
            emHeightDescent: 3,
            hangingBaseline: 9,
            alphabeticBaseline: 0,
            ideographicBaseline: -3
          };
        }
        return _measureText.apply(this, arguments);
      };
    }
  } catch (e) {}

  // WebGL / WebGL2 getParameter (stub now; Rust re-patches)
  //
  // The wrapper does two things:
  //   1. emit a webgl-fp observation for the detector
  //   2. if the site's `spoof` config includes "webgl-unmasked", return
  //      bland identical-across-users strings for UNMASKED_VENDOR_WEBGL
  //      (37445) and UNMASKED_RENDERER_WEBGL (37446) instead of the real
  //      GPU identity. Every other param passes through unchanged, so
  //      legitimate rendering code (size limits, extension queries, etc.)
  //      keeps working.
  //
  // Spoof opt-in is communicated from the isolated-world content script
  // via `document.documentElement.dataset.hushSpoof` (comma-separated
  // kind tags). Read at call time, not install time, so the inherent
  // race between content.js and mainworld.js at document_start is moot
  // by the time any page script invokes WebGL.
  const wrapGLStub = (proto) => {
    if (!proto || !proto.getParameter) return;
    const origFn = proto.getParameter;
    proto.getParameter = function hushGLGetParameter(param) {
      try {
        emit({
          kind: "webgl-fp",
          param: String(param),
          hotParam: param === 37445 || param === 37446,
          stack: cap()
        });
      } catch (e) {}
      if ((param === 37445 || param === 37446) && hasSpoofTag("webgl-unmasked")) {
        emitSpoofHit("webgl-unmasked");
        return param === 37445 ? "Google Inc." : "ANGLE (Generic)";
      }
      return origFn.apply(this, arguments);
    };
  };
  try { if (typeof WebGLRenderingContext !== "undefined") wrapGLStub(WebGLRenderingContext.prototype); } catch (e) {}
  try { if (typeof WebGL2RenderingContext !== "undefined") wrapGLStub(WebGL2RenderingContext.prototype); } catch (e) {}

  // OfflineAudioContext constructor (stays JS-only - constructor
  // replacement pattern).
  //
  // Detection: emit `audio-fp` observation on construction. Spoof
  // (kind tag `audio`): when opted in, `startRendering` resolves to
  // a silent AudioBuffer of the requested dimensions instead of the
  // real rendered waveform. Audio fingerprinters rely on tiny
  // floating-point divergences across platforms when rendering a
  // known graph (oscillator → compressor → destination); returning
  // silence zeroes that entropy.
  try {
    if (typeof OfflineAudioContext !== "undefined") {
      const OrigOAC = OfflineAudioContext;
      const HushOAC = function hushOAC() {
        try { emit({ kind: "audio-fp", method: "OfflineAudioContext", stack: cap() }); } catch (e) {}
        return Reflect.construct(OrigOAC, arguments, HushOAC);
      };
      HushOAC.prototype = OrigOAC.prototype;
      HushOAC.prototype.constructor = HushOAC;
      window.OfflineAudioContext = HushOAC;

      const _startRendering = OrigOAC.prototype.startRendering;
      if (_startRendering) {
        OrigOAC.prototype.startRendering = function hushStartRendering() {
          if (hasSpoofTag("audio")) {
            emitSpoofHit("audio");
            try {
              const silent = this.createBuffer(
                this.numberOfChannels,
                this.length,
                this.sampleRate
              );
              return Promise.resolve(silent);
            } catch (e) { /* fall through to real render */ }
          }
          return _startRendering.apply(this, arguments);
        };
      }
    }
  } catch (e) {}

  // Tier 3 navigator/screen property fingerprint detection.
  //
  // Fingerprinters read many `navigator` / `screen` property
  // accessors in rapid succession; the combination uniquely
  // identifies 90%+ of browsers. Brave farbles the values (so
  // they're safe) but silently. The user never learns which
  // sites attempted to fingerprint them. Hush's value here is
  // the transparency layer: detect the reads, surface the
  // attempt, propose a block rule.
  //
  // Properties list is surgical. Layout-noisy accessors that
  // responsive-design code reads constantly (innerWidth /
  // innerHeight / devicePixelRatio / screen.width /
  // screen.height) are deliberately omitted. What stays is
  // fingerprint-signal-dominant (hardware concurrency, memory
  // bucket, plugins list, webdriver flag, etc).
  //
  // Implementation: replace the accessor's getter with a
  // wrapping getter that emits an observation then forwards
  // to the original. Preserves `this` with `.call(this)`.
  // Pulls the original descriptor with
  // `Object.getOwnPropertyDescriptor(proto, prop)`; skips
  // silently when the property isn't an accessor (some
  // properties are instance-level on Chromium; if the getter
  // isn't on the prototype we can't wrap it here without
  // heavy-weight per-instance patching).
  function wrapPropertyGetter(proto, propName, protoName) {
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, propName);
      if (!desc || typeof desc.get !== "function") return;
      const origGetter = desc.get;
      Object.defineProperty(proto, propName, {
        configurable: desc.configurable,
        enumerable: desc.enumerable,
        get: function hushNavFpGetter() {
          try {
            emit({
              kind: "nav-fp",
              param: `${protoName}.${propName}`,
              stack: cap()
            });
          } catch (e) {}
          return origGetter.call(this);
        }
      });
    } catch (e) {}
  }
  try {
    if (typeof Navigator !== "undefined" && Navigator.prototype) {
      const navProps = [
        "userAgent", "platform", "language", "languages",
        "hardwareConcurrency", "deviceMemory", "maxTouchPoints",
        "cookieEnabled", "doNotTrack", "plugins", "mimeTypes",
        "vendor", "webdriver", "connection", "onLine"
      ];
      for (const p of navProps) {
        wrapPropertyGetter(Navigator.prototype, p, "Navigator");
      }
    }
  } catch (e) {}
  try {
    if (typeof Screen !== "undefined" && Screen.prototype) {
      // Skip width/height/availWidth/availHeight. Legit
      // layout code reads these. Keep the bits-per-channel
      // accessors which are pure fingerprint entropy.
      const screenProps = ["colorDepth", "pixelDepth"];
      for (const p of screenProps) {
        wrapPropertyGetter(Screen.prototype, p, "Screen");
      }
    }
  } catch (e) {}

  // Clipboard API (navigator.clipboard.readText / writeText).
  //
  // readText() is gesture-gated by Chrome but sites probe for it
  // and wrap paste events to sniff clipboard content for coupon
  // codes, competitor URLs, and tracking parameters. Any script
  // that calls readText() is high-signal. Legit uses are rare
  // and almost always initiated by a very explicit user action
  // (paste button on a password manager, clipboard inspector in
  // a dev tool). Emit a `clipboard-fp` observation so the
  // detector can surface a block suggestion for the script
  // origin.
  //
  // writeText() is NOT hooked here. Sites use it for "copy link"
  // buttons routinely; flagging those would drown the user in
  // false positives. If a concrete writeText abuse pattern turns
  // up (e.g. copy-hijack injecting tracking params), add a
  // separate detector with a more specific heuristic.
  try {
    if (typeof Clipboard !== "undefined" && Clipboard.prototype
        && typeof Clipboard.prototype.readText === "function") {
      const _readText = Clipboard.prototype.readText;
      Clipboard.prototype.readText = function hushReadText() {
        try {
          emit({
            kind: "clipboard-fp",
            method: "readText",
            stack: cap()
          });
        } catch (e) {}
        // Global kill-switch spoof: any page-script call to
        // clipboard.readText is a paste-sniff or coupon-tracking
        // probe. When `spoof: ["clipboard-read"]` is active,
        // reject synthetically with the exact NotAllowedError the
        // browser raises when the user denies the permission
        // prompt. Sites that handle that denial gracefully keep
        // working; sites that chain on a successful read break
        // silently, which is the right outcome.
        if (hasSpoofTag("clipboard-read")) {
          emitSpoofHit("clipboard-read");
          return Promise.reject(new DOMException(
            "Read permission denied.",
            "NotAllowedError"
          ));
        }
        return _readText.apply(this, arguments);
      };
    }
  } catch (e) {}

  // New-Web-API hardware device probes
  // (Bluetooth / USB / HID / Serial).
  //
  // These APIs are user-gesture-gated and surface a native
  // permission prompt, so merely calling them doesn't automatically
  // give the site anything. But the call itself is a fingerprint
  // vector: the site learns whether the browser implements the
  // API, which OS / Chrome channel the user is on, and in the case
  // of successful requests, the distinct device list (another
  // entropy signal).
  //
  // Legitimate uses are rare and tend to be obvious dev-tool /
  // industrial / maker-space contexts where the user explicitly
  // clicks a "connect" button. On a random web page a
  // `requestDevice` call is high-signal suspicious. Brave doesn't
  // hook any of these APIs; a Hush block suggestion catches the
  // gap.
  //
  // Implementation: one wrapper factory, applied to each
  // prototype's entry point. Emits `new-api-probe` with the
  // constructor-qualified method name so the detector can tell
  // Bluetooth from USB in the firewall log.
  // Spoof kinds matching each device API. Kept as per-API toggles
  // (not one bucket) so a maker-space user who actually uses
  // Bluetooth can leave that on while still killing USB/HID/Serial
  // probes from random sites.
  function wrapDeviceApi(proto, methodName, tag, spoofKind) {
    try {
      if (proto && typeof proto[methodName] === "function") {
        const _orig = proto[methodName];
        proto[methodName] = function hushDeviceApi() {
          try {
            emit({
              kind: "new-api-probe",
              method: tag,
              stack: cap()
            });
          } catch (e) {}
          // Global kill-switch spoof: reject with the same
          // NotFoundError the browser raises when the user
          // cancels the device-picker. Spec-compliant denial
          // path; sites that probe-and-expect-decline still work.
          if (hasSpoofTag(spoofKind)) {
            emitSpoofHit(spoofKind);
            return Promise.reject(new DOMException(
              "User cancelled the requestDevice() chooser.",
              "NotFoundError"
            ));
          }
          return _orig.apply(this, arguments);
        };
      }
    } catch (e) {}
  }
  try {
    if (typeof Bluetooth !== "undefined") {
      wrapDeviceApi(Bluetooth.prototype, "requestDevice", "Bluetooth.requestDevice", "bluetooth");
    }
  } catch (e) {}
  try {
    if (typeof USB !== "undefined") {
      wrapDeviceApi(USB.prototype, "requestDevice", "USB.requestDevice", "usb");
    }
  } catch (e) {}
  try {
    if (typeof HID !== "undefined") {
      wrapDeviceApi(HID.prototype, "requestDevice", "HID.requestDevice", "hid");
    }
  } catch (e) {}
  try {
    if (typeof Serial !== "undefined") {
      wrapDeviceApi(Serial.prototype, "requestPort", "Serial.requestPort", "serial");
    }
  } catch (e) {}

  // addEventListener density (stays JS-only - needs `this === document` filter)
  try {
    const _addEventListener = EventTarget.prototype.addEventListener;
    const REPLAY_EVENT_TYPES = new Set([
      "mousemove", "mousedown", "mouseup", "click",
      "keydown", "keyup", "keypress", "input",
      "scroll", "touchmove", "touchstart", "touchend"
    ]);
    EventTarget.prototype.addEventListener = function hushAddEventListener(type) {
      const typeIsString = typeof type === "string";
      const typeIsInteraction = typeIsString
        && (REPLAY_EVENT_TYPES.has(type) || NEUTER_EVENT_TYPES.has(type));
      const typeIsAttention = typeIsString && ATTENTION_EVENT_TYPES.has(type);
      const typeIsTracked = typeIsInteraction || typeIsAttention;
      let stack = null;
      try {
        if (typeIsTracked) {
          const onDocLike = (this === document || this === window ||
                             (typeof document !== "undefined" && this === document.body));
          if (onDocLike) {
            stack = cap();
            emit({ kind: "listener-added", eventType: type, stack });
          }
        }
      } catch (e) {}
      // Neuter: deny listener registrations from matching script
      // origins. Runs before the real addEventListener so the
      // listener never binds. No CPU burn, no capture, no exfil.
      // Applies to both interaction events (session-replay capture
      // surface) and attention events (engagement analytics /
      // session-replay dwell-time signals).
      try {
        const typeIsNeuterable = typeIsString
          && (NEUTER_EVENT_TYPES.has(type) || ATTENTION_EVENT_TYPES.has(type));
        if (typeIsNeuterable) {
          if (!stack) stack = cap();
          const origin = stackOriginHost(stack);
          const match = findHostMatch(origin, "hushNeuter");
          if (match) {
            emitHit("neuter", origin, match);
            return undefined;
          }
        }
      } catch (e) {}
      return _addEventListener.apply(this, arguments);
    };
  } catch (e) {}

  // Canvas 2D draw ops with visibility sampling (stays JS-only - per-canvas throttle)
  try {
    if (typeof CanvasRenderingContext2D !== "undefined") {
      const _perfNow = (typeof performance !== "undefined" && performance.now)
        ? performance.now.bind(performance)
        : Date.now.bind(Date);
      const lastVisCheck = new WeakMap();
      function canvasVisible(canvas) {
        if (!canvas || !canvas.getBoundingClientRect) return true;
        try {
          const rect = canvas.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) return false;
          const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
          if (rect.right < 0 || rect.bottom < 0 || rect.left > vw || rect.top > vh) return false;
          const cs = window.getComputedStyle ? window.getComputedStyle(canvas) : null;
          if (cs) {
            if (cs.display === "none") return false;
            if (cs.visibility === "hidden") return false;
            if (parseFloat(cs.opacity) === 0) return false;
          }
          return true;
        } catch (e) { return true; }
      }
      function canvasDescriptor(canvas) {
        if (!canvas) return "";
        try {
          const id = canvas.id ? "#" + canvas.id : "";
          let cls = "";
          if (typeof canvas.className === "string") {
            cls = canvas.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".");
          }
          return "canvas" + id + (cls ? "." + cls : "");
        } catch (e) { return "canvas"; }
      }
      const DRAW_OPS = ["fillRect", "strokeRect", "clearRect", "drawImage", "fill", "stroke", "putImageData"];
      for (const op of DRAW_OPS) {
        const origFn = CanvasRenderingContext2D.prototype[op];
        if (typeof origFn !== "function") continue;
        CanvasRenderingContext2D.prototype[op] = function hushCanvasDraw() {
          try {
            const canvas = this && this.canvas;
            if (canvas) {
              const now = _perfNow();
              const last = lastVisCheck.get(canvas) || 0;
              if (now - last >= 100) {
                lastVisCheck.set(canvas, now);
                emit({
                  kind: "canvas-draw",
                  op,
                  visible: canvasVisible(canvas),
                  canvasSel: canvasDescriptor(canvas),
                  stack: cap()
                });
              }
            }
          } catch (e) {}
          return origFn.apply(this, arguments);
        };
      }
    }
  } catch (e) {}

  // Cookie-sync pixel & iframe src interception. Prebid's userSync
  // module fires cookie syncs primarily via 1x1 Image pixels and
  // hidden iframes (`new Image().src = ...`, `iframe.src = ...`).
  function wrapSyncSrcSetter(proto, tagName) {
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, "src");
      if (!desc || typeof desc.set !== "function") return;
      const origSet = desc.set;
      Object.defineProperty(proto, "src", {
        configurable: desc.configurable,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function hushSyncSrcSetter(val) {
          const s = val == null ? "" : String(val);
          if (isCookieSyncUrl(s)) {
            try {
              emit({ kind: "cookie-sync", url: s, method: tagName, stack: cap() });
            } catch (e) {}
            if (hasSpoofTag("cookie-sync")) {
              emitSpoofHit("cookie-sync", s);
              return;
            }
          }
          return origSet.call(this, val);
        }
      });
    } catch (e) {}
  }
  try { if (typeof HTMLImageElement !== "undefined") wrapSyncSrcSetter(HTMLImageElement.prototype, "img"); } catch (e) {}
  try { if (typeof HTMLIFrameElement !== "undefined") wrapSyncSrcSetter(HTMLIFrameElement.prototype, "iframe"); } catch (e) {}
  try {
    if (typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.setAttribute === "function") {
      const _setAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function hushSetAttribute(name, value) {
        if (typeof name === "string" && name.toLowerCase() === "src") {
          const tag = this && this.tagName ? String(this.tagName).toLowerCase() : "";
          if (tag === "img" || tag === "iframe") {
            const s = value == null ? "" : String(value);
            if (isCookieSyncUrl(s)) {
              try {
                emit({ kind: "cookie-sync", url: s, method: tag, stack: cap() });
              } catch (e) {}
              if (hasSpoofTag("cookie-sync")) {
                emitSpoofHit("cookie-sync", s);
                return;
              }
            }
          }
        }
        return _setAttribute.apply(this, arguments);
      };
    }
  } catch (e) {}

  // Ad-auction framework poll + proactive neutralization. Catches
  // Prebid.js (including publisher-renamed instances in `_pbjsGlobals`),
  // Amazon TAM, GPT, OpenWrap, and self-hosted auction scripts.
  const AUCTION_GLOBALS = [
    ["pbjs", "Prebid.js"],
    ["pbjsChunk", "Prebid.js"],
    ["owpbjs", "PubMatic OpenWrap"],
    ["apstag", "Amazon TAM"],
    ["googletag", "Google Publisher Tag"],
    ["htlbid", "HTL Bid"],
    ["adthrive", "Raptive/AdThrive"],
    ["mediavine", "Mediavine"],
    ["freestar", "Freestar"]
  ];
  const AUCTION_SCRIPT_HINTS = [
    "/prebid", "prebid.js", "prebid.min.js", "pbjs",
    "apstag.js", "gpt.js", "openwrap", "header-bidding", "htlbid"
  ];

  function findAuctionScriptUrls() {
    const out = [];
    try {
      if (!document || typeof document.querySelectorAll !== "function") return out;
      const scripts = document.querySelectorAll("script[src]");
      for (let i = 0; i < scripts.length; i++) {
        const src = scripts[i].src || (scripts[i].getAttribute && scripts[i].getAttribute("src")) || "";
        if (!src) continue;
        const lower = src.toLowerCase();
        for (let j = 0; j < AUCTION_SCRIPT_HINTS.length; j++) {
          if (lower.indexOf(AUCTION_SCRIPT_HINTS[j]) >= 0) {
            out.push(src);
            break;
          }
        }
      }
    } catch (e) {}
    return out;
  }

  function neutralizePrebidInstance(inst, label) {
    if (!inst || typeof inst !== "object") return;
    try {
      if (typeof inst.requestBids === "function" && !inst.requestBids.__hush_wrapped) {
        const wrapped = function hushNoopRequestBids(opts) {
          emitSpoofHit("ad-auction", label + ".requestBids");
          try {
            if (opts && typeof opts.bidsBackHandler === "function") {
              setTimeout(() => { try { opts.bidsBackHandler({}); } catch (_) {} }, 0);
            }
          } catch (_) {}
        };
        wrapped.__hush_wrapped = true;
        inst.requestBids = wrapped;
      }
      if (typeof inst.triggerUserSyncs === "function" && !inst.triggerUserSyncs.__hush_wrapped) {
        const wrappedSync = function hushNoopTriggerUserSyncs() {
          emitSpoofHit("cookie-sync", label + ".triggerUserSyncs");
        };
        wrappedSync.__hush_wrapped = true;
        inst.triggerUserSyncs = wrappedSync;
      }
    } catch (e) {}
  }

  function pollAuctionGlobals() {
    const found = [];
    const seenKeys = new Set();
    const scriptUrls = findAuctionScriptUrls();
    const firstScript = scriptUrls.length ? scriptUrls[0] : null;

    // 1. Prebid's own registry of global names (catches renamed/self-hosted builds).
    try {
      if (Array.isArray(window._pbjsGlobals)) {
        for (const name of window._pbjsGlobals) {
          if (typeof name === "string" && name && !seenKeys.has(name)) {
            seenKeys.add(name);
            const entry = { key: name, vendor: "Prebid.js" };
            if (firstScript) entry.scriptUrl = firstScript;
            found.push(entry);
            if (hasSpoofTag("ad-auction")) {
              neutralizePrebidInstance(window[name], "window." + name);
            }
          }
        }
      }
    } catch (e) {}

    // 2. Known auction globals.
    for (const [key, vendor] of AUCTION_GLOBALS) {
      if (seenKeys.has(key)) continue;
      try {
        const v = window[key];
        if (typeof v !== "undefined" && v !== null) {
          seenKeys.add(key);
          const entry = { key, vendor };
          if (firstScript) entry.scriptUrl = firstScript;
          found.push(entry);
          if (hasSpoofTag("ad-auction")) {
            if (vendor === "Prebid.js" || vendor === "PubMatic OpenWrap") {
              neutralizePrebidInstance(v, "window." + key);
            } else if (key === "apstag" && typeof v.fetchBids === "function" && !v.fetchBids.__hush_wrapped) {
              const wrappedTam = function hushNoopFetchBids(_cfg, cb) {
                emitSpoofHit("ad-auction", "window.apstag.fetchBids");
                if (typeof cb === "function") {
                  setTimeout(() => { try { cb([]); } catch (_) {} }, 0);
                }
              };
              wrappedTam.__hush_wrapped = true;
              v.fetchBids = wrappedTam;
            }
          }
        }
      } catch (e) {}
    }

    // 3. Any auction <script src> not yet attached to a global.
    for (const sUrl of scriptUrls) {
      if (!found.some(f => f.scriptUrl === sUrl)) {
        found.push({ key: "script", vendor: "Ad Auction Script", scriptUrl: sUrl });
      }
    }

    if (found.length) {
      try { emit({ kind: "auction-global", frameworks: found }); } catch (e) {}
      if (hasSpoofTag("ad-auction")) {
        for (const f of found) {
          const label = f.scriptUrl || ("auction:" + f.vendor + " (window." + f.key + ")");
          emitSpoofHit("ad-auction", label);
        }
      }
    }
  }
  try {
    if (window.__hush_mainworld__) {
      window.__hush_mainworld__.pollAuctionGlobals = pollAuctionGlobals;
    }
  } catch (e) {}

  // Replay-global poll (stays JS - no prototype hook, just a poll).
  const REPLAY_GLOBALS = [
    ["_hjSettings", "Hotjar"], ["_hjid", "Hotjar"], ["hj", "Hotjar"],
    ["FS", "FullStory"], ["_fs_debug", "FullStory"],
    ["clarity", "Microsoft Clarity"],
    ["LogRocket", "LogRocket"], ["_lr_loaded", "LogRocket"],
    ["smartlook", "Smartlook"],
    ["mouseflow", "Mouseflow"],
    ["__posthog", "PostHog"]
  ];
  function pollReplayGlobals() {
    const found = [];
    for (const [key, vendor] of REPLAY_GLOBALS) {
      try {
        const v = window[key];
        if (typeof v !== "undefined" && v !== null) found.push({ key, vendor });
      } catch (e) {}
    }
    if (found.length) {
      try { emit({ kind: "replay-global", vendors: found }); } catch (e) {}
    }
  }
  try {
    const scheduleReplayCheck = () => {
      setTimeout(pollReplayGlobals, 2000);
      setTimeout(pollReplayGlobals, 8000);
      setTimeout(pollAuctionGlobals, 2000);
      setTimeout(pollAuctionGlobals, 8000);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", scheduleReplayCheck, { once: true });
    } else {
      scheduleReplayCheck();
    }
  } catch (e) {}

  // ---- Helpers -----------------------------------------------------------

  function urlOf(input) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    try { return String(input); } catch (e) { return ""; }
  }

  function previewBody(body) {
    if (body == null) return null;
    try {
      if (typeof body === "string") return body.slice(0, 500);
      if (typeof FormData !== "undefined" && body instanceof FormData) {
        const fields = [];
        for (const [k] of body) fields.push(k);
        return "FormData(fields=[" + fields.slice(0, 20).join(",") + "])";
      }
      if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body.toString().slice(0, 500);
      if (typeof Blob !== "undefined" && body instanceof Blob) return "Blob(type=" + (body.type || "?") + ", size=" + body.size + ")";
      if (typeof ArrayBuffer !== "undefined" && body instanceof ArrayBuffer) return "ArrayBuffer(bytes=" + body.byteLength + ")";
      if (ArrayBuffer.isView && ArrayBuffer.isView(body)) return body.constructor.name + "(bytes=" + body.byteLength + ")";
      return String(body).slice(0, 500);
    } catch (e) { return "(unreadable body)"; }
  }

  // Main-world WASM load is intentionally absent: content_scripts with
  // world: "MAIN" do not have access to chrome.runtime.getURL. These
  // hooks dispatch `__hush_call__` CustomEvents to `content.js`, which
  // relays batches to the Rust/WASM service worker (`background.rs`),
  // where every observation is validated against `SignalPayload`.
})();
