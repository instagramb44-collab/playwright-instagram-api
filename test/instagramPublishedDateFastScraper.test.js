const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createInstagramPublishedDateFastScraper,
  closePublishedDateFastBrowserSession,
  normalizeFastTimestamp,
  findExactReelFastTimestamps,
  summarizeFastSessionState,
  summarizeGraphqlRequest,
  summarizeFastRequest
} = require("../services/instagramPublishedDateFastScraper");

function createHarness({ payload, fallbackPayload, simulateGrid = false, rawResponseText, responseUrl = "https://www.instagram.com/graphql/query/", contentType = "application/json", storageState = { cookies: [] }, responseStatus = 200, navigationError, lateResponseAfterCapture = false } = {}) {
  const calls = { launched: 0, contextClosed: 0, browserClosed: 0, released: 0, lateBodyReads: 0 };
  let currentUrl = "https://www.instagram.com/reel/Target123/";
  let responseHandler;
  let pageClosed = false;

  const emitPayload = (value, rawText) => {
    if (!responseHandler) return;
    responseHandler({
      url: () => responseUrl,
      headers: () => ({ "content-type": contentType }),
      allHeaders: async () => ({ "content-type": contentType }),
      text: async () => rawText ?? JSON.stringify(value),
      status: () => 200,
      request: () => ({ resourceType: () => "xhr" })
    });
  };

  const page = {
    route: async () => {},
    on: (event, handler) => {
      if (event === "response") responseHandler = handler;
    },
    off: (event, handler) => {
      if (event === "response" && responseHandler === handler) responseHandler = null;
    },
    goto: async url => {
      if (navigationError) throw navigationError;
      currentUrl = url || currentUrl;
      if ((payload || rawResponseText) && responseHandler && !String(url || "").includes("/creator")) {
        emitPayload(payload, rawResponseText);
      }
      return { status: () => responseStatus };
    },
    waitForTimeout: async () => {
      if (lateResponseAfterCapture) {
        setImmediate(() => {
          responseHandler?.({
            url: () => "https://www.instagram.com/graphql/query/",
            headers: () => ({ "content-type": "application/json" }),
            text: async () => {
              calls.lateBodyReads += 1;
              if (pageClosed) throw new Error("response body read after page close");
              return JSON.stringify({ data: { media: [{ code: "Target123", taken_at: 1796725800 }] } });
            }
          });
        });
      }
    },
    url: () => currentUrl,
    locator: selector => {
      const locator = {
        first: () => locator,
        waitFor: async () => {
          if (simulateGrid && String(selector).includes('/reel/Target123/')) return;
          throw new Error("locator not visible");
        },
        click: async () => {
          if (simulateGrid && String(selector).includes('/reel/Target123/')) {
            currentUrl = "https://www.instagram.com/reel/Target123/";
            emitPayload(fallbackPayload);
            return;
          }
          throw new Error("unexpected locator click");
        },
        count: async () => simulateGrid && String(selector).includes('/reel/Target123/') ? 1 : 0,
        isVisible: async () => simulateGrid && String(selector).includes('/reel/Target123/'),
        boundingBox: async () => null
      };
      return locator;
    },
    mouse: { click: async () => {} },
    evaluate: async () => ({
      title: "Instagram",
      readyState: "complete",
      bodyTextLength: 0,
      loginOrChallengeVisible: false,
      loginFormVisible: false,
      videoElementCount: 0,
      timeElementCount: 0
    }),
    close: async () => { pageClosed = true; }
  };

  const browser = {
    isConnected: () => true,
    newContext: async () => ({
      newPage: async () => page,
      close: async () => { calls.contextClosed += 1; }
    }),
    close: async () => { calls.browserClosed += 1; }
  };

  const scraper = createInstagramPublishedDateFastScraper({
    chromium: {
      launch: async () => {
        calls.launched += 1;
        return browser;
      }
    },
    loadStorageState: async () => storageState,
    acquireBrowserSlot: () => () => { calls.released += 1; },
    now: () => Date.parse("2026-12-13T00:00:00.000Z")
  });

  return { scraper, calls, cleanup: () => closePublishedDateFastBrowserSession() };
}

test("extracts a timestamp from the exact Reel object in a network response", async () => {
  const { scraper, cleanup } = createHarness({
    payload: {
      data: {
        media: [
          { code: "Other123", taken_at: 1790000000 },
          { code: "Target123", taken_at: 1796725800 }
        ]
      }
    }
  });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/"
  );
  await cleanup();

  assert.equal(result.status, "completed");
  assert.equal(result.publishedDate, "2026-12-08T10:30:00.000Z");
  assert.equal(result.extractionSource, "FAST");
});

test("parses wrapped JSON from Instagram endpoints without known GraphQL or Reel path keywords", async () => {
  const payload = { data: { media: [{ code: "Target123", taken_at: 1796725800 }] } };
  const { scraper, cleanup } = createHarness({
    responseUrl: "https://www.instagram.com/api/some-new-endpoint/",
    rawResponseText: "for (;;);" + JSON.stringify(payload)
  });

  const result = await scraper("user-1", "https://www.instagram.com/reel/Target123/");
  await cleanup();

  assert.equal(result.status, "completed");
  assert.equal(result.publishedDate, "2026-12-08T10:30:00.000Z");
});
test("summarizes parsed response structure without exposing field values", () => {
  const { summarizeFastPayloadShape } = require("../services/instagramPublishedDateFastScraper");
  const summary = summarizeFastPayloadShape({
    data: { items: [{ id: "private-id", code: "Target123", taken_at: 1796725800 }] }
  }, "Target123");
  assert.equal(summary.targetShortcodePresent, true);
  assert.deepEqual(summary.shortcodeFieldPaths, ["$.data.items[0].code"]);
  assert.deepEqual(summary.timestampFieldPaths, [{ path: "$.data.items[0].taken_at", valueType: "number" }]);
  assert.equal(JSON.stringify(summary).includes("private-id"), false);
  assert.equal(JSON.stringify(summary).includes("1796725800"), false);
});
test("does not use a timestamp belonging to another Reel", async () => {
  const { scraper, cleanup } = createHarness({
    payload: {
      data: {
        media: [{ code: "Other123", taken_at: 1796725800 }]
      }
    }
  });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/"
  );
  await cleanup();

  assert.equal(result.status, "unavailable");
  assert.equal(result.publishedDate, null);
});

test("requires the authenticated user's saved Instagram session", async () => {
  const { scraper, calls, cleanup } = createHarness({ storageState: null });

  await assert.rejects(
    () => scraper("user-1", "https://www.instagram.com/reel/Target123/"),
    { status: 409, code: "INSTAGRAM_NOT_CONNECTED" }
  );
  await cleanup();

  assert.equal(calls.launched, 0);
});

test("rejects invalid Reel URLs before launching Chromium", async () => {
  const { scraper, calls, cleanup } = createHarness();

  await assert.rejects(
    () => scraper("user-1", "https://example.com/reel/Target123/"),
    { status: 400, code: "INVALID_REEL_URL" }
  );
  await cleanup();

  assert.equal(calls.launched, 0);
});

test("releases the browser session after a navigation timeout", async () => {
  const { scraper, calls, cleanup } = createHarness({
    navigationError: Object.assign(new Error("timed out"), { name: "TimeoutError" })
  });

  await assert.rejects(
    () => scraper("user-1", "https://www.instagram.com/reel/Target123/"),
    { status: 504, code: "INSTAGRAM_TIMEOUT" }
  );
  await cleanup();

  assert.equal(calls.contextClosed, 1);
  assert.equal(calls.browserClosed, 1);
  assert.equal(calls.released, 1);
});


test("accepts text/plain Instagram JSON and the additional timestamp fields used by local Fast", async () => {
  const { scraper, cleanup } = createHarness({
    contentType: "text/plain; charset=utf-8",
    payload: {
      data: {
        media: [{
          code: "Target123",
          published_at: "2026-12-08T10:30:00.000Z",
          padding: "x".repeat(1600000)
        }]
      }
    }
  });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/"
  );
  await cleanup();

  assert.equal(result.status, "completed");
  assert.equal(result.publishedDate, "2026-12-08T10:30:00.000Z");
  assert.equal(result.extractionSource, "FAST");
});


test("normalizes Unix timestamp strings as seconds instead of parsing them as date text", () => {
  assert.equal(
    normalizeFastTimestamp("1796725800"),
    "2026-12-08T10:30:00.000Z"
  );
});

test("normalizes Unix timestamp strings in milliseconds", () => {
  assert.equal(
    normalizeFastTimestamp("1796725800000"),
    "2026-12-08T10:30:00.000Z"
  );
});

test("normalizes ISO timestamp strings", () => {
  assert.equal(
    normalizeFastTimestamp("2026-12-08T10:30:00.000Z"),
    "2026-12-08T10:30:00.000Z"
  );
});

test("finds the exact shortcode across every timestamp field used by local Fast", () => {
  const fields = [
    "taken_at_timestamp",
    "taken_at",
    "published_at",
    "date_published",
    "upload_date",
    "created_at"
  ];
  for (const field of fields) {
    const matches = findExactReelFastTimestamps(
      { data: { media: [{ code: "Target123", [field]: "1796725800" }] } },
      "Target123"
    );
    assert.deepEqual(matches, [{
      field,
      publishedAt: "2026-12-08T10:30:00.000Z"
    }]);
  }
});

test("matches an exact Reel object nested deeper than the former recursion limit", () => {
  let payload = { code: "Target123", taken_at: 1796725800 };
  for (let index = 0; index < 40; index += 1) payload = { nested: payload };

  assert.deepEqual(
    findExactReelFastTimestamps(payload, "Target123"),
    [{ field: "taken_at", publishedAt: "2026-12-08T10:30:00.000Z" }]
  );
});

test("searches arrays beyond the former 2,000-item limit", () => {
  const media = Array.from({ length: 2001 }, (_, index) => ({
    code: `Other${index}`,
    taken_at: 1790000000
  }));
  media.push({ code: "Target123", taken_at: 1796725800 });

  assert.deepEqual(
    findExactReelFastTimestamps({ data: { media } }, "Target123"),
    [{ field: "taken_at", publishedAt: "2026-12-08T10:30:00.000Z" }]
  );
});


test("detaches response capture before page closure so late events cannot start unawaited body reads", async () => {
  const { scraper, calls, cleanup } = createHarness({ lateResponseAfterCapture: true });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/"
  );
  await new Promise(resolve => setImmediate(resolve));
  await cleanup();

  assert.equal(result.status, "unavailable");
  assert.equal(calls.lateBodyReads, 0);
});


test("summarizes Instagram session metadata without exposing cookie values or origin URLs", () => {
  const summary = summarizeFastSessionState({
    cookies: [
      { name: "sessionid", domain: ".instagram.com", value: "private-session-secret" },
      { name: "csrftoken", domain: "www.instagram.com", value: "private-csrf-secret" },
      { name: "unrelated", domain: "example.com", value: "unrelated-secret" }
    ],
    origins: [{ origin: "https://www.instagram.com", localStorage: [] }]
  });

  assert.equal(summary.totalCookieCount, 3);
  assert.equal(summary.instagramCookieCount, 2);
  assert.equal(summary.sessionCookiePresent, true);
  assert.deepEqual(summary.instagramCookieNames.sort(), ["csrftoken", "sessionid"]);
  assert.deepEqual(summary.instagramCookieDomains.sort(), [".instagram.com", "www.instagram.com"]);
  assert.equal(summary.originCount, 1);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes("private-session-secret"), false);
  assert.equal(serialized.includes("private-csrf-secret"), false);
  assert.equal(serialized.includes("unrelated-secret"), false);
  assert.equal(serialized.includes("https://www.instagram.com"), false);
});


test("extracts only allowlisted GraphQL operation labels from JSON request bodies", () => {
  const request = {
    postData: () => JSON.stringify({
      operationName: "ClipsHomeConnection",
      variables: { privateValue: "must-not-be-logged" }
    })
  };
  const summary = summarizeGraphqlRequest(request, "https://www.instagram.com/api/graphql");
  assert.deepEqual(summary, {
    graphqlOperationLabel: "ClipsHomeConnection",
    graphqlOperationLabelSource: "json-operationName",
    graphqlRequestFormat: "json"
  });
  assert.equal(JSON.stringify(summary).includes("must-not-be-logged"), false);
});

test("extracts Instagram friendly operation labels from form-encoded GraphQL requests", () => {
  const request = {
    postData: () => new URLSearchParams({
      fb_api_req_friendly_name: "PolarisClipsTabDesktopQuery",
      variables: JSON.stringify({ privateValue: "must-not-be-logged" }),
      doc_id: "123456789"
    }).toString()
  };
  const summary = summarizeGraphqlRequest(request, "https://www.instagram.com/api/graphql");
  assert.deepEqual(summary, {
    graphqlOperationLabel: "PolarisClipsTabDesktopQuery",
    graphqlOperationLabelSource: "form-friendly-name",
    graphqlRequestFormat: "form"
  });
  assert.equal(JSON.stringify(summary).includes("privateValue"), false);
  assert.equal(JSON.stringify(summary).includes("123456789"), false);
});

test("ignores unsafe or unrecognized GraphQL request fields", () => {
  const request = {
    postData: () => JSON.stringify({
      operationName: "Bad Operation Name",
      variables: { secret: "private" },
      query: "query PrivateQuery { viewer { id } }"
    })
  };
  const summary = summarizeGraphqlRequest(request, "https://www.instagram.com/api/graphql");
  assert.deepEqual(summary, {
    graphqlOperationLabel: null,
    graphqlOperationLabelSource: null,
    graphqlRequestFormat: "json"
  });
  assert.equal(JSON.stringify(summary).includes("private"), false);
  assert.equal(JSON.stringify(summary).includes("PrivateQuery"), false);
});


test("summarizes Instagram navigation and GraphQL requests without query strings or private request data", () => {
  const request = {
    url: () => "https://www.instagram.com/api/graphql?query_hash=private-hash",
    method: () => "POST",
    resourceType: () => "xhr",
    postData: () => new URLSearchParams({
      fb_api_req_friendly_name: "ClipsHomeConnection",
      variables: JSON.stringify({ privateValue: "must-not-be-logged" }),
      doc_id: "private-doc-id"
    }).toString()
  };
  const summary = summarizeFastRequest(request);
  assert.deepEqual(summary, {
    hostname: "www.instagram.com",
    path: "/api/graphql",
    method: "POST",
    resourceType: "xhr",
    graphqlOperationLabel: "ClipsHomeConnection",
    graphqlOperationLabelSource: "form-friendly-name",
    graphqlRequestFormat: "form"
  });
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes("private-hash"), false);
  assert.equal(serialized.includes("privateValue"), false);
  assert.equal(serialized.includes("private-doc-id"), false);
});


test("resource unblock diagnostic is opt-in and limited to the two test Reels", () => {
  const source = require("node:fs").readFileSync(
    require.resolve("../services/instagramPublishedDateFastScraper"),
    "utf8"
  );
  assert.match(source, /REELDATA_FAST_DIAGNOSTIC_UNBLOCK_RESOURCES === "true"/);
  assert.match(source, /new Set\(\["DgXqRrANFnX", "DffSMDiIvY3"\]\)/);
  assert.match(source, /unblockedResourceDiagnostics/);
});


test("uses creator Reels grid after direct extraction misses and accepts only the exact shortcode timestamp", async () => {
  const { scraper, cleanup } = createHarness({
    simulateGrid: true,
    fallbackPayload: {
      data: { media: [
        { code: "Nearby999", taken_at: 1790000000 },
        { code: "Target123", taken_at: 1796725800 }
      ] }
    }
  });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/",
    "@creator.name"
  );
  await cleanup();

  assert.equal(result.status, "completed");
  assert.equal(result.publishedDate, "2026-12-08T10:30:00.000Z");
  assert.equal(result.extractionSource, "FAST");
});

test("creator-grid fallback never accepts a timestamp belonging to a different Reel", async () => {
  const { scraper, cleanup } = createHarness({
    simulateGrid: true,
    fallbackPayload: {
      data: { media: [{ code: "Nearby999", taken_at: 1796725800 }] }
    }
  });

  const result = await scraper(
    "user-1",
    "https://www.instagram.com/reel/Target123/",
    "creator.name"
  );
  await cleanup();

  assert.equal(result.status, "unavailable");
  assert.equal(result.publishedDate, null);
  assert.match(result.reason, /creator Reels grid/);
});

test("Local Helper exact-response parser ignores timestamps from unrelated Reel shortcodes", () => {
  const {
    findExactReelObjects,
    extractDirectTimestamps
  } = require("../local-helper/fast-extractor");
  const payload = {
    items: [
      { code: "OtherReel", taken_at_timestamp: 1796725800 },
      { code: "TargetReel", taken_at_timestamp: 1796729400 }
    ]
  };
  const matches = findExactReelObjects(payload, "TargetReel");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].code, "TargetReel");
  assert.equal(extractDirectTimestamps(matches[0])[0].publishedAt, "2026-12-08T11:30:00.000Z");
});

test("Render task processor reserves Fast extraction for Local Helper and keeps Slow fallback", () => {
  const source = require("node:fs").readFileSync(
    require.resolve("../services/pubRunTaskProcessor"),
    "utf8"
  );
  assert.match(source, /claimNextPendingItem\(WORKER_ID\)/);
  assert.doesNotMatch(source, /claimNextPendingFastItem/);
  assert.doesNotMatch(source, /scrapeInstagramPublishedDateFast/);

  const localWorker = require("node:fs").readFileSync(
    require.resolve("../local-helper/worker"),
    "utf8"
  );
  assert.match(localWorker, /BATCH_SIZE = 5/);
  assert.match(localWorker, /extractExactReelTimestamp\(context, item\.reelUrl\)/);
  assert.match(localWorker, /resumeItemIds: checkpoint\.map/);

  const server = require("node:fs").readFileSync(require.resolve("../server"), "utf8");
  assert.match(server, /claimFastItemForHelper\(itemId, req\.localHelper\.userId, workerId\)/);

  const taskStore = require("node:fs").readFileSync(require.resolve("../services/scraperTaskStore"), "utf8");
  assert.match(taskStore, /status: "eq\.pending"/);
  assert.match(taskStore, /locked_by: workerId/);
  assert.match(taskStore, /async function claimFastItemForHelper/);
});

