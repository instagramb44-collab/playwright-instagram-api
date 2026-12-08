const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");

const NAVIGATION_TIMEOUT_MS = 45000;
const MAX_REELS = 2;
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;

function summarizeStorageState(state) {
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  const instagramCookies = cookies.filter(cookie => /(^|\\.)instagram\\.com$/i.test(cookie.domain || ""));
  return {
    cookieCount: cookies.length,
    instagramCookieCount: instagramCookies.length,
    sessionCookiePresent: instagramCookies.some(cookie => cookie.name === "sessionid" && Boolean(cookie.value)),
    originCount: origins.length,
    localStorageEntryCount: origins.reduce((total, origin) =>
      total + (Array.isArray(origin.localStorage) ? origin.localStorage.length : 0), 0)
  };
}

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

async function readProfileAndLatestTwoReels(page, username, profileUrl) {
  // Open the exact page used by the previously successful local script.
  // Followers and the latest two Reel cards are read from this one rendered page.
  const reelsPageUrl = new URL("reels/", profileUrl).toString();
  const response = await page.goto(reelsPageUrl, {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS
  });

  // Allow Instagram to begin rendering, then wait for the required data.
  // The total wait after navigation is capped at 34 seconds.
  const initialWaitMs = 3000 + Math.floor(Math.random() * 4001);
  await page.waitForTimeout(initialWaitMs);

  try {
    await page.waitForFunction(() => {
      const headerText = document.querySelector("header")?.innerText || "";
      const followerSources = [
        headerText,
        document.querySelector('meta[property="og:description"]')?.content || "",
        document.querySelector('meta[name="description"]')?.content || ""
      ];
      const hasFollowers = followerSources.some(value =>
        /([\d,.]+\s*[KMB]?)\s+followers?/i.test(value)
      );

      const links = [...document.querySelectorAll('a[href*="/reel/"]')];
      const uniqueLinks = [
        ...new Map(links.map(link => [link.href.split("?")[0], link])).values()
      ];
      const firstTwoHaveViews = uniqueLinks.slice(0, 2).length === 2 &&
        uniqueLinks.slice(0, 2).every(link => {
          const icon = link.querySelector('svg[aria-label="View Count Icon"]');
          const candidates = [];
          if (icon) {
            let node = icon.parentElement;
            for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
              candidates.push(node.innerText || node.textContent || "");
            }
          }
          candidates.push(link.innerText || "");
          return candidates.some(raw => {
            const text = raw.replace(/View Count Icon/gi, " ").trim();
            return /(?:^|\s)[\d][\d,.]*(?:\s*[KMB])?(?=\s|$)/i.test(text);
          });
        });

      return hasFollowers && firstTwoHaveViews;
    }, {
      timeout: 34000 - initialWaitMs,
      polling: 500
    });
  } catch (error) {
    // At the 34-second limit, continue with the existing extraction logic.
    if (error.name !== "TimeoutError") throw error;
  }

  const profileData = await page.evaluate(() => {
    const headerText = document.querySelector("header")?.innerText || "";
    const candidates = [
      headerText,
      document.querySelector('meta[property="og:description"]')?.content || "",
      document.querySelector('meta[name="description"]')?.content || ""
    ];
    const followerMatch = candidates
      .map(value => value.match(/([\d,.]+\s*[KMB]?)\s+followers?/i))
      .find(Boolean);
    return {
      displayedFollowers: followerMatch ? followerMatch[1].replace(/\s+/g, "") : null,
      headerText: headerText.slice(0, 300)
    };
  });

  const reelsPageDiagnostics = await page.evaluate(() => ({
    finalUrl: location.href,
    readyState: document.readyState,
    title: document.title,
    pageTextLength: (document.body?.innerText || "").length,
    loginOrChallengeVisible: /log in|sign up|challenge|confirm it.s you|suspicious login|try again later/i.test(document.body?.innerText || ""),
    bodyChildCount: document.body?.children.length || 0,
    rootElementNames: [...(document.body?.children || [])].slice(0, 8).map(node => node.tagName.toLowerCase()),
    appRootPresent: Boolean(document.querySelector("#react-root, [data-visualcompletion], main, [role='main']")),
    iframeCount: document.querySelectorAll("iframe").length,
    reelAnchorCount: document.querySelectorAll('a[href*="/reel/"]').length,
    reelsAnchorCount: document.querySelectorAll('a[href*="/reels/"]').length,
    totalAnchorCount: document.querySelectorAll("a[href]").length,
    reelHrefSamples: [...document.querySelectorAll('a[href*="/reel/"]')].slice(0, 8).map(link => link.href)
  }));
  const reelsStorageSummary = await page.evaluate(() => ({
    localStorageEntryCount: Object.keys(localStorage).length,
    sessionStorageEntryCount: Object.keys(sessionStorage).length
  }));
  const reelsCookieSummary = await page.context().cookies("https://www.instagram.com")
    .then(cookies => ({
      cookieCount: cookies.length,
      sessionCookiePresent: cookies.some(cookie => cookie.name === "sessionid" && Boolean(cookie.value))
    }));

  logMemoryUsage("reels-page-loaded", username);

  const extracted = await page.evaluate(() => {
    const links = [...document.querySelectorAll('a[href*="/reel/"]')];
    const uniqueLinks = [
      ...new Map(
        links.map(link => [
          link.href.split("?")[0],
          link
        ])
      ).values()
    ];

    const reels = uniqueLinks.slice(0, 2).map(link => {
      const icon = link.querySelector('svg[aria-label="View Count Icon"]');
      const candidates = [];
      if (icon) {
        let node = icon.parentElement;
        for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
          candidates.push(node.innerText || node.textContent || "");
        }
      }
      candidates.push(link.innerText || "");

      let displayedViews = null;
      for (const raw of candidates) {
        const text = raw.replace(/View Count Icon/gi, " ").trim();
        const match = text.match(/(?:^|\s)([\d][\d,.]*(?:\s*[KMB])?)(?=\s|$)/i);
        if (match) {
          displayedViews = match[1].trim();
          break;
        }
      }

      return {
        reelUrl: link.href,
        displayedViews
      };
    });

    return { reels };
  });

  const reels = extracted.reels.map(reel => {
    const pathParts = new URL(reel.reelUrl).pathname.split("/").filter(Boolean);
    const shortcode = pathParts[0] === "reel" ? pathParts[1] : null;
    const totalViews = parseInstagramCount(reel.displayedViews);
    return {
      shortcode,
      url: reel.reelUrl,
      reelUrl: reel.reelUrl,
      displayedViews: reel.displayedViews,
      viewCount: totalViews,
      totalViews,
    };
  });

  // Followers, Reel URLs, and view counts all come from this single /reels/ page.
  // Do not navigate to the profile root, visit individual Reels, or open another page.
  logMemoryUsage("reels-grid-extracted", username);

  const totalFollowers = parseInstagramCount(profileData.displayedFollowers);
  return {
    response,
    profile: {
      username,
      followerCount: totalFollowers,
      displayedFollowers: profileData.displayedFollowers,
      totalFollowers
    },
    followerDiagnostics: {
      displayedFollowersFound: Boolean(profileData.displayedFollowers),
      source: "instagram-reels-page-header",
      reelsPageUrl
    },
    profilePageUrl: reelsPageUrl,
    reelsPageUrl,
    profilePageDiagnostics: reelsPageDiagnostics,
    profileStorageSummary: reelsStorageSummary,
    profileCookieSummary: reelsCookieSummary,
    reelsPageDiagnostics,
    reelsStorageSummary,
    reelsCookieSummary,
    reels
  };
}


function normalizePublishedAt(rawDate) {
  if (typeof rawDate !== "string" || !rawDate.trim()) return null;
  const value = rawDate.trim();
  const timestamp = /^\\d{10}$/.test(value)
    ? Number(value) * 1000
    : (/^\\d{13}$/.test(value) ? Number(value) : Date.parse(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function extractPublishedAtFromTimestampElements(timeElements) {
  if (!Array.isArray(timeElements)) return null;

  const candidates = timeElements
    .filter(item => item && item.insideCommentLink === false && typeof item.datetime === "string")
    .map(item => normalizePublishedAt(item.datetime))
    .filter(Boolean);

  // The verified local Instagram workflow returns exactly two matching
  // non-comment timestamps for the Reel publication time.
  if (candidates.length !== 2 || candidates[0] !== candidates[1]) return null;
  return candidates[0];
}

async function readPublishedAtForReel(page, profileUrl, reel) {
  const shortcode = reel?.shortcode;
  if (!shortcode) return null;

  try {
    // Keep the exact successful local sequence: profile -> exact Reel link
    // -> video center click -> timestamp elements.
    await page.goto(profileUrl, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS
    });
    await page.waitForTimeout(5000);

    const reelLink = page.locator(`a[href*="${shortcode}"]`).first();
    await reelLink.waitFor({ state: "visible", timeout: 8000 });
    await reelLink.click();
    await page.waitForTimeout(5000);

    if (!page.url().includes(shortcode)) return null;

    const video = page.locator("video").first();
    await video.waitFor({ state: "visible", timeout: 8000 });
    const videoBox = await video.boundingBox();
    if (!videoBox) return null;

    // Use a coordinate click because Instagram's transparent overlay can
    // intercept Playwright's element.click() on the video.
    await page.mouse.click(
      videoBox.x + videoBox.width / 2,
      videoBox.y + videoBox.height / 2
    );
    await page.waitForTimeout(4000);

    const timeElements = await page.locator("time[datetime]").evaluateAll(elements =>
      elements.map(element => ({
        datetime: element.getAttribute("datetime"),
        insideCommentLink: Boolean(element.closest('a[href*="/c/"]'))
      }))
    );

    return extractPublishedAtFromTimestampElements(timeElements);
  } catch (error) {
    console.warn("[Competitor Analysis] Reel publication date unavailable", {
      shortcode,
      errorName: error?.name || "UnknownError"
    });
    return null;
  }
}

async function addPublishedAtToLatestReels(page, profileUrl, reels) {
  const enriched = [];
  for (const reel of reels.slice(0, MAX_REELS)) {
    const publishedAt = await readPublishedAtForReel(page, profileUrl, reel);
    enriched.push({
      ...reel,
      publishedAt,
      publishedAtStatus: publishedAt ? "completed" : "unavailable"
    });
  }
  return enriched;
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
  console.info("[Competitor Analysis] restored session state summary", {
    username: target.username,
    ...summarizeStorageState(storageState)
  });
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
    logMemoryUsage("browser-launched", target.username);
    context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      locale: "en-US",
      reducedMotion: "reduce"
    });
    logMemoryUsage("context-created", target.username);
    const page = await context.newPage();

    // Use the same page and extraction sequence as the proven local script.
    // The SaaS-specific adapter is only the user's encrypted saved session
    // loaded above; extraction remains on Instagram's rendered /reels/ grid.
    const { response, profile, reels, followerDiagnostics, profilePageUrl, reelsPageUrl, reelsPageDiagnostics, reelsStorageSummary, reelsCookieSummary } = await readProfileAndLatestTwoReels(
      page,
      target.username,
      target.profileUrl
    );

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
    if (currentUrl.pathname.startsWith("/accounts/login") || currentUrl.pathname.startsWith("/accounts/challenge")) {
      throw createHttpError(409, "INSTAGRAM_REAUTH_REQUIRED", "Your Instagram connection needs attention. Reconnect your account and try again.");
    }

    const hasProfileData = Boolean(profile.displayedFollowers || reels.length);
    if (!hasProfileData) {
      throw createHttpError(422, "INSTAGRAM_PROFILE_DATA_UNAVAILABLE", "Instagram did not provide profile details. The account may be private, unavailable, or temporarily restricted.");
    }

    console.info("[Competitor Analysis] follower extraction diagnostics", {
      username: target.username,
      profilePageUrl,
      reelsPageUrl,
      pageUrl: page.url(),
      pageTitle: (await page.title()).slice(0, 160),
      followerCountFound: Number.isFinite(profile.followerCount),
      diagnostics: followerDiagnostics
    });
    console.info("[Competitor Analysis] browser session diagnostics", {
      username: target.username,
      reelsPage: reelsPageDiagnostics,
      reelsStorageSummary,
      reelsCookieSummary
    });
    console.info("[Competitor Analysis] Reels page diagnostics", {
      username: target.username,
      responseStatus: response?.status() ?? null,
      pageUrl: reelsPageUrl,
      ...reelsPageDiagnostics
    });

    console.info("[Competitor Analysis] local-script extraction completed", {
      username: target.username,
      followerCountFound: Number.isFinite(profile.followerCount),
      reelCount: reels.length,
      reelViewCounts: reels.map(reel => ({
        shortcode: reel.shortcode,
        displayedViews: reel.displayedViews,
        viewCount: reel.viewCount
      }))
    });

    // Add publication timestamps only after the existing follower and
    // latest-two-Reels view extraction has completed. Do not alter that logic.
    const reelsWithPublishedAt = await addPublishedAtToLatestReels(
      page,
      target.profileUrl,
      reels
    );

    return {
      profileUrl: target.profileUrl,
      analyzedAt: new Date().toISOString(),
      ...profile,
      reels: reelsWithPublishedAt
    };
  } catch (error) {
    if (error.status) throw error;
    if (error.name === "TimeoutError") {
      throw createHttpError(504, "INSTAGRAM_TIMEOUT", "Instagram took too long to load this profile. Please try again.");
    }
    console.error("[Competitor Analysis] extraction failed", {
      username: target.username,
      errorName: error?.name || "UnknownError",
      message: error?.message || "Unknown error"
    });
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
  parseInstagramCount,
  normalizePublishedAt,
  extractPublishedAtFromTimestampElements
};
