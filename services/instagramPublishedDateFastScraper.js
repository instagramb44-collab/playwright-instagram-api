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

function summarizeFastSessionState(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  const instagramCookies = cookies.filter(cookie => {
    const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
    return domain === "instagram.com" || domain.endsWith(".instagram.com");
  });

  return {
    totalCookieCount: cookies.length,
    instagramCookieCount: instagramCookies.length,
    sessionCookiePresent: instagramCookies.some(cookie =>
      cookie.name === "sessionid" && Boolean(cookie.value)
    ),
    instagramCookieNames: [...new Set(instagramCookies.map(cookie => String(cookie.name || "").slice(0, 80)))],
    instagramCookieDomains: [...new Set(instagramCookies.map(cookie => String(cookie.domain || "").slice(0, 120)))],
    originCount: Array.isArray(storageState?.origins) ? storageState.origins.length : 0
  };
}


function safeGraphqlOperationLabel(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || !/^[A-Za-z0-9_.$-]+$/.test(trimmed)) return null;
  return trimmed;
}

function summarizeGraphqlRequest(request, responseUrl) {
  let operationLabel = null;
  let operationLabelSource = null;
  let requestFormat = "none";

  const accept = (value, source) => {
    const safe = safeGraphqlOperationLabel(value);
    if (safe && !operationLabel) {
      operationLabel = safe;
      operationLabelSource = source;
    }
  };

  try {
    const url = new URL(responseUrl);
    accept(url.searchParams.get("operationName"), "url-operationName");
  } catch {}

  let postData = null;
  try {
    if (typeof request.postData === "function") postData = request.postData();
  } catch {}

  if (typeof postData === "string" && postData.length > 0 && postData.length <= 65536) {
    try {
      const parsed = JSON.parse(postData);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        requestFormat = "json";
        accept(parsed.operationName, "json-operationName");
        accept(parsed.fb_api_req_friendly_name, "json-friendly-name");
      }
    } catch {
      try {
        const params = new URLSearchParams(postData);
        if ([...params.keys()].length > 0) {
          requestFormat = "form";
          accept(params.get("operationName"), "form-operationName");
          accept(params.get("fb_api_req_friendly_name"), "form-friendly-name");
        }
      } catch {}
    }
  }

  return {
    graphqlOperationLabel: operationLabel,
    graphqlOperationLabelSource: operationLabelSource,
    graphqlRequestFormat: requestFormat
  };
}

function summarizeFastRequest(request) {
  try {
    const parsedUrl = new URL(request.url());
    const hostname = parsedUrl.hostname.toLowerCase();
    if (
      hostname !== "instagram.com" &&
      hostname !== "www.instagram.com" &&
      !hostname.endsWith(".instagram.com")
    ) return null;

    const summary = {
      hostname,
      path: parsedUrl.pathname.slice(0, 180),
      method: typeof request.method === "function" ? request.method() : "unknown",
      resourceType: typeof request.resourceType === "function" ? request.resourceType() : "unknown"
    };
    if (/graphql/i.test(parsedUrl.pathname)) {
      Object.assign(summary, summarizeGraphqlRequest(request, request.url()));
    }
    return summary;
  } catch {
    return null;
  }
}

function summarizeFastPayloadShape(data, targetShortcode, limits = {}) {
  const maxNodes = limits.maxNodes || 2000;
  const maxSamples = limits.maxSamples || 12;
  const shortcodeFields = new Set(["code", "shortcode", "short_code"]);
  const timestampFields = new Set([
    "taken_at_timestamp", "taken_at", "published_at", "date_published",
    "upload_date", "created_at", "timestamp", "created_time"
  ]);
  const summary = { nodeCount: 0, truncated: false, objectSamples: [], shortcodeFieldPaths: [], timestampFieldPaths: [], targetShortcodePresent: false };
  function visit(value, path, depth) {
    if (!value || typeof value !== "object") return;
    if (summary.nodeCount >= maxNodes || depth > 40) { summary.truncated = true; return; }
    summary.nodeCount += 1;
    if (Array.isArray(value)) {
      if (summary.objectSamples.length < maxSamples) summary.objectSamples.push({ path, kind: "array", length: value.length });
      for (let index = 0; index < value.length; index += 1) {
        visit(value[index], path + "[" + index + "]", depth + 1);
        if (summary.nodeCount >= maxNodes) break;
      }
      return;
    }
    const keys = Object.keys(value);
    if (summary.objectSamples.length < maxSamples) summary.objectSamples.push({ path, kind: "object", keys: keys.slice(0, 30), keyCount: keys.length });
    for (const key of keys) {
      const child = value[key];
      const childPath = path ? path + "." + key : key;
      if (shortcodeFields.has(key)) {
        if (summary.shortcodeFieldPaths.length < 30) summary.shortcodeFieldPaths.push(childPath);
        if (typeof child === "string" && child === targetShortcode) summary.targetShortcodePresent = true;
      }
      if (timestampFields.has(key) && summary.timestampFieldPaths.length < 30) {
        summary.timestampFieldPaths.push({ path: childPath, valueType: child === null ? "null" : Array.isArray(child) ? "array" : typeof child });
      }
      if (child && typeof child === "object") visit(child, childPath, depth + 1);
      if (summary.nodeCount >= maxNodes) { summary.truncated = true; break; }
    }
  }
  visit(data, "$", 0);
  return summary;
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



const FAST_PROFILE_GRID_MAX_SCROLLS = 12;
const FAST_PROFILE_GRID_SCROLL_DELAY_MS = 900;

async function openFastProfileReelsGrid(page, username) {
  const expectedPath = "/" + username + "/reels/";
  const expectedPathWithoutSlash = expectedPath.slice(0, -1);
  const currentPath = new URL(page.url()).pathname.toLowerCase();
  if (currentPath === expectedPath.toLowerCase() || currentPath === expectedPathWithoutSlash.toLowerCase()) {
    return;
  }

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
    // Fall back to the canonical Reels route when the tab is not exposed.
  }

  if (!openedByClick) {
    await page.goto("https://www.instagram.com" + expectedPath, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS
    });
    await page.waitForTimeout(PAGE_SETTLE_MS);
  }

  const finalPath = new URL(page.url()).pathname.toLowerCase();
  if (finalPath !== expectedPath.toLowerCase() && finalPath !== expectedPathWithoutSlash.toLowerCase()) {
    throw createHttpError(422, "INSTAGRAM_REELS_GRID_NOT_OPENED", "Instagram did not open this profile's Reels grid.");
  }
}

async function findFastTargetReelInProfileGrid(page, shortcode) {
  const targetLink = page.locator(
    'a[href="/reel/' + shortcode + '/"], a[href="/p/' + shortcode + '/"], ' +
    'a[href*="/reel/' + shortcode + '/"], a[href*="/p/' + shortcode + '/"]'
  ).first();

  try {
    await targetLink.waitFor({ state: "visible", timeout: 5000 });
    return { locator: targetLink, scrollAttempts: 0 };
  } catch {
    // Continue scrolling to load older entries.
  }

  let unchangedBottomPasses = 0;
  let scrollAttempts = 0;
  for (let attempt = 1; attempt <= FAST_PROFILE_GRID_MAX_SCROLLS; attempt += 1) {
    scrollAttempts = attempt;
    const before = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return { top: scroller.scrollTop, height: scroller.scrollHeight, viewport: window.innerHeight };
    });
    await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      const step = Math.max(window.innerHeight * 0.8, 600);
      scroller.scrollTop = Math.min(scroller.scrollTop + step, scroller.scrollHeight);
    });
    await page.waitForTimeout(FAST_PROFILE_GRID_SCROLL_DELAY_MS);

    if (await targetLink.count() > 0 && await targetLink.isVisible().catch(() => false)) {
      return { locator: targetLink, scrollAttempts };
    }

    const after = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      return { top: scroller.scrollTop, height: scroller.scrollHeight, viewport: window.innerHeight };
    });
    const atBottom = after.top + after.viewport >= after.height - 8;
    const noProgress = after.top <= before.top && after.height <= before.height;
    unchangedBottomPasses = atBottom && noProgress ? unchangedBottomPasses + 1 : 0;
    if (unchangedBottomPasses >= 2) break;
  }

  if (await targetLink.count() > 0 && await targetLink.isVisible().catch(() => false)) {
    return { locator: targetLink, scrollAttempts };
  }
  return { locator: null, scrollAttempts };
}

async function readExactFastReelDomTimestamp(page, shortcode) {
  const currentUrl = new URL(page.url());
  const exactReelPath = new RegExp("^/(?:reel|reels|p)/" + shortcode + "/?$", "i");
  if (
    !["instagram.com", "www.instagram.com"].includes(currentUrl.hostname) ||
    !exactReelPath.test(currentUrl.pathname)
  ) {
    return null;
  }

  const datetime = await page.locator("time[datetime]").first()
    .getAttribute("datetime")
    .catch(() => null);
  if (typeof datetime !== "string" || !datetime.trim()) return null;
  return normalizeFastTimestamp(datetime);
}

async function openExactFastReelFromProfileGrid(page, username, shortcode) {
  const profileResponse = await page.goto("https://www.instagram.com/" + username + "/", {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS
  });
  const status = profileResponse?.status?.();
  if (status === 429) {
    throw createHttpError(429, "INSTAGRAM_RATE_LIMITED", "Instagram is temporarily rate-limiting this request. Please try again later.");
  }
  if (status === 404) {
    throw createHttpError(404, "INSTAGRAM_PROFILE_NOT_FOUND", "This Instagram profile could not be found.");
  }
  if (status && status >= 500) {
    throw createHttpError(503, "INSTAGRAM_UNAVAILABLE", "Instagram is temporarily unavailable. Please try again later.");
  }
  await page.waitForTimeout(PAGE_SETTLE_MS);

  const profileUrl = new URL(page.url());
  if (!["instagram.com", "www.instagram.com"].includes(profileUrl.hostname)) {
    throw createHttpError(502, "INSTAGRAM_UNEXPECTED_REDIRECT", "Instagram redirected to an unexpected page.");
  }
  if (profileUrl.pathname.startsWith("/accounts/login") || profileUrl.pathname.startsWith("/accounts/challenge")) {
    throw createHttpError(409, "INSTAGRAM_REAUTH_REQUIRED", "Your Instagram connection needs attention. Reconnect and try again.");
  }

  await openFastProfileReelsGrid(page, username);
  const lookup = await findFastTargetReelInProfileGrid(page, shortcode);
  if (!lookup.locator) {
    console.warn("[Published Date Fast] exact Reel not found in creator Reels grid", {
      shortcode,
      scrollAttempts: lookup.scrollAttempts
    });
    return false;
  }

  console.info("[Published Date Fast] exact Reel found in creator Reels grid", {
    shortcode,
    scrollAttempts: lookup.scrollAttempts
  });
  await lookup.locator.click({ timeout: 15000 });
  await page.waitForTimeout(PAGE_SETTLE_MS);

  const reelUrl = new URL(page.url());
  const exactReelPath = new RegExp("^/(?:reel|reels|p)/" + shortcode + "/?$", "i");
  if (!["instagram.com", "www.instagram.com"].includes(reelUrl.hostname) ||
      !exactReelPath.test(reelUrl.pathname)) {
    throw createHttpError(422, "INSTAGRAM_EXACT_REEL_NOT_OPENED", "Instagram did not open the exact requested Reel.");
  }

  // Trigger the exact Reel's media interaction, as in the separately maintained
  // Slow workflow, without changing or calling that scraper.
  try {
    const video = page.locator("video").first();
    await video.waitFor({ state: "visible", timeout: 5000 });
    const videoBox = await video.boundingBox();
    if (videoBox) {
      await page.mouse.click(videoBox.x + videoBox.width / 2, videoBox.y + videoBox.height / 2);
      await page.waitForTimeout(4000);
    }
  } catch {
    // The exact Reel was opened; response capture can still succeed without video.
  }
  return true;
}

function createInstagramPublishedDateFastScraper({
  chromium: chromiumDriver,
  loadStorageState: readStorageState,
  acquireBrowserSlot: acquireSlot,
  now = Date.now
}) {
  return async function scrapeInstagramPublishedDateFast(userId, reelUrl, username) {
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

    // Safe session diagnostics only: never log cookie values or origin URLs.
    console.info(
      "[Published Date Fast] restored session summary",
      JSON.stringify(summarizeFastSessionState(storageState))
    );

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

      const blockedResourceDiagnostics = { image: 0, media: 0, font: 0 };
      const unblockedResourceDiagnostics = { image: 0, media: 0, font: 0 };
      // Temporary diagnostic exception is opt-in and limited to the two confirmed test Reels.
      const diagnosticUnblockResources =
        process.env.REELDATA_FAST_DIAGNOSTIC_UNBLOCK_RESOURCES === "true" &&
        new Set(["DgXqRrANFnX", "DffSMDiIvY3"]).has(targetShortcode);
      const requestDiagnostics = {
        seen: 0,
        instagram: 0,
        byResourceType: {},
        graphqlRequestCount: 0,
        graphqlRequests: [],
        failedByResourceType: {}
      };

      if (typeof page.route === "function") {
        await page.route("**/*", route => {
          const resourceType = route.request().resourceType();
          if (["image", "media", "font"].includes(resourceType)) {
            if (diagnosticUnblockResources) {
              unblockedResourceDiagnostics[resourceType] += 1;
              return route.continue();
            }
            blockedResourceDiagnostics[resourceType] += 1;
            return route.abort();
          }
          return route.continue();
        });
      }

      const onRequest = request => {
        const summary = summarizeFastRequest(request);
        if (!summary) return;
        requestDiagnostics.seen += 1;
        requestDiagnostics.instagram += 1;
        requestDiagnostics.byResourceType[summary.resourceType] =
          (requestDiagnostics.byResourceType[summary.resourceType] || 0) + 1;
        if (/graphql/i.test(summary.path)) {
          requestDiagnostics.graphqlRequestCount += 1;
          if (requestDiagnostics.graphqlRequests.length < 30) {
            requestDiagnostics.graphqlRequests.push(summary);
          }
        }
      };
      const onRequestFailed = request => {
        const summary = summarizeFastRequest(request);
        if (!summary) return;
        requestDiagnostics.failedByResourceType[summary.resourceType] =
          (requestDiagnostics.failedByResourceType[summary.resourceType] || 0) + 1;
      };
      page.on("request", onRequest);
      page.on("requestfailed", onRequestFailed);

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
            const parsedResponseUrl = new URL(responseUrl);
            if (
              parsedResponseUrl.hostname !== "instagram.com" &&
              parsedResponseUrl.hostname !== "www.instagram.com" &&
              !parsedResponseUrl.hostname.endsWith(".instagram.com")
            ) return;

            // Instagram changes GraphQL/API endpoint paths frequently. Inspect
            // bounded JSON-like responses from any Instagram endpoint rather
            // than requiring the URL to contain a known keyword.
            const request = response.request();
            const requestResourceType = request.resourceType();
            if (!["document", "fetch", "xhr"].includes(requestResourceType)) return;

            const headers = response.headers();
            const contentType = String(headers["content-type"] || "").split(";")[0];
            if (!/json|javascript|text\/plain/i.test(contentType)) return;

            responseDiagnostics.eligible += 1;
            const summary = {
              path: parsedResponseUrl.pathname.slice(0, 180),
              status: response.status(),
              method: typeof request.method === "function" ? request.method() : "unknown",
              resourceType: requestResourceType,
              contentType: contentType.slice(0, 80),
              parsed: false,
              parseFailed: false,
              exactShortcodeMatchCount: 0
            };
            if (/graphql/i.test(parsedResponseUrl.pathname)) {
              Object.assign(summary, summarizeGraphqlRequest(request, responseUrl));
            }
            if (responseSummaries.length < 40) responseSummaries.push(summary);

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
            summary.payloadShape = summarizeFastPayloadShape(payload, targetShortcode);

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
        page.off("request", onRequest);
        page.off("requestfailed", onRequestFailed);
      } else if (typeof page.removeListener === "function") {
        page.removeListener("response", onResponse);
        page.removeListener("request", onRequest);
        page.removeListener("requestfailed", onRequestFailed);
      }
      await Promise.allSettled([...responseTasks]);

      // If direct navigation produced no exact target timestamp, use the
      // already-supplied creator username to open only the exact Reel in the
      // profile Reels grid. The same response listener and exact-shortcode
      // parser remain active for this second navigation.
      const normalizedUsername = typeof username === "string"
        ? username.trim().replace(/^@+/, "")
        : "";
      let profileGridFallbackAttempted = false;
      let profileGridFallbackFound = false;
      if (matchedDates.size === 0 && /^[A-Za-z0-9._]{1,30}$/.test(normalizedUsername)) {
        profileGridFallbackAttempted = true;
        if (typeof page.off === "function") page.off("response", onResponse);
        else if (typeof page.removeListener === "function") page.removeListener("response", onResponse);
        page.on("response", onResponse);
        try {
          profileGridFallbackFound = await openExactFastReelFromProfileGrid(page, normalizedUsername, targetShortcode);
        } finally {
          if (typeof page.off === "function") page.off("response", onResponse);
          else if (typeof page.removeListener === "function") page.removeListener("response", onResponse);
          await Promise.allSettled([...responseTasks]);
        }
      }

      // The existing Slow workflow confirms Instagram can render the exact
      // Reel publication time in a time[datetime] element after opening the
      // Reel from the creator grid and interacting with its video. Fast now
      // reads that same DOM value, but only while the browser is on the exact
      // requested shortcode route. Network extraction remains the first choice.
      let domTimestampCaptured = false;
      if (matchedDates.size === 0 && profileGridFallbackFound) {
        const domPublishedDate = await readExactFastReelDomTimestamp(page, targetShortcode);
        if (domPublishedDate) {
          matchedDates.add(domPublishedDate);
          domTimestampCaptured = true;
        }
      }

      const finalPageDiagnostics = await page.evaluate(() => {
        const bodyText = document.body?.innerText || "";
        const title = document.title || "";
        return {
          title: title.slice(0, 120),
          readyState: document.readyState,
          bodyTextLength: bodyText.length,
          loginOrChallengeVisible: /log in|sign up|challenge|confirm it.s you|suspicious login|try again later/i.test(bodyText),
          loginFormVisible: Boolean(document.querySelector('form[action*="login"], input[name="username"], input[name="password"]')),
          videoElementCount: document.querySelectorAll("video").length,
          timeElementCount: document.querySelectorAll("time").length
        };
      }).catch(() => ({ inspectionFailed: true }));
      const finalPageUrl = (() => {
        try {
          const url = new URL(page.url());
          return { hostname: url.hostname, pathname: url.pathname.slice(0, 180) };
        } catch {
          return { hostname: "unknown", pathname: "unknown" };
        }
      })();
      const navigationResponseSummary = response ? (() => {
        const request = typeof response.request === "function" ? response.request() : null;
        const requestSummary = request ? summarizeFastRequest(request) : null;
        return {
          status: response.status(),
          request: requestSummary
            ? { hostname: requestSummary.hostname, path: requestSummary.path, method: requestSummary.method, resourceType: requestSummary.resourceType }
            : null
        };
      })() : null;

      // Serialize only redacted diagnostics. No cookie values, request variables,
      // page body text, captions, response values, or timestamp values are logged.
      console.info(
        "[Published Date Fast] Instagram response diagnostics",
        JSON.stringify({
          shortcode: targetShortcode,
          finalPageUrl,
          finalPage: finalPageDiagnostics,
          navigationResponse: navigationResponseSummary,
          requestDiagnostics,
          blockedResourceDiagnostics,
          unblockedResourceDiagnostics,
          diagnosticUnblockResources,
          profileGridFallbackAttempted,
          profileGridFallbackFound,
          domTimestampCaptured,
          ...responseDiagnostics,
          uniqueExactTimestamps: matchedDates.size,
          timestampFields: FAST_TIMESTAMP_FIELDS,
          responseSummaries
        })
      );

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

      if (matchedDates.size !== 1) {
        return {
          reelUrl: normalizedUrl,
          shortcode: targetShortcode,
          publishedDate: null,
          ageHours: null,
          status: "unavailable",
          reason: matchedDates.size === 0
            ? (profileGridFallbackAttempted
              ? "No exact Reel publication timestamp was found after checking the creator Reels grid."
              : "No exact Reel publication timestamp was present in Instagram data responses.")
            : "Instagram returned conflicting timestamps for the exact Reel."
        };
      }

      const [rawPublishedDate] = matchedDates;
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
        extractionSource: "FAST"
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
  summarizeFastPayloadShape,
  summarizeFastSessionState,
  summarizeGraphqlRequest,
  summarizeFastRequest
};