const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createInstagramPublishedDateScraper,
  normalizePublishedDate,
  closePublishedDateBrowserSession,
  waitForInstagramResponseTasks,
  isExactReelPath,
  openExactReel
} = require("../services/instagramPublishedDateScraper");

function createHarness({ rawDate, firstTimeDate = rawDate, timeValues = rawDate ? [rawDate, rawDate] : [], responseStatus = 200, finalUrl, storageState = { cookies: [] }, now = Date.parse("2026-12-08T00:00:00.000Z"), navigationError } = {}) {
  const calls = { launched: 0, contextClosed: 0, browserClosed: 0, released: 0, evaluated: 0, waits: [], navigationUrls: [] };
  let currentUrl = "https://www.instagram.com/test_creator/";
  const page = {
    goto: async url => {
      calls.navigationUrls.push(url);
      if (navigationError) throw navigationError;
      currentUrl = url;
      return { status: () => responseStatus };
    },
    waitForTimeout: async ms => { calls.waits.push(ms); },
    waitForFunction: async () => {},
    url: () => finalUrl || currentUrl,
    route: async () => {},
    on: () => {},
    close: async () => {},
    mouse: { click: async () => {} },
    evaluate: async () => {
      calls.evaluated += 1;
      return rawDate ?? null;
    },
    locator: selector => ({
      first() { return this; },
      waitFor: async () => {
        if (selector === "video") {
          throw new Error("Element not available in this test fixture");
        }
      },
      click: async () => {
        if (selector.includes("/reel/AbCd123/")) {
          currentUrl = "https://www.instagram.com/reel/AbCd123/";
        }
      },
      getAttribute: async name => selector === "time" && name === "datetime" ? firstTimeDate : null,
      evaluateAll: async () => { calls.evaluated += 1; return timeValues; },
      count: async () => selector.includes("/reel/AbCd123/") ? 1 : 0,
      isVisible: async () => true
    })
  };
  const browser = {
    isConnected: () => true,
    newContext: async () => ({
      newPage: async () => page,
      close: async () => { calls.contextClosed += 1; }
    }),
    close: async () => { calls.browserClosed += 1; }
  };
  const scraper = createInstagramPublishedDateScraper({
    chromium: { launch: async () => { calls.launched += 1; return browser; } },
    loadStorageState: async () => storageState,
    acquireBrowserSlot: () => () => { calls.released += 1; },
    now: () => now
  });
  return { scraper, calls, cleanup: () => closePublishedDateBrowserSession() };
}

test("accepts only the exact Reel shortcode route with optional trailing slash", () => {
  assert.equal(isExactReelPath("/reel/Dg0SVDttTc8/", "Dg0SVDttTc8"), true);
  assert.equal(isExactReelPath("/reels/Dg0SVDttTc8", "Dg0SVDttTc8"), true);
  assert.equal(isExactReelPath("/reel/Dg0SVDttTc8/comments/", "Dg0SVDttTc8"), false);
  assert.equal(isExactReelPath("/reel/DifferentShortcode/", "Dg0SVDttTc8"), false);
});

test("opens the exact Reel URL when the profile grid does not expose the shortcode", async () => {
  let currentUrl = "https://www.instagram.com/creator/reels/";
  const navigationUrls = [];
  const page = {
    goto: async url => {
      navigationUrls.push(url);
      currentUrl = url;
      return { status: () => 200 };
    },
    url: () => currentUrl
  };

  const method = await openExactReel(page, null, "Dg0SVDttTc8");

  assert.equal(method, "direct_shortcode_url");
  assert.deepEqual(navigationUrls, ["https://www.instagram.com/reel/Dg0SVDttTc8/"]);
  assert.equal(isExactReelPath(new URL(currentUrl).pathname, "Dg0SVDttTc8"), true);
});

test("extracts and normalizes the actual time[datetime] value", async () => {
  const { scraper, calls, cleanup } = createHarness({ rawDate: "2026-12-07T10:30:00+00:00" });
  const result = await scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator");
  await cleanup();
  assert.equal(result.publishedDate, "2026-12-07T10:30:00.000Z");
  assert.equal(result.status, "completed");
  assert.equal(result.ageHours, 13.5);
  assert.equal(calls.evaluated, 0);
  assert.deepEqual(calls.navigationUrls, ["https://www.instagram.com/test_creator/reels/"]);
  assert.deepEqual(calls.waits, [], "the publication-date path should not use fixed page-settle sleeps");
  assert.equal(calls.contextClosed, 1);
  assert.equal(calls.browserClosed, 1);
  assert.equal(calls.released, 1);
});

test("uses the first Reel timestamp when Instagram also renders distinct comment timestamps", async () => {
  const publishedDate = "2026-11-22T22:16:25.000Z";
  const { scraper, cleanup } = createHarness({
    firstTimeDate: publishedDate,
    timeValues: [
      publishedDate,
      "2026-11-22T22:16:57.000Z",
      "2026-11-23T04:04:24.000Z",
      "2026-11-22T22:03:16.000Z"
    ]
  });
  const result = await scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator");
  await cleanup();
  assert.equal(result.publishedDate, publishedDate);
  assert.equal(result.status, "completed");
});

test("returns unavailable when the time element is missing", async () => {
  const { scraper, cleanup } = createHarness({ rawDate: null });
  const result = await scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator");
  await cleanup();
  assert.equal(result.status, "unavailable");
  assert.equal(result.publishedDate, null);
});

test("rejects invalid and future dates", () => {
  const now = Date.parse("2026-12-08T00:00:00.000Z");
  assert.equal(normalizePublishedDate("not-a-date", now), null);
  assert.equal(normalizePublishedDate("2026-12-09T00:00:00.000Z", now), null);
});

test("does not launch a browser when the user has no saved Instagram session", async () => {
  const { scraper, calls, cleanup } = createHarness({ storageState: null });
  await assert.rejects(() => scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator"), {
    status: 409,
    code: "INSTAGRAM_NOT_CONNECTED"
  });
  await cleanup();
  assert.equal(calls.launched, 0);
});

test("cleans up the browser and releases its slot after navigation timeout", async () => {
  const { scraper, calls, cleanup } = createHarness({ navigationError: Object.assign(new Error("timed out"), { name: "TimeoutError" }) });
  await assert.rejects(() => scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator"), {
    status: 504,
    code: "INSTAGRAM_TIMEOUT"
  });
  await cleanup();
  assert.equal(calls.contextClosed, 1);
  assert.equal(calls.browserClosed, 1);
  assert.equal(calls.released, 1);
});

test("does not close resources or release a slot when capacity is unavailable", async () => {
  const calls = { launched: 0 };
  const scraper = createInstagramPublishedDateScraper({
    chromium: { launch: async () => { calls.launched += 1; throw new Error("must not launch"); } },
    loadStorageState: async () => ({ cookies: [] }),
    acquireBrowserSlot: () => {
      const error = new Error("All interactive browser slots are currently in use.");
      error.status = 429;
      error.code = "INSTAGRAM_BROWSER_CAPACITY";
      throw error;
    }
  });
  await assert.rejects(() => scraper("user-1", "https://www.instagram.com/reel/AbCd123/", "test_creator"), {
    status: 429,
    code: "INSTAGRAM_BROWSER_CAPACITY"
  });
  assert.equal(calls.launched, 0);
});


test("does not wait for unrelated Instagram responses beyond the bounded fallback window", async () => {
  const startedAt = Date.now();
  const result = await waitForInstagramResponseTasks([new Promise(() => {})], 25);
  assert.equal(result, "timeout");
  assert.ok(Date.now() - startedAt < 500, "response wait should remain bounded");
});

test("finishes response inspection immediately when tracked responses settle", async () => {
  const result = await waitForInstagramResponseTasks([Promise.resolve(), Promise.resolve()], 1000);
  assert.equal(result, "completed");
});
