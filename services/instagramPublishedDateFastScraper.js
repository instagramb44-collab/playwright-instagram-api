const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");
const {
  normalizePublishedDate,
  parseInstagramJsonResponseText
} = require("./instagramPublishedDateScraper");

const NAVIGATION_TIMEOUT_MS = 45000;
const PAGE_SETTLE_MS = 12000;
// Match the proven local Fast extractor while keeping Render response reads bounded.
const MAX_RESPONSE_COUNT = 100;
const MAX_RESPONSE_BYTES = 15000000;
const MAX_CONCURRENT_BODY_READS = 3;
const BROWSER_SESSION_IDLE_MS = 30000;

const FAST_TIMESTAMP_FIELDS = [
  "taken_at_timestamp",
  "taken_at",
  "published_at",
  "date_published",
  "upload_date",
  "created_at"
];

function normalizeFastTimestamp(value) {
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }

  const number = Number(typeof value === "string" ? value.trim() : value);
  if (!Number.isFinite(number) || number <= 0) return null;

  const milliseconds = number < 100000000000 ? number * 1000 : number;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function findExactReelFastTimestamps(data, shortcode, matches = []) {
  if (!data || typeof data !== "object") return matches;

  if (Array.isArray(data)) {
    for (const item of data) {
      findExactReelFastTimestamps(item, shortcode, matches);
    }
    return matches;
  }

  const objectShortcode = data.code || data.shortcode || data.short_code;
  if (objectShortcode === shortcode) {
    for (const field of FAST_TIMESTAMP_FIELDS) {
      if (data[field] === undefined || data[field] === null) continue;
      const publishedAt = normalizeFastTimestamp(data[field]);
      if (publishedAt) matches.push({ field, publishedAt });
    }
  }

  for (const value of Object.values(data)) {
    if (value && typeof value === "object") {
      findExactReelFastTimestamps(value, shortcode, matches);
    }
  }
  return matches;
}


async function findFastDomPublishedTimestamp(page) {
  // The page URL has already been validated against the requested shortcode.
  // Reproduce the proven local workflow: click the visible Reel video, then
  // read the first rendered publication time. Comment timestamps are only
  // considered by the older duplicate-pair fallback.
  try {
    const video = page.locator("video").first();
    await video.waitFor({ state: "visible", timeout: 5000 });
    const videoBox = await video.boundingBox();
    if (videoBox && page.mouse?.click) {
      await page.mouse.click(
        videoBox.x + videoBox.width / 2,
        videoBox.y + videoBox.height / 2
      );
      await page.waitForTimeout(4000);
    }
  } catch {
    // Some Reel layouts expose the publication time without a clickable video.
  }

  try {
    const firstDatetime = await page.locator("time").first()
      .getAttribute("datetime");
    const firstTimestamp = firstDatetime ? normalizeFastTimestamp(firstDatetime) : null;
    if (firstTimestamp) {
      return { publishedAt: firstTimestamp, source: "FAST_DOM" };
    }
  } catch {
    // Continue to the strict fallback when the first time element is unavailable.
  }

  try {
    const nonCommentTimestamps = await page.locator("time[datetime]").evaluateAll(elements =>
      elements
        .filter(element => !element.closest('a[href*="/c/"]'))
        .map(element => element.getAttribute("datetime"))
        .filter(value => typeof value === "string" && value.trim())
    );

    const normalized = nonCommentTimestamps
      .map(value => normalizeFastTimestamp(value))
      .filter(Boolean);

    if (normalized.length === 2 && normalized[0] === normalized[1]) {
      return { publishedAt: normalized[0], source: "FAST_DOM_DUPLICATE_PAIR" };
    }
  } catch {
    // DOM is only a fallback; preserve the existing unavailable result.
  }

  return null;
}

let activeBrowserSession = null;
let browserSessionCreation = null;

function createHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function closePublishedDateFastBrowserSession(expectedSession = null) {
  const session = activeBrowserSession;
  if (!session || (expectedSession && session !== expectedSession) || session.busy) {
    return false;
  }

  activeBrowserSession = null;
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
  if (session.context) await session.context.close().catch(() => {});
  if (session.browser) await session.browser.close().catch(() => {});
  if (session.releaseSlot) session.releaseSlot();

  console.info("[Published Date Fast] reusable browser session closed");
  return true;
}

async function acquireFastBrowserSession(userId, storageState, chromiumDriver, acquireSlot) {
  if (browserSessionCreation) await browserSessionCreation;

  if (activeBrowserSession && activeBrowserSession.userId !== userId) {
    if (activeBrowserSession.busy) {
      throw createHttpError(
        429,
        "INSTAGRAM_BROWSER_CAPACITY",
        "The Instagram browser is currently processing another request. Please try again shortly."
      );
    }
    await closePublishedDateFastBrowserSession(activeBrowserSession);
  }

  if (activeBrowserSession && !activeBrowserSession.browser.isConnected()) {
    activeBrowserSession.busy = false;
    await closePublishedDateFastBrowserSession(activeBrowserSession);
  }

  if (activeBrowserSession) {
    if (activeBrowserSession.busy) {
      throw createHttpError(
        429,
        "INSTAGRAM_BROWSER_CAPACITY",
        "The Instagram browser is currently processing another request. Please try again shortly."
      );
    }
    if (activeBrowserSession.cleanupTimer) clearTimeout(activeBrowserSession.cleanupTimer);
    activeBrowserSession.cleanupTimer = null;
    activeBrowserSession.busy = true;
    return activeBrowserSession;
  }

  browserSessionCreation = (async () => {
    const releaseSlot = acquireSlot("published-date-fast");
    let browser;
    let context;

    try {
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

      activeBrowserSession = {
        userId,
        browser,
        context,
        releaseSlot,
        busy: true,
        cleanupTimer: null
      };

      console.info("[Published Date Fast] launched reusable browser session");
      return activeBrowserSession;
    } catch (error) {
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      releaseSlot();
      throw error;
    }
  })();

  try {
    return await browserSessionCreation;
  } finally {
    browserSessionCreation = null;
  }
}

function releaseFastBrowserSession(session) {
  if (!session || activeBrowserSession !== session) return;

  session.busy = false;
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);

  session.cleanupTimer = setTimeout(() => {
    closePublishedDateFastBrowserSession(session).catch(error => {
      console.warn("[Published Date Fast] idle browser cleanup failed:", error.message);
    });
  }, BROWSER_SESSION_IDLE_MS);

  session.cleanupTimer.unref?.();
}

function createInstagramPublishedDateFastScraper({
  chromium: chromiumDriver,
  loadStorageState: readStorageState,
  acquireBrowserSlot: acquireSlot,
  now = Date.now
}) {
  return async function scrapeInstagramPublishedDateFast(userId, reelUrl) {
    if (!userId || typeof userId !== "string") {
      throw createHttpError(401, "AUTHENTICATION_REQUIRED", "A verified ReelData user is required.");
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(reelUrl);
    } catch {
      throw createHttpError(400, "INVALID_REEL_URL", "Please provide a valid Instagram Reel URL.");
    }

    if (
      parsedUrl.protocol !== "https:" ||
      !["instagram.com", "www.instagram.com"].includes(parsedUrl.hostname.toLowerCase()) ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.port
    ) {
      throw createHttpError(400, "INVALID_REEL_URL", "Please provide a valid Instagram Reel URL.");
    }

    const targetShortcode = parsedUrl.pathname.match(/^\/(?:reel|reels)\/([A-Za-z0-9_-]+)\/?$/i)?.[1];
    if (!targetShortcode) {
      throw createHttpError(400, "INVALID_REEL_URL", "Please provide a valid Instagram Reel URL.");
    }

    const normalizedUrl = `https://www.instagram.com/reel/${targetShortcode}/`;
    const storageState = await readStorageState(userId);

    if (!storageState) {
      throw createHttpError(
        409,
        "INSTAGRAM_NOT_CONNECTED",
        "Connect your Instagram account before extracting a Reel publication date."
      );
    }

    let session;
    let page;

    try {
      session = await acquireFastBrowserSession(
        userId,
        storageState,
        chromiumDriver,
        acquireSlot
      );

      page = await session.context.newPage();

      if (typeof page.route === "function") {
        await page.route("**/*", route => {
          const resourceType = route.request().resourceType();
          if (["image", "media", "font"].includes(resourceType)) {
            return route.abort();
          }
          return route.continue();
        });
      }

      const responseTasks = [];
      const matchedDates = new Set();
      const responseDiagnostics = { seen: 0, eligible: 0, parsed: 0, parseFailed: 0, exactShortcodeMatched: 0, bodyReadFailed: 0 };
      const responseSummaries = [];
      const bodyReadWaiters = [];
      let activeBodyReads = 0;

      const acquireBodyReadSlot = async () => {
        if (activeBodyReads >= MAX_CONCURRENT_BODY_READS) {
          await new Promise(resolve => bodyReadWaiters.push(resolve));
        } else {
          activeBodyReads += 1;
        }
      };

      const releaseBodyReadSlot = () => {
        const next = bodyReadWaiters.shift();
        if (next) next();
        else activeBodyReads = Math.max(0, activeBodyReads - 1);
      };

      const onResponse = response => {
        responseDiagnostics.seen += 1;
        if (responseTasks.length >= MAX_RESPONSE_COUNT) return;

        const task = (async () => {
          try {
            const responseUrl = response.url();
            if (!responseUrl.includes("instagram.com")) return;
            if (!/graphql|api\/v1|media|reel/i.test(responseUrl)) return;

            const parsedResponseUrl = new URL(responseUrl);
            if (
              parsedResponseUrl.hostname !== "instagram.com" &&
              parsedResponseUrl.hostname !== "www.instagram.com" &&
              !parsedResponseUrl.hostname.endsWith(".instagram.com")
            ) return;

            const headers = response.headers();
            const contentType = String(headers["content-type"] || "").split(";")[0];
            if (!/json|javascript|text\/plain/i.test(contentType)) return;

            responseDiagnostics.eligible += 1;
            const declaredLength = Number(headers["content-length"] || 0);
            if (declaredLength > MAX_RESPONSE_BYTES) return;

            await acquireBodyReadSlot();
            let responseText;
            try {
              responseText = await response.text();
            } finally {
              releaseBodyReadSlot();
            }

            if (!responseText || responseText.length > MAX_RESPONSE_BYTES) return;

            let payload;
            try {
              // Accept Instagram's JSON response wrappers as well as plain JSON.
              payload = parseInstagramJsonResponseText(responseText);
              if (!payload) throw new Error("Instagram response was not parseable JSON");
            } catch {
              responseDiagnostics.parseFailed += 1;
              summary.parseFailed = true;
              return;
            }
            responseDiagnostics.parsed += 1;
            summary.parsed = true;

            // Use the same exact-shortcode object matching and timestamp fields
            // as the proven local Fast script. Never accept a nearby Reel's date.
            const candidates = findExactReelFastTimestamps(payload, targetShortcode);
            summary.exactShortcodeMatchCount = candidates.length;
            if (candidates.length) responseDiagnostics.exactShortcodeMatched += 1;
            for (const candidate of candidates) {
              matchedDates.add(candidate.publishedAt);
            }
          } catch (error) {
            responseDiagnostics.bodyReadFailed += 1;
            console.warn("[Published Date Fast] Instagram response inspection failed", {
              shortcode: targetShortcode,
              responsePath: (() => { try { return new URL(response.url()).pathname.slice(0, 160); } catch { return "unknown"; } })(),
              errorName: error?.name || "UnknownError",
              message: String(error?.message || "Unknown error").slice(0, 200)
            });
          }
        })();

        responseTasks.push(task);
      };
      page.on("response", onResponse);

      const response = await page.goto(normalizedUrl, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS
      });

      const responseStatus = response?.status?.();
      if (responseStatus === 429) {
        throw createHttpError(
          429,
          "INSTAGRAM_RATE_LIMITED",
          "Instagram is temporarily rate-limiting this request. Please try again later."
        );
      }
      if (responseStatus === 404) {
        throw createHttpError(
          404,
          "INSTAGRAM_REEL_NOT_FOUND",
          "This Instagram Reel could not be found."
        );
      }
      if (responseStatus && responseStatus >= 500) {
        throw createHttpError(
          503,
          "INSTAGRAM_UNAVAILABLE",
          "Instagram is temporarily unavailable. Please try again later."
        );
      }

      await page.waitForTimeout(PAGE_SETTLE_MS);

      // Close the capture window before taking the task snapshot. Playwright
      // emits response events synchronously, so no later response can append
      // an unawaited body-read task while this page is being closed.
      if (typeof page.off === "function") {
        page.off("response", onResponse);
      } else if (typeof page.removeListener === "function") {
        page.removeListener("response", onResponse);
      }
      await Promise.allSettled([...responseTasks]);
      console.info("[Published Date Fast] Instagram response diagnostics", {
        shortcode: targetShortcode,
        ...responseDiagnostics,
        uniqueExactTimestamps: matchedDates.size,
        timestampFields: FAST_TIMESTAMP_FIELDS,
        responseSummaries
      });


      const currentUrl = new URL(page.url());
      if (!["instagram.com", "www.instagram.com"].includes(currentUrl.hostname)) {
        throw createHttpError(
          502,
          "INSTAGRAM_UNEXPECTED_REDIRECT",
          "Instagram redirected the request to an unexpected page."
        );
      }

      if (
        currentUrl.pathname.startsWith("/accounts/login") ||
        currentUrl.pathname.startsWith("/accounts/challenge")
      ) {
        throw createHttpError(
          409,
          "INSTAGRAM_REAUTH_REQUIRED",
          "Your Instagram connection needs attention. Reconnect your account and try again."
        );
      }
      let domTimestamp = null;
      if (matchedDates.size === 0) {
        domTimestamp = await findFastDomPublishedTimestamp(page);
        if (domTimestamp) {
          console.info("[Published Date Fast] publication date recovered from exact Reel DOM", {
            shortcode: targetShortcode,
            source: domTimestamp.source
          });
        }
      }

      if (matchedDates.size !== 1 && !domTimestamp) {
        return {
          reelUrl: normalizedUrl,
          shortcode: targetShortcode,
          publishedDate: null,
          ageHours: null,
          status: "unavailable",
          reason: matchedDates.size === 0
            ? "No exact Reel publication timestamp was present in Instagram responses or the rendered Reel page."
            : "Instagram returned conflicting timestamps for the exact Reel."
        };
      }

      const rawPublishedDate = domTimestamp?.publishedAt || [...matchedDates][0];
      const normalized = normalizePublishedDate(rawPublishedDate, now());

      if (!normalized) {
        return {
          reelUrl: normalizedUrl,
          shortcode: targetShortcode,
          publishedDate: null,
          ageHours: null,
          status: "unavailable",
          reason: "Instagram returned an invalid or future publication timestamp."
        };
      }

      return {
        reelUrl: normalizedUrl,
        shortcode: targetShortcode,
        publishedDate: normalized.publishedDate,
        ageHours: normalized.ageHours,
        status: "completed",
        extractionSource: domTimestamp?.source || "FAST"
      };
    } catch (error) {
      if (error.status) throw error;

      if (error.name === "TimeoutError") {
        throw createHttpError(
          504,
          "INSTAGRAM_TIMEOUT",
          "Instagram took too long to load this Reel. Please try again."
        );
      }

      console.error("[Published Date Fast] extraction failed", {
        errorName: error?.name || "UnknownError",
        message: error?.message || "Unknown error"
      });

      throw createHttpError(
        502,
        "INSTAGRAM_PUBLISHED_DATE_FAST_FAILED",
        "Unable to extract this Reel's publication date with the Fast method."
      );
    } finally {
      if (page) await page.close().catch(() => {});
      if (session) releaseFastBrowserSession(session);
    }
  };
}

const scrapeInstagramPublishedDateFast = createInstagramPublishedDateFastScraper({
  chromium,
  loadStorageState,
  acquireBrowserSlot
});

module.exports = {
  scrapeInstagramPublishedDateFast,
  createInstagramPublishedDateFastScraper,
  closePublishedDateFastBrowserSession,
  normalizeFastTimestamp,
  findExactReelFastTimestamps,
  findFastDomPublishedTimestamp
};
