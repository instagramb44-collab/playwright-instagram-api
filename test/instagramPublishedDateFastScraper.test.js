const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createInstagramPublishedDateFastScraper,
  closePublishedDateFastBrowserSession,
  normalizeFastTimestamp,
  findExactReelFastTimestamps
} = require("../services/instagramPublishedDateFastScraper");

function createHarness({ payload, contentType = "application/json", storageState = { cookies: [] }, responseStatus = 200, navigationError } = {}) {
  const calls = { launched: 0, contextClosed: 0, browserClosed: 0, released: 0 };
  let currentUrl = "https://www.instagram.com/reel/Target123/";
  let responseHandler;

  const page = {
    route: async () => {},
    on: (event, handler) => {
      if (event === "response") responseHandler = handler;
    },
    goto: async () => {
      if (navigationError) throw navigationError;
      if (payload && responseHandler) {
        responseHandler({
          url: () => "https://www.instagram.com/graphql/query/",
          allHeaders: async () => ({ "content-type": contentType }),
          text: async () => JSON.stringify(payload),
          status: () => 200,
          request: () => ({ resourceType: () => "xhr" })
        });
      }
      return { status: () => responseStatus };
    },
    waitForTimeout: async () => {},
    url: () => currentUrl,
    close: async () => {}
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


test("reads the first rendered publication time from the exact Reel page", async () => {
  const { findFastDomPublishedTimestamp } = require("../services/instagramPublishedDateFastScraper");
  const page = {
    locator: selector => ({
      first: () => ({
        waitFor: async () => { if (selector === "video") throw new Error("video unavailable"); },
        boundingBox: async () => null,
        getAttribute: async name => selector === "time" && name === "datetime"
          ? "2026-12-08T10:30:00.000Z"
          : null
      }),
      evaluateAll: async () => []
    }),
    waitForTimeout: async () => {}
  };

  assert.deepEqual(await findFastDomPublishedTimestamp(page), {
    publishedAt: "2026-12-08T10:30:00.000Z",
    source: "FAST_DOM"
  });
});

test("uses the matching non-comment duplicate timestamp pair only as a DOM fallback", async () => {
  const { findFastDomPublishedTimestamp } = require("../services/instagramPublishedDateFastScraper");
  const page = {
    locator: selector => ({
      first: () => ({
        waitFor: async () => { if (selector === "video") throw new Error("video unavailable"); },
        boundingBox: async () => null,
        getAttribute: async () => null
      }),
      evaluateAll: async () => [
        "2026-12-08T10:30:00.000Z",
        "2026-12-08T10:30:00.000Z"
      ]
    }),
    waitForTimeout: async () => {}
  };

  assert.deepEqual(await findFastDomPublishedTimestamp(page), {
    publishedAt: "2026-12-08T10:30:00.000Z",
    source: "FAST_DOM_DUPLICATE_PAIR"
  });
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
