const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");

const NAVIGATION_TIMEOUT_MS = 45000;
const MAX_REELS = 2;
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

function logMemoryUsage(stage, username) {
  const memory = process.memoryUsage();
  console.info("[Competitor Analysis] memory checkpoint", {
    stage,
    username: username || null,
    rssMb: Math.round(memory.rss / 1024 / 1024),
    heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
    externalMb: Math.round(memory.external / 1024 / 1024)
  });
}

async function installLightweightResourcePolicy(context) {
  await context.route("**/*", async route => {
    const resourceType = route.request().resourceType();
    if (["image", "media", "font"].includes(resourceType)) {
      return route.abort().catch(() => {});
    }
    return route.continue().catch(() => {});
  });
}

function createHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function normalizeInstagramProfileInput(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 2048) return null;
  const value = input.trim();
  let username = value.startsWith("@") ? value.slice(1) : value;

  if (/^https?:\/\//i.test(value)) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !["instagram.com", "www.instagram.com"].includes(url.hostname.toLowerCase())) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 1) return null;
    username = parts[0];
  } else if (value.includes("/") || value.includes("?") || value.includes("#")) {
    return null;
  }

  if (!USERNAME_PATTERN.test(username)) return null;
  const normalizedUsername = username.toLowerCase();
  if (["accounts", "explore", "reels", "reel", "p", "tv", "direct", "about"].includes(normalizedUsername)) {
    return null;
  }
  return {
    username: normalizedUsername,
    profileUrl: "https://www.instagram.com/" + normalizedUsername + "/"
  };
}

function firstNumber(...values) {
  for (const value of values) {
    if (Number.isFinite(value) && value >= 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function parseInstagramCount(value) {
  if (typeof value !== "string") return null;
  const match = value.replace(/,/g, "").match(/([\d.]+)\s*([KMB])?/i);
  if (!match) return null;
  const multiplier = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] || "").toUpperCase()] || 1;
  const count = Number(match[1]) * multiplier;
  return Number.isFinite(count) ? Math.round(count) : null;
}

function normalizeProfileData(raw, requestedUsername) {
  if (!raw || typeof raw !== "object") return null;
  const user = raw.user || raw;
  if (typeof user.username !== "string" || user.username.toLowerCase() !== requestedUsername.toLowerCase()) {
    return null;
  }

  const reels = Array.isArray(raw.reels) ? raw.reels : [];
  const normalizedReels = reels
    .filter(item => item && typeof item.shortcode === "string" && /^[A-Za-z0-9_-]+$/.test(item.shortcode))
    .slice(0, MAX_REELS)
    .map(item => ({
      shortcode: item.shortcode,
      url: "https://www.instagram.com/reel/" + item.shortcode + "/",
      viewCount: firstNumber(item.video_view_count, item.play_count, item.view_count)
    }));

  // Keep the competitor-analysis result limited to the requested metrics.
  return {
    username: user.username,
    followerCount: firstNumber(user.follower_count, user.followers_count, user.edge_followed_by?.count),
    reels: normalizedReels
  };
}

async function readProfileFromPage(page, requestedUsername) {
  // Prefer the rendered profile header and Reel links. Avoid parsing Instagram's
  // large embedded GraphQL/script payloads, which create a high memory spike on
  // Render's 512 MiB instance and are not needed for the requested output.
  return page.evaluate((expectedUsername) => {
    const headerText = document.querySelector("header")?.innerText || "";
    const description = document.querySelector('meta[property="og:description"]')?.content || "";
    const title = document.querySelector('meta[property="og:title"]')?.content ||
      document.title || "";

    const parseCount = value => {
      if (typeof value !== "string") return null;
      const match = value.replace(/,/g, "").match(/^([\d.]+)\s*([KMB])?$/i);
      if (!match) return null;
      const multiplier = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] || "").toUpperCase()] || 1;
      const count = Number(match[1]) * multiplier;
      return Number.isFinite(count) ? Math.round(count) : null;
    };

    const followerMatch =
      headerText.match(/([\d,.]+\s*[KMB]?)\s+followers?/i) ||
      description.match(/([\d,.]+\s*[KMB]?)\s+followers?/i);
    const followerCount = parseCount(followerMatch?.[1]);

    const reelLinks = [...document.querySelectorAll('a[href*="/reel/"]')]
      .map(anchor => {
        const match = (anchor.getAttribute("href") || "").match(/\/reel\/([A-Za-z0-9_-]+)\/?/);
        return match ? { shortcode: match[1] } : null;
      })
      .filter(Boolean);
    const uniqueReels = [...new Map(reelLinks.map(item => [item.shortcode, item])).values()]
      .slice(0, 2);

    const usernameMatch = title.match(/\(@?([A-Za-z0-9._]+)\)/);
    const visibleUsername = usernameMatch?.[1]?.toLowerCase();
    const pageUsername = location.pathname.split("/").filter(Boolean)[0]?.toLowerCase();
    if (pageUsername !== expectedUsername.toLowerCase() ||
        (visibleUsername && visibleUsername !== expectedUsername.toLowerCase())) {
      return null;
    }

    return {
      user: {
        username: expectedUsername,
        follower_count: followerCount,
        followers_count: followerCount
      },
      reels: uniqueReels
    };
  }, requestedUsername);
}

async function readLatestTwoReelsFromProfile(page, profileUrl, profileReels = []) {
  const reelsUrl = new URL("reels/", profileUrl).toString();
  let gridLinks = [];

  // Instagram sometimes hydrates the profile header but withholds the separate
  // /reels/ grid. Keep the profile-page Reel links as a fallback instead of
  // returning an empty result in that case.
  try {
    await page.goto(reelsUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    // Match the successful local Chrome test: allow Instagram up to seven
    // seconds to hydrate the Reels grid before reading its Reel anchors.
    await page.waitForTimeout(7000);
    await page.locator('a[href*="/reel/"]').first()
      .waitFor({ state: "attached", timeout: 1500 }).catch(() => {});
    gridLinks = await page.locator('a[href*="/reel/"]').evaluateAll(anchors =>
      anchors.map(anchor => {
        const href = anchor.href || anchor.getAttribute("href") || "";
        const match = href.match(/\/reel\/([A-Za-z0-9_-]+)\/?/);
        return match ? { shortcode: match[1], url: "https://www.instagram.com/reel/" + match[1] + "/" } : null;
      }).filter(Boolean)
    );
  } catch {
    // Continue with links already extracted from the profile page.
  }

  const reelsPageDiagnostics = await page.evaluate(() => ({
    title: (document.title || "").slice(0, 120),
    pathname: location.pathname,
    hasLoginForm: Boolean(document.querySelector('input[name="username"]')),
    hasChallengeText: /challenge|confirm it.s you|suspicious login/i.test(document.body?.innerText || ""),
    reelAnchorCount: document.querySelectorAll('a[href*="/reel/"]').length,
    reelsAnchorCount: document.querySelectorAll('a[href*="/reels/"]').length
  })).catch(() => ({ unavailable: true }));

  const fallbackLinks = Array.isArray(profileReels)
    ? profileReels
        .filter(item => item && typeof item.shortcode === "string" && /^[A-Za-z0-9_-]+$/.test(item.shortcode))
        .map(item => ({ ...item, url: "https://www.instagram.com/reel/" + item.shortcode + "/" }))
    : [];
  const unique = [...new Map([...gridLinks, ...fallbackLinks].map(item => [item.shortcode, item])).values()]
    .slice(0, MAX_REELS);

  console.info("[Competitor Analysis] reels extraction diagnostics", {
    profileFallbackCount: fallbackLinks.length,
    reelsGridCount: gridLinks.length,
    selectedCount: unique.length,
    ...reelsPageDiagnostics
  });

  // Match the locally tested script: open each of the two newest Reel links
  // and read the text surrounding Instagram's View Count Icon.
  for (const reel of unique) {
    try {
      await page.goto(reel.url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
      // Give the authenticated Reel page time to hydrate its view-count
      // control, as in the successful local Chrome workflow.
      await page.waitForTimeout(7000);
      await page.locator('svg[aria-label="View Count Icon"]').first()
        .waitFor({ state: "attached", timeout: 3000 }).catch(() => {});
      const countText = await page.locator('svg[aria-label="View Count Icon"]').first().evaluate(svg => {
        let node = svg;
        for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
          const text = (node.innerText || node.textContent || "")
            .replace(/View Count Icon/gi, "").replace(/\s+/g, " ").trim();
          if (text && /[0-9,.]+\s*[KMB]?/i.test(text)) return text;
        }
        return "";
      }).catch(() => "");
      reel.view_count = parseInstagramCount(countText);
      console.info("[Competitor Analysis] Reel view-count diagnostics", {
        shortcode: reel.shortcode,
        viewCountIconFound: await page.locator('svg[aria-label="View Count Icon"]').count().catch(() => 0),
        countTextFound: Boolean(countText),
        parsedViewCount: reel.view_count
      });
    } catch (error) {
      reel.view_count = null;
      console.warn("[Competitor Analysis] Reel view-count extraction failed", {
        shortcode: reel.shortcode,
        errorName: error?.name || "UnknownError"
      });
    } finally {
      logMemoryUsage("after-reel-extraction");
      // Release the Reel document before loading the next one.
      await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
    }
  }
  return unique;
}

async function analyzeInstagramCompetitor(userId, input) {
  const target = normalizeInstagramProfileInput(input);
  if (!target) throw createHttpError(400, "INVALID_INSTAGRAM_PROFILE", "Enter a valid Instagram username or profile URL.");

  const storageState = await loadStorageState(userId);
  if (!storageState) {
    throw createHttpError(409, "INSTAGRAM_NOT_CONNECTED", "Connect your Instagram account before analyzing competitors.");
  }

  let browser;
  let context;
  let releaseSlot;
  logMemoryUsage("analysis-start", target.username);
  try {
    releaseSlot = acquireBrowserSlot("competitor-analysis");
    browser = await chromium.launch({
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
      viewport: { width: 1024, height: 700 },
      deviceScaleFactor: 1,
      locale: "en-US",
      serviceWorkers: "block",
      reducedMotion: "reduce"
    });
    await installLightweightResourcePolicy(context);
    const page = await context.newPage();
    const response = await page.goto(target.profileUrl, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS
    });
    logMemoryUsage("profile-loaded", target.username);

    const status = response?.status();
    if (status === 429) {
      throw createHttpError(429, "INSTAGRAM_RATE_LIMITED", "Instagram is temporarily rate-limiting this request. Please try again later.");
    }
    if (status === 404) {
      throw createHttpError(404, "INSTAGRAM_PROFILE_NOT_FOUND", "That Instagram profile could not be found.");
    }
    if (status && status >= 500) {
      throw createHttpError(503, "INSTAGRAM_UNAVAILABLE", "Instagram is temporarily unavailable. Please try again later.");
    }

    const currentUrl = new URL(page.url());
    if (!["instagram.com", "www.instagram.com"].includes(currentUrl.hostname)) {
      throw createHttpError(502, "INSTAGRAM_UNEXPECTED_REDIRECT", "Instagram redirected the request to an unexpected page.");
    }
    if (/^\/accounts\/(login|challenge)/.test(currentUrl.pathname)) {
      throw createHttpError(409, "INSTAGRAM_REAUTH_REQUIRED", "Your Instagram connection needs attention. Reconnect your account and try again.");
    }

    // The locally verified persistent Chrome test waited seven seconds
    // before querying a[href*="/reel/"]. Match that hydration window here.
    await page.waitForTimeout(7000);
    const profileDiagnostics = await page.evaluate(() => ({
      title: (document.title || "").slice(0, 120),
      pathname: location.pathname,
      hasLoginForm: Boolean(document.querySelector('input[name="username"]')),
      hasChallengeText: /challenge|confirm it.s you|suspicious login/i.test(document.body?.innerText || ""),
      reelAnchorCount: document.querySelectorAll('a[href*="/reel/"]').length,
      reelsAnchorCount: document.querySelectorAll('a[href*="/reels/"]').length,
      scriptCount: document.scripts.length,
      metaDescriptionLength: document.querySelector('meta[property="og:description"]')?.content?.length || 0
    })).catch(() => ({ unavailable: true }));
    const sessionCookies = await context.cookies("https://www.instagram.com").catch(() => []);
    console.info("[Competitor Analysis] profile page diagnostics", {
      username: target.username,
      httpStatus: status ?? null,
      hasSessionCookie: sessionCookies.some(cookie => cookie.name === "sessionid" && Boolean(cookie.value)),
      ...profileDiagnostics
    });
    await page.locator('a[href*="/reel/"]').first()
      .waitFor({ state: "attached", timeout: 1500 }).catch(() => {});
    // Step 1: read the profile header and follower count before opening Reels.
    const raw = await readProfileFromPage(page, target.username);
    const analysis = normalizeProfileData(raw, target.username);
    console.info("[Competitor Analysis] profile metric extraction diagnostics", {
      username: target.username,
      profileDataFound: Boolean(raw),
      followerCountFound: Number.isFinite(analysis?.followerCount),
      followerCount: analysis?.followerCount ?? null,
      embeddedReelCount: analysis?.reels?.length ?? 0
    });
    logMemoryUsage("profile-parsed", target.username);
    if (!analysis) {
      throw createHttpError(422, "INSTAGRAM_PROFILE_DATA_UNAVAILABLE", "Instagram did not provide profile details. The account may be private, unavailable, or temporarily restricted.");
    }

    // Step 2: visit the Reels tab, select the newest two links, then open each
    // Reel to read its visible View Count Icon, matching the verified local script.
    const latestReels = await readLatestTwoReelsFromProfile(page, target.profileUrl, analysis.reels);
    const enrichedReels = latestReels.map((reel, index) => {
      const embedded = analysis.reels.find(item => item.shortcode === reel.shortcode);
      return {
        ...(embedded || {}),
        ...reel,
        url: reel.url,
        viewCount: reel.view_count ?? embedded?.viewCount ?? null
      };
    });

    return {
      profileUrl: target.profileUrl,
      analyzedAt: new Date().toISOString(),
      ...analysis,
      reels: enrichedReels.slice(0, MAX_REELS)
    };
  } catch (error) {
    if (error.status) throw error;
    if (error.name === "TimeoutError") {
      throw createHttpError(504, "INSTAGRAM_TIMEOUT", "Instagram took too long to load this profile. Please try again.");
    }
    throw createHttpError(502, "INSTAGRAM_ANALYSIS_FAILED", "Unable to analyze this Instagram profile right now.");
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    logMemoryUsage("analysis-cleanup", target.username);
    if (releaseSlot) releaseSlot();
  }
}

module.exports = {
  analyzeInstagramCompetitor,
  normalizeInstagramProfileInput,
  normalizeProfileData,
  parseInstagramCount
};
