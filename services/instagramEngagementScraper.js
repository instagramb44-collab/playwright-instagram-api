const { chromium } = require("playwright");
const { loadStorageState } = require("./instagramConnectionStore");
const { acquireBrowserSlot } = require("./browserCapacity");
const { parseInstagramJsonResponseText } = require("./instagramResponseParser");

const NAVIGATION_TIMEOUT_MS = 60000;
const PAGE_WAIT_MS = 12000;
const MAX_RESPONSE_BYTES = 1500000;
const MAX_RESPONSE_TASKS = 40;
const MAX_CONCURRENT_RESPONSE_READS = 3;
const MAX_EMBEDDED_SCRIPT_COUNT = 20;
const MAX_EMBEDDED_TOTAL_BYTES = 3000000;

function getShortcode(object) {
  return object?.code || object?.shortcode || object?.short_code || null;
}

function findExactReelObjects(data, shortcode, matches = [], depth = 0) {
  if (!data || typeof data !== "object" || depth > 20) return matches;
  if (Array.isArray(data)) {
    for (const item of data.slice(0, 1000)) {
      findExactReelObjects(item, shortcode, matches, depth + 1);
    }
    return matches;
  }
  if (getShortcode(data) === shortcode) matches.push(data);
  for (const value of Object.values(data)) {
    if (value && typeof value === "object") {
      findExactReelObjects(value, shortcode, matches, depth + 1);
    }
  }
  return matches;
}

function findExactReelObjectsInTexts(texts, shortcode) {
  const matches = [];
  let totalBytes = 0;
  for (const text of (Array.isArray(texts) ? texts : []).slice(0, MAX_EMBEDDED_SCRIPT_COUNT)) {
    if (typeof text !== "string" || !text.includes(shortcode)) continue;
    totalBytes += Buffer.byteLength(text, "utf8");
    if (totalBytes > MAX_EMBEDDED_TOTAL_BYTES) break;
    const payload = parseInstagramJsonResponseText(text);
    if (payload) findExactReelObjects(payload, shortcode, matches);
  }
  return matches;
}

function toCount(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Number.isSafeInteger(value) ? value : Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function nestedCount(object, path) {
  let value = object;
  for (const key of path) {
    if (!value || typeof value !== "object") return null;
    value = value[key];
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    value = value.count ?? value.total_count ?? value.value;
  }
  return toCount(value);
}

function firstCount(object, paths) {
  for (const path of paths) {
    const value = nestedCount(object, path);
    if (value !== null) return value;
  }
  return null;
}

function extractMetricsFromExactObject(object) {
  return {
    likes: firstCount(object, [
      ["like_count"], ["likes"], ["edge_media_preview_like", "count"],
      ["edge_liked_by", "count"], ["like_and_view_counts", "like_count"]
    ]),
    comments: firstCount(object, [
      ["comment_count"], ["comments_count"], ["edge_media_to_parent_comment", "count"],
      ["edge_media_to_comment", "count"], ["comments", "count"]
    ]),
    shares: firstCount(object, [
      ["share_count"], ["shares_count"], ["reshare_count"],
      ["edge_media_to_reshare", "count"]
    ])
  };
}

function createHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function scrapeInstagramEngagement(userId, reelUrl, expectedShortcode) {
  const match = typeof reelUrl === "string"
    ? reelUrl.match(/^https:\/\/(?:www\.)?instagram\.com\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)\/?$/i)
    : null;
  if (!match || match[1] !== expectedShortcode) {
    throw createHttpError(400, "INVALID_REEL_URL", "The Reel URL does not match the requested shortcode.");
  }

  const storageState = await loadStorageState(userId);
  if (!storageState) {
    throw createHttpError(409, "INSTAGRAM_NOT_CONNECTED", "Connect your Instagram account before running Matrix Run.");
  }

  const releaseSlot = acquireBrowserSlot("matrix-run");
  let browser;
  let context;
  let page;
  const exactObjects = [];
  const responseTasks = [];
  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
        "--disable-extensions", "--disable-default-apps", "--disable-sync",
        "--disable-gpu", "--disable-software-rasterizer", "--renderer-process-limit=1",
        "--metrics-recording-only", "--mute-audio"
      ]
    });
    context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      locale: "en-US",
      reducedMotion: "reduce"
    });
    page = await context.newPage();
    // Match the memory protections used by the existing Published Date scraper.
    // Matrix only needs Instagram's document/API data, not Reel video or images.
    if (typeof page.route === "function") {
      await page.route("**/*", route => {
        const resourceType = route.request().resourceType();
        if (["image", "media", "font"].includes(resourceType)) {
          return route.abort();
        }
        return route.continue();
      });
    }

    const responseBodyReadWaiters = [];
    let activeResponseBodyReads = 0;
    const acquireResponseBodyReadSlot = async () => {
      if (activeResponseBodyReads >= MAX_CONCURRENT_RESPONSE_READS) {
        await new Promise(resolve => responseBodyReadWaiters.push(resolve));
      } else {
        activeResponseBodyReads += 1;
      }
    };
    const releaseResponseBodyReadSlot = () => {
      const nextWaiter = responseBodyReadWaiters.shift();
      if (nextWaiter) nextWaiter();
      else activeResponseBodyReads -= 1;
    };

    page.on("response", response => {
      // Bound both the number of response handlers and simultaneous body buffers.
      if (responseTasks.length >= MAX_RESPONSE_TASKS) return;
      const task = (async () => {
        try {
          const responseUrl = new URL(response.url());
          const hostname = responseUrl.hostname.toLowerCase();
          if (hostname !== "instagram.com" && hostname !== "www.instagram.com" && !hostname.endsWith(".instagram.com")) return;
          const request = response.request();
          if (!["document", "fetch", "xhr"].includes(request.resourceType())) return;
          if (!/(graphql|api\.v1|media|reel)/i.test(responseUrl.pathname)) return;

          const headers = await response.allHeaders().catch(() => ({}));
          const contentType = String(headers["content-type"] || "").split(";")[0];
          if (!/json|javascript|text\/plain/i.test(contentType)) return;
          const declaredLength = Number(headers["content-length"] || 0);
          if (declaredLength > MAX_RESPONSE_BYTES) return;

          await acquireResponseBodyReadSlot();
          let body;
          try {
            body = await response.text();
          } finally {
            releaseResponseBodyReadSlot();
          }
          if (!body || body.length > MAX_RESPONSE_BYTES) return;
          const payload = parseInstagramJsonResponseText(body);
          if (!payload) return;
          findExactReelObjects(payload, expectedShortcode, exactObjects);
        } catch {
          // Ignore unrelated, oversized, or unreadable Instagram responses.
        }
      })();
      responseTasks.push(task);
    });

    await page.goto(reelUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    await page.waitForTimeout(PAGE_WAIT_MS);
    await Promise.allSettled(responseTasks);

    // Instagram sometimes embeds the requested Reel's structured data in inline
    // page scripts instead of returning it through a separately captured API response.
    // Read only bounded script text containing the requested shortcode.
    const embeddedTexts = await page.evaluate(({ shortcode, maxScripts, maxTotalBytes }) => {
      const scripts = Array.from(document.scripts);
      const selected = [];
      let totalBytes = 0;
      for (const script of scripts) {
        const text = script.textContent || "";
        if (!text.includes(shortcode)) continue;
        const byteLength = new TextEncoder().encode(text).length;
        if (byteLength > 1500000 || totalBytes + byteLength > maxTotalBytes) continue;
        selected.push(text);
        totalBytes += byteLength;
        if (selected.length >= maxScripts) break;
      }
      return selected;
    }, {
      shortcode: expectedShortcode,
      maxScripts: MAX_EMBEDDED_SCRIPT_COUNT,
      maxTotalBytes: MAX_EMBEDDED_TOTAL_BYTES
    }).catch(() => []);
    exactObjects.push(...findExactReelObjectsInTexts(embeddedTexts, expectedShortcode));

    const metrics = { likes: null, comments: null, shares: null };
    for (const object of exactObjects) {
      const candidate = extractMetricsFromExactObject(object);
      for (const key of Object.keys(metrics)) {
        if (metrics[key] === null && candidate[key] !== null) metrics[key] = candidate[key];
      }
    }
    if (Object.values(metrics).every(value => value === null)) {
      throw createHttpError(422, "MATRIX_METRICS_UNAVAILABLE",
        exactObjects.length
          ? "Instagram did not expose verified engagement counts for this Reel."
          : "No exact Reel data was found in Instagram responses.");
    }
    return { status: "completed", shortcode: expectedShortcode, ...metrics };
  } catch (error) {
    if (error.status) throw error;
    if (error.name === "TimeoutError") {
      throw createHttpError(504, "INSTAGRAM_TIMEOUT", "Instagram took too long to load this Reel.");
    }
    console.warn("[Matrix Run] Engagement extraction failed", {
      shortcode: expectedShortcode,
      errorName: error?.name || "UnknownError",
      message: error?.message || "Unknown error"
    });
    throw createHttpError(502, "MATRIX_EXTRACTION_FAILED", "Unable to extract engagement metrics for this Reel.");
  } finally {
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    releaseSlot();
  }
}

module.exports = {
  scrapeInstagramEngagement,
  findExactReelObjects,
  findExactReelObjectsInTexts,
  extractMetricsFromExactObject,
  toCount
};
