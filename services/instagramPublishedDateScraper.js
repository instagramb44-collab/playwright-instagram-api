const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");

const NAVIGATION_TIMEOUT_MS = 60000;
const PAGE_SETTLE_MS = 5000;
const DATE_SELECTOR_WAIT_MS = 12000;
const PROFILE_GRID_MAX_SCROLLS = 12;
const PROFILE_GRID_SCROLL_DELAY_MS = 900;

const BROWSER_SESSION_IDLE_MS = 30000;
let activeBrowserSession = null;
let browserSessionCreation = null;

async function closePublishedDateBrowserSession(expectedSession = null) {
  const session = activeBrowserSession;
  if (!session || (expectedSession && session !== expectedSession) || session.busy) return false;
  activeBrowserSession = null;
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
  if (session.context) await session.context.close().catch(() => {});
  if (session.browser) await session.browser.close().catch(() => {});
  if (session.releaseSlot) session.releaseSlot();
  console.info("[Published Date] reused browser session closed");
  return true;
}

async function acquirePublishedDateBrowserSession(userId, storageState, chromiumDriver, acquireSlot) {
  if (browserSessionCreation) await browserSessionCreation;

  if (activeBrowserSession && activeBrowserSession.userId !== userId) {
    if (activeBrowserSession.busy) {
      throw createHttpError(429, "INSTAGRAM_BROWSER_CAPACITY", "The Instagram browser is currently processing another request. Please try again shortly.");
    }
    await closePublishedDateBrowserSession(activeBrowserSession);
  }

  if (activeBrowserSession && !activeBrowserSession.browser.isConnected()) {
    activeBrowserSession.busy = false;
    await closePublishedDateBrowserSession(activeBrowserSession);
  }

  if (activeBrowserSession) {
    if (activeBrowserSession.busy) {
      throw createHttpError(429, "INSTAGRAM_BROWSER_CAPACITY", "The Instagram browser is currently processing another request. Please try again shortly.");
    }
    if (activeBrowserSession.cleanupTimer) clearTimeout(activeBrowserSession.cleanupTimer);
    activeBrowserSession.cleanupTimer = null;
    activeBrowserSession.busy = true;
    return activeBrowserSession;
  }

  browserSessionCreation = (async () => {
    const releaseSlot = acquireSlot("published-date");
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
      console.info("[Published Date] launched reusable browser session");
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

function releasePublishedDateBrowserSession(session) {
  if (!session || activeBrowserSession !== session) return;
  session.busy = false;
  if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
  session.cleanupTimer = setTimeout(() => {
    closePublishedDateBrowserSession(session).catch(error => {
      console.warn("[Published Date] idle browser cleanup failed:", error.message);
    });
  }, BROWSER_SESSION_IDLE_MS);
  session.cleanupTimer.unref?.();
}

function createHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function openProfileReelsGrid(page, username) {
  const expectedPath = "/" + username + "/reels/";
  const expectedPathWithoutSlash = expectedPath.slice(0, -1);
  const currentPath = new URL(page.url()).pathname;
  if (
    currentPath.toLowerCase() === expectedPath.toLowerCase() ||
    currentPath.toLowerCase() === expectedPathWithoutSlash.toLowerCase()
  ) return;

  // Instagram can render the Reels tab as a link, a tab, or omit the link
  // from the initial DOM. Prefer clicking the exact profile tab when present.
  const reelsTab = page.locator(
    'a[href="' + expectedPath + '"], a[href="' + expectedPathWithoutSlash + '"], ' +
    'a[href^="' + expectedPath + '"], [role="tab"][href="' + expectedPath + '"]'
  ).first();

  let openedByClick = false;
  try {
    await reelsTab.waitFor({ state: "visible", timeout: 8000 });
    await reelsTab.click({ timeout: 10000 });
    await page.waitForTimeout(PAGE_SETTLE_MS);
    const clickedPath = new URL(page.url()).pathname.toLowerCase();
    openedByClick =
      clickedPath === expectedPath.toLowerCase() ||
      clickedPath === expectedPathWithoutSlash.toLowerCase();
  } catch {
    // Use the canonical Reels route below when Instagram does not expose
    // a clickable tab in its current responsive/experiment-specific layout.
  }

  if (!openedByClick) {
    const reelsUrl = "https://www.instagram.com" + expectedPath;
    console.info("[Published Date] Reels tab link unavailable; opening canonical profile Reels route", {
      username
    });
    await page.goto(reelsUrl, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS
    });
    await page.waitForTimeout(PAGE_SETTLE_MS);
  }

  const reelsGridPath = new URL(page.url()).pathname.toLowerCase();
  if (
    reelsGridPath !== expectedPath.toLowerCase() &&
    reelsGridPath !== expectedPathWithoutSlash.toLowerCase()
  ) {
    throw createHttpError(
      422,
      "INSTAGRAM_REELS_GRID_NOT_OPENED",
      "Instagram did not open this profile's Reels grid. Please retry later."
    );
  }

  console.info("[Published Date] opened profile Reels grid", {
    username,
    path: new URL(page.url()).pathname,
    method: openedByClick ? "tab_click" : "direct_route"
  });
}

async function findTargetReelInProfileGrid(page, shortcode) {
  const targetLink = page.locator(
    `a[href="/reel/${shortcode}/"], a[href="/p/${shortcode}/"], a[href*="/reel/${shortcode}/"], a[href*="/p/${shortcode}/"]`
  ).first();

  // First check the initially rendered grid without scrolling.
  try {
    await targetLink.waitFor({ state: "visible", timeout: 5000 });
    return { locator: targetLink, scrollAttempts: 0 };
  } catch {
    // The requested Reel may be further down in Instagram's lazy-loaded grid.
  }

  let unchangedBottomPasses = 0;
  let scrollAttempts = 0;

  for (let attempt = 1; attempt <= PROFILE_GRID_MAX_SCROLLS; attempt += 1) {
    scrollAttempts = attempt;
    const before = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return {
        top: scroller.scrollTop,
        height: scroller.scrollHeight,
        viewport: window.innerHeight
      };
    });

    await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      const step = Math.max(window.innerHeight * 0.8, 600);
      scroller.scrollTop = Math.min(scroller.scrollTop + step, scroller.scrollHeight);
    });
    await page.waitForTimeout(PROFILE_GRID_SCROLL_DELAY_MS);

    if (await targetLink.count() > 0 && await targetLink.isVisible().catch(() => false)) {
      return { locator: targetLink, scrollAttempts: attempt };
    }

    const after = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return {
        top: scroller.scrollTop,
        height: scroller.scrollHeight,
        viewport: window.innerHeight
      };
    });
    const atBottom = after.top + after.viewport >= after.height - 8;
    const noProgress = after.top <= before.top && after.height <= before.height;

    if (atBottom && noProgress) {
      unchangedBottomPasses += 1;
    } else {
      unchangedBottomPasses = 0;
    }

    // Stop when Instagram has reached the end and two further checks load nothing.
    if (unchangedBottomPasses >= 2) break;
  }

  if (await targetLink.count() > 0 && await targetLink.isVisible().catch(() => false)) {
    return { locator: targetLink, scrollAttempts };
  }

  return { locator: null, scrollAttempts };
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
  return async function scrapeInstagramPublishedDate(userId, reelUrl, username) {
    if (!userId || typeof userId !== "string") {
      throw createHttpError(401, "AUTHENTICATION_REQUIRED", "A verified ReelData user is required.");
    }

    const normalizedUsername = typeof username === "string"
      ? username.trim().replace(/^@+/, "")
      : "";
    if (!/^[A-Za-z0-9._]{1,30}$/.test(normalizedUsername)) {
      throw createHttpError(400, "INVALID_INSTAGRAM_USERNAME", "A valid Instagram username is required to locate this Reel on the profile.");
    }

    const targetShortcode = new URL(reelUrl).pathname.match(/^\/(?:reel|reels)\/([^/]+)/i)?.[1];
    if (!targetShortcode) {
      throw createHttpError(400, "INVALID_REEL_URL", "Please provide a valid Instagram Reel URL.");
    }

    const storageState = await readStorageState(userId);
    if (!storageState) {
      throw createHttpError(409, "INSTAGRAM_NOT_CONNECTED", "Connect your Instagram account before extracting a Reel publication date.");
    }

    const allCookies = Array.isArray(storageState.cookies) ? storageState.cookies : [];
    const instagramCookies = allCookies.filter(cookie => {
      const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
      return domain === "instagram.com" || domain.endsWith(".instagram.com");
    });
    console.info("[Published Date] restored session summary", {
      totalCookieCount: allCookies.length,
      instagramCookieCount: instagramCookies.length,
      sessionCookiePresent: instagramCookies.some(cookie => cookie.name === "sessionid" && Boolean(cookie.value)),
      instagramCookieNames: instagramCookies.map(cookie => cookie.name),
      instagramCookieDomains: [...new Set(instagramCookies.map(cookie => cookie.domain))],
      originCount: Array.isArray(storageState.origins) ? storageState.origins.length : 0
    });

    let session;
    let page;

    try {
      // Reuse one authenticated Chromium context across sequential Pub Run items.
      // The global capacity guard remains held for the lifetime of this context.
      session = await acquirePublishedDateBrowserSession(
        userId,
        storageState,
        chromiumDriver,
        acquireSlot
      );
      const context = session.context;
      page = await context.newPage();

      // Keep the free Render instance within its 512 MiB memory limit.
      // Instagram profile/Reels pages request large thumbnails and video files;
      // Pub Run only needs the document, scripts, styles, and timestamp DOM.
      // This was part of the earlier working scraper and does not change the
      // exact Reel click or publication-date extraction logic.
      if (typeof page.route === "function") {
        await page.route("**/*", route => {
          const resourceType = route.request().resourceType();
          if (["image", "media", "font"].includes(resourceType)) {
            return route.abort();
          }
          return route.continue();
        });
      }

      // Reproduce the successful local workflow automatically. Instagram
      // exposes the absolute publication date after opening the Reel from its
      // profile grid and opening the comments panel.
      const profileUrl = `https://www.instagram.com/${normalizedUsername}/`;
      const response = await page.goto(profileUrl, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS
      });

      const responseStatus = response?.status?.();
      if (responseStatus === 429) {
        throw createHttpError(429, "INSTAGRAM_RATE_LIMITED", "Instagram is temporarily rate-limiting this request. Please try again later.");
      }
      if (responseStatus === 404) {
        throw createHttpError(404, "INSTAGRAM_PROFILE_NOT_FOUND", "This Instagram profile could not be found.");
      }
      if (responseStatus && responseStatus >= 500) {
        throw createHttpError(503, "INSTAGRAM_UNAVAILABLE", "Instagram is temporarily unavailable. Please try again later.");
      }

      await page.waitForTimeout(PAGE_SETTLE_MS);

      const profileCurrentUrl = new URL(page.url());
      if (!["instagram.com", "www.instagram.com"].includes(profileCurrentUrl.hostname)) {
        throw createHttpError(502, "INSTAGRAM_UNEXPECTED_REDIRECT", "Instagram redirected the request to an unexpected page.");
      }
      if (profileCurrentUrl.pathname.startsWith("/accounts/login") ||
          profileCurrentUrl.pathname.startsWith("/accounts/challenge")) {
        throw createHttpError(409, "INSTAGRAM_REAUTH_REQUIRED", "Your Instagram connection needs attention. Reconnect your account and try again.");
      }

      // Explicitly click the profile's Reels tab before searching its grid.
      await openProfileReelsGrid(page, normalizedUsername);

      // Match the exact shortcode in the Reels grid, progressively scrolling
      // to lazy-load older Reels. Never open a nearby or recommended Reel.
      const gridLookup = await findTargetReelInProfileGrid(page, targetShortcode);
      const targetReelLink = gridLookup.locator;

      if (!targetReelLink) {
        console.warn("[Published Date] exact Reel not found after profile grid scan", {
          targetShortcode,
          scrollAttempts: gridLookup.scrollAttempts
        });
        throw createHttpError(
          422,
          "INSTAGRAM_REEL_NOT_IN_PROFILE_GRID",
          "Instagram did not show this Reel after checking the loaded profile grid. Please retry later."
        );
      }

      console.info("[Published Date] exact Reel found in profile grid", {
        targetShortcode,
        scrollAttempts: gridLookup.scrollAttempts
      });

      await targetReelLink.click({ timeout: 15000 });
      await page.waitForTimeout(PAGE_SETTLE_MS);

      const reelCurrentUrl = new URL(page.url());
      if (!["instagram.com", "www.instagram.com"].includes(reelCurrentUrl.hostname)) {
        throw createHttpError(502, "INSTAGRAM_UNEXPECTED_REDIRECT", "Instagram redirected the Reel to an unexpected page.");
      }

      // Match the verified local workflow: click the center of the Reel video,
      // then read all time[datetime] elements and isolate the two matching
      // publication timestamps outside comment links. Do not depend on an
      // accessible comments button, which Instagram may omit in headless mode.
      let domPublishedDate = null;
      try {
        const video = page.locator("video").first();
        await video.waitFor({ state: "visible", timeout: DATE_SELECTOR_WAIT_MS });
        const videoBox = await video.boundingBox();
        if (videoBox) {
          await page.mouse.click(
            videoBox.x + videoBox.width / 2,
            videoBox.y + videoBox.height / 2
          );
          await page.waitForTimeout(4000);
        }
      } catch {
        console.warn("[Published Date] Reel video click unavailable; checking rendered timestamps and verified metadata", {
          targetShortcode
        });
      }

      const nonCommentTimestamps = await page.locator("time[datetime]").evaluateAll(elements =>
        elements
          .filter(element => !element.closest('a[href*="/c/"]'))
          .map(element => element.getAttribute("datetime"))
          .filter(value => typeof value === "string" && value.trim())
      );
      const normalizedCandidates = nonCommentTimestamps
        .map(value => {
          const parsed = Date.parse(value);
          return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
        })
        .filter(Boolean);

      // Local tests consistently expose the Reel publication datetime twice.
      // Accept it only when exactly two non-comment values match; never guess
      // from a single timestamp or from comment timestamps.
      if (
        normalizedCandidates.length === 2 &&
        normalizedCandidates[0] === normalizedCandidates[1]
      ) {
        domPublishedDate = normalizedCandidates[0];
      }

      const rawPublishedDate = domPublishedDate;
      const normalized = normalizePublishedDate(rawPublishedDate, now());
      if (!normalized) {
        const diagnostics = await page.evaluate(() => {
          const bodyText = document.body?.innerText || "";
          return {
            finalUrl: location.href,
            title: document.title,
            readyState: document.readyState,
            bodyTextLength: bodyText.length,
            loginOrChallengeVisible: /log in|sign up|challenge|confirm it.s you|suspicious login|try again later/i.test(bodyText),
            timeElementCount: document.querySelectorAll("time").length,
            timeElements: [...document.querySelectorAll("time")].slice(0, 10).map(node => ({
              datetime: node.getAttribute("datetime"),
              title: node.getAttribute("title"),
              text: (node.textContent || "").trim().slice(0, 80)
            })),
            timeWithoutDatetimeCount: [...document.querySelectorAll("time")].filter(node => !node.hasAttribute("datetime")).length,
            videoElementCount: document.querySelectorAll("video").length,
            articleElementCount: document.querySelectorAll("article").length,
            mainElementPresent: Boolean(document.querySelector("main")),
            hasRenderedReelContent: bodyText.length > 500 || document.querySelectorAll("video").length > 0,
            publishedMetaCount: document.querySelectorAll('meta[property="article:published_time"], meta[property="og:video:release_date"], meta[name="date"]').length,
            jsonLdScriptCount: document.querySelectorAll('script[type="application/ld+json"]').length,
            hasTakenAtTimestamp: /"taken_at_timestamp"\s*:\s*\d{10,13}/.test(document.documentElement?.innerHTML || ""),
            bodyTextLength: bodyText.length
          };
        });
        console.warn("[Published Date] no publication timestamp found", {
          reelUrl,
          responseStatus: responseStatus ?? null,
          ...diagnostics,

        });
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
      if (page) await page.close().catch(() => {});
      if (session) releasePublishedDateBrowserSession(session);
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
  normalizePublishedDate,
  closePublishedDateBrowserSession
};
