const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");

const NAVIGATION_TIMEOUT_MS = 60000;
const PAGE_SETTLE_MS = 4000;

function createHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function normalizePublishedDate(rawDate, now = Date.now()) {
  if (typeof rawDate !== "string" || !rawDate.trim()) return null;

  const publishedAt = new Date(rawDate);
  const timestamp = publishedAt.getTime();

  if (!Number.isFinite(timestamp) || timestamp > now) return null;

  return {
    publishedDate: publishedAt.toISOString(),
    ageHours: Number(((now - timestamp) / (60 * 60 * 1000)).toFixed(2))
  };
}

// Dependencies are injectable so this isolated scraper can be tested without
// launching Chromium or contacting Instagram.
function createInstagramPublishedDateScraper({
  chromium: chromiumDriver,
  loadStorageState: readStorageState,
  acquireBrowserSlot: acquireSlot,
  now = Date.now
}) {
  return async function scrapeInstagramPublishedDate(userId, reelUrl) {
    if (!userId || typeof userId !== "string") {
      throw createHttpError(401, "AUTHENTICATION_REQUIRED", "A verified ReelData user is required.");
    }

    const storageState = await readStorageState(userId);
    if (!storageState) {
      throw createHttpError(409, "INSTAGRAM_NOT_CONNECTED", "Connect your Instagram account before extracting a Reel publication date.");
    }

    let browser;
    let context;
    let releaseSlot;

    try {
      // Use the same global browser capacity guard as existing Instagram jobs.
      // This is a separate extraction operation, not a second parallel browser.
      releaseSlot = acquireSlot("published-date");
      browser = await chromiumDriver.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-background-networking",
          "--disable-extensions",
          "--disable-default-apps",
          "--disable-sync",
          "--disable-gpu",
          "--disable-software-rasterizer",
          "--renderer-process-limit=1",
          "--metrics-recording-only",
          "--mute-audio"
        ]
      });

      context = await browser.newContext({
        storageState,
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        locale: "en-US",
        reducedMotion: "reduce"
      });

      const page = await context.newPage();
      const response = await page.goto(reelUrl, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS
      });

      const responseStatus = response?.status?.();
      if (responseStatus === 429) {
        throw createHttpError(429, "INSTAGRAM_RATE_LIMITED", "Instagram is temporarily rate-limiting this request. Please try again later.");
      }
      if (responseStatus === 404) {
        throw createHttpError(404, "INSTAGRAM_REEL_NOT_FOUND", "This Instagram Reel could not be found.");
      }
      if (responseStatus && responseStatus >= 500) {
        throw createHttpError(503, "INSTAGRAM_UNAVAILABLE", "Instagram is temporarily unavailable. Please try again later.");
      }

      await page.waitForTimeout(PAGE_SETTLE_MS);

      const currentUrl = new URL(page.url());
      if (!["instagram.com", "www.instagram.com"].includes(currentUrl.hostname)) {
        throw createHttpError(502, "INSTAGRAM_UNEXPECTED_REDIRECT", "Instagram redirected the request to an unexpected page.");
      }
      if (currentUrl.pathname.startsWith("/accounts/login") ||
          currentUrl.pathname.startsWith("/accounts/challenge")) {
        throw createHttpError(409, "INSTAGRAM_REAUTH_REQUIRED", "Your Instagram connection needs attention. Reconnect your account and try again.");
      }

      // This is the exact primary extraction used by the user's proven local script.
      const rawPublishedDate = await page.evaluate(() => {
        const timeElement = document.querySelector("time[datetime]");
        return timeElement ? timeElement.getAttribute("datetime") : null;
      });

      const normalized = normalizePublishedDate(rawPublishedDate, now());
      if (!normalized) {
        return {
          reelUrl,
          publishedDate: null,
          ageHours: null,
          status: "unavailable"
        };
      }

      return {
        reelUrl,
        publishedDate: normalized.publishedDate,
        ageHours: normalized.ageHours,
        status: "completed"
      };
    } catch (error) {
      if (error.status) throw error;
      if (error.name === "TimeoutError") {
        throw createHttpError(504, "INSTAGRAM_TIMEOUT", "Instagram took too long to load this Reel. Please try again.");
      }
      console.error("[Published Date] extraction failed", {
        errorName: error?.name || "UnknownError",
        message: error?.message || "Unknown error"
      });
      throw createHttpError(502, "INSTAGRAM_PUBLISHED_DATE_FAILED", "Unable to extract this Reel's publication date right now.");
    } finally {
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      if (releaseSlot) releaseSlot();
    }
  };
}

const scrapeInstagramPublishedDate = createInstagramPublishedDateScraper({
  chromium,
  loadStorageState,
  acquireBrowserSlot
});

module.exports = {
  scrapeInstagramPublishedDate,
  createInstagramPublishedDateScraper,
  normalizePublishedDate
};
