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
      viewCount: firstNumber(item.video_view_count, item.play_count, item.view_count),
      likeCount: firstNumber(item.like_count),
      commentCount: firstNumber(item.comment_count),
      caption: typeof item.caption === "string" ? item.caption.slice(0, 1000) : null,
      takenAt: firstNumber(item.taken_at_timestamp) ? new Date(item.taken_at_timestamp * 1000).toISOString() : null,
      thumbnailUrl: typeof item.thumbnail_url === "string" && /^https:\/\//i.test(item.thumbnail_url) ? item.thumbnail_url : null
    }));

  return {
    username: user.username,
    fullName: typeof user.full_name === "string" ? user.full_name : null,
    biography: typeof user.biography === "string" ? user.biography : null,
    profilePicUrl: typeof user.profile_pic_url_hd === "string"
      ? user.profile_pic_url_hd
      : (typeof user.profile_pic_url === "string" ? user.profile_pic_url : null),
    isPrivate: typeof user.is_private === "boolean" ? user.is_private : null,
    isVerified: typeof user.is_verified === "boolean" ? user.is_verified : null,
    followerCount: firstNumber(user.follower_count, user.followers_count, user.edge_followed_by?.count),
    followingCount: firstNumber(user.following_count, user.edge_follow?.count),
    mediaCount: firstNumber(user.media_count, user.edge_owner_to_timeline_media?.count),
    reels: normalizedReels
  };
}

async function readProfileFromPage(page, requestedUsername) {
  return page.evaluate((expectedUsername) => {
    const visited = new Set();
    const candidates = [];
    const isObject = value => value && typeof value === "object";

    function addCandidate(user) {
      if (!isObject(user) || typeof user.username !== "string" ||
          user.username.toLowerCase() !== expectedUsername.toLowerCase()) return;
      const videoTimeline = user.edge_felix_video_timeline?.edges ||
        user.edge_owner_to_timeline_media?.edges ||
        user.edge_felix_video_timeline?.items ||
        [];
      const reels = videoTimeline.map(edge => edge?.node || edge).filter(Boolean);
      const score =
        (user.full_name ? 2 : 0) +
        (user.edge_followed_by || Number.isFinite(user.follower_count) ? 3 : 0) +
        (user.profile_pic_url || user.profile_pic_url_hd ? 1 : 0) +
        (reels.length ? 4 : 0);
      candidates.push({ user, reels, score });
    }

    function walk(value, depth = 0) {
      if (!isObject(value) || depth > 20 || visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        for (const child of value) walk(child, depth + 1);
        return;
      }
      if (typeof value.username === "string") addCandidate(value);
      for (const child of Object.values(value)) {
        if (isObject(child)) walk(child, depth + 1);
      }
    }

    // Avoid retaining and recursively walking every Instagram script at once.
    // Only inspect bounded scripts that actually mention the requested username.
    let inspectedScripts = 0;
    const scanSource = source => {
      const sourceVisited = new Set();
      let visitedCount = 0;
      function boundedWalk(value, depth = 0) {
        if (!isObject(value) || depth > 12 || sourceVisited.has(value) || visitedCount >= 30000) return;
        sourceVisited.add(value);
        visitedCount += 1;
        if (Array.isArray(value)) {
          for (const child of value) boundedWalk(child, depth + 1);
          return;
        }
        if (typeof value.username === "string") addCandidate(value);
        for (const child of Object.values(value)) {
          if (isObject(child)) boundedWalk(child, depth + 1);
          if (visitedCount >= 30000) break;
        }
      }
      boundedWalk(source);
    };

    if (window._sharedData) scanSource(window._sharedData);
    for (const script of document.querySelectorAll("script")) {
      if (inspectedScripts >= 8) break;
      const content = script.textContent || "";
      if (!content || content.length > 1_500_000 ||
          !content.toLowerCase().includes(expectedUsername.toLowerCase())) continue;
      const start = content.indexOf("{");
      if (start < 0) continue;
      try {
        const source = JSON.parse(content.slice(start));
        scanSource(source);
        inspectedScripts += 1;
      } catch {}
    }

    // Profile data and the Reel grid may hydrate separately on Instagram.
    // Capture visible Reel links independently so an empty GraphQL timeline
    // does not prevent the DOM fallback from contributing Reel shortcodes.
    // The locally verified workflow reads the follower count from the
    // rendered profile header, which is often available when embedded JSON
    // omits edge_followed_by.
    const headerText = document.querySelector("header")?.innerText || "";
    const followerMatch = headerText.match(/([\d,.]+\s*[KMB]?)\s+followers?/i);
    const renderedFollowerCount = followerMatch ? (() => {
      const match = followerMatch[1].replace(/,/g, "").match(/^([\d.]+)\s*([KMB])?$/i);
      if (!match) return null;
      const multiplier = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] || "").toUpperCase()] || 1;
      return Math.round(Number(match[1]) * multiplier);
    })() : null;

    const domReelLinks = [...document.querySelectorAll('a[href*="/reel/"]')]
      .map(anchor => {
        const match = anchor.getAttribute("href")?.match(/\/reel\/([A-Za-z0-9_-]+)\/?/);
        return match ? { shortcode: match[1] } : null;
      })
      .filter(Boolean);
    const uniqueDomReels = [...new Map(domReelLinks.map(item => [item.shortcode, item])).values()];

    candidates.sort((a, b) => b.score - a.score);
    if (candidates.length) {
      const selected = candidates[0];
      const user = selected.user;
      const reelItems = selected.reels
        .filter(item => item && typeof item.shortcode === "string" &&
          (item.is_video === true || item.media_type === 2 ||
           item.product_type === "clips" || item.video_versions))
        .sort((a, b) => (b.taken_at_timestamp || 0) - (a.taken_at_timestamp || 0))
        .slice(0, 2)
        .map(item => ({
          shortcode: item.shortcode,
          video_view_count: item.video_view_count,
          play_count: item.play_count,
          view_count: item.view_count,
          like_count: item.edge_media_preview_like?.count ?? item.like_count,
          comment_count: item.edge_media_to_comment?.count ?? item.comment_count,
          caption: item.edge_media_to_caption?.edges?.[0]?.node?.text ??
            item.caption?.text ?? item.caption,
          taken_at_timestamp: item.taken_at_timestamp,
          thumbnail_url: item.display_url || item.thumbnail_src
        }));
      const knownShortcodes = new Set(reelItems.map(item => item.shortcode));
      for (const item of uniqueDomReels) {
        if (reelItems.length >= 2) break;
        if (!knownShortcodes.has(item.shortcode)) {
          reelItems.push(item);
          knownShortcodes.add(item.shortcode);
        }
      }
      return {
        user: {
          username: user.username,
          full_name: user.full_name,
          biography: user.biography,
          profile_pic_url: user.profile_pic_url,
          profile_pic_url_hd: user.profile_pic_url_hd,
          is_private: user.is_private,
          is_verified: user.is_verified,
          follower_count: user.follower_count ?? renderedFollowerCount,
          followers_count: user.followers_count ?? renderedFollowerCount,
          edge_followed_by: user.edge_followed_by,
          following_count: user.following_count,
          edge_follow: user.edge_follow,
          media_count: user.media_count,
          edge_owner_to_timeline_media: user.edge_owner_to_timeline_media
        },
        reels: reelItems
      };
    }

    // A limited DOM fallback can identify recent Reel links, but it never
    // fabricates profile metrics or view counts.
    const unique = uniqueDomReels.slice(0, 2);
    const description = document.querySelector('meta[property="og:description"]')?.content || "";
    const title = document.querySelector('meta[property="og:title"]')?.content || "";
    const titleMatch = title.match(/^(.+?)\s*\(@?([A-Za-z0-9._]+)\)/);
    const followersMatch = description.match(/([\d,.]+[KMB]?)\s+Followers/i);
    const parseCount = text => {
      if (!text) return null;
      const match = text.replace(/,/g, "").match(/^([\d.]+)\s*([KMB])?$/i);
      if (!match) return null;
      const multiplier = { K: 1e3, M: 1e6, B: 1e9 }[(match[2] || "").toUpperCase()] || 1;
      return Math.round(Number(match[1]) * multiplier);
    };
    if (titleMatch && titleMatch[2].toLowerCase() === expectedUsername.toLowerCase()) {
      return {
        user: {
          username: titleMatch[2],
          full_name: titleMatch[1],
          biography: null,
          profile_pic_url: null,
          profile_pic_url_hd: null,
          is_private: null,
          is_verified: null,
          follower_count: parseCount(followersMatch?.[1]) ?? renderedFollowerCount,
          followers_count: renderedFollowerCount,
          edge_followed_by: null,
          following_count: null,
          edge_follow: null,
          media_count: null,
          edge_owner_to_timeline_media: null
        },
        reels: unique
      };
    }
    return null;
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
      await page.locator('svg[aria-label="View Count Icon"]').first()
        .waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
      const countText = await page.locator('svg[aria-label="View Count Icon"]').first().evaluate(svg => {
        let node = svg;
        for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
          const text = (node.innerText || node.textContent || "").replace(/View Count Icon/gi, "").trim();
          if (/[0-9,.]+\s*[KMB]?/i.test(text)) return text;
        }
        return "";
      }).catch(() => "");
      reel.view_count = parseInstagramCount(countText);
    } catch {
      reel.view_count = null;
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
        "--disable-extensions"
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
      totalScriptChars: [...document.scripts].reduce((sum, script) => sum + (script.textContent || "").length, 0),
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
