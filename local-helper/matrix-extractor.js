"use strict";

// Matrix Run reads engagement counts only from Instagram response objects whose
// shortcode exactly matches the requested Reel. Missing metrics stay null.
const PAGE_WAIT_MS = 12000;
const NAVIGATION_TIMEOUT_MS = 45000;

function getShortcode(object) {
  return object.code || object.shortcode || object.short_code || null;
}

function findExactReelObjects(data, shortcode, matches = []) {
  if (!data || typeof data !== "object") return matches;
  if (Array.isArray(data)) {
    for (const item of data) findExactReelObjects(item, shortcode, matches);
    return matches;
  }
  if (getShortcode(data) === shortcode) matches.push(data);
  for (const value of Object.values(data)) {
    if (value && typeof value === "object") findExactReelObjects(value, shortcode, matches);
  }
  return matches;
}

function toCount(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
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
    const count = nestedCount(object, path);
    if (count !== null) return count;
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
      ["edge_media_to_reshare", "count"], ["reshare_count"]
    ])
  };
}

async function extractExactReelEngagement(context, reelUrl) {
  const match = typeof reelUrl === "string"
    ? reelUrl.match(/instagram\.com\/(?:reel|reels|p)\/([^/?#]+)/i)
    : null;
  if (!match) return { status: "FAILED", reason: "Invalid Instagram Reel URL" };

  const shortcode = match[1];
  const page = await context.newPage();
  const exactObjects = [];
  const responseTasks = [];

  page.on("response", (response) => {
    const task = (async () => {
      try {
        const responseUrl = response.url();
        if (!responseUrl.includes("instagram.com")) return;
        if (!/graphql|api\/v1|media|reel/i.test(responseUrl)) return;
        const contentType = response.headers()["content-type"] || "";
        if (!/json|javascript|text\/plain/i.test(contentType)) return;
        const body = await response.text();
        if (!body || body.length > 15000000) return;
        let data;
        try { data = JSON.parse(body); } catch { return; }
        findExactReelObjects(data, shortcode, exactObjects);
      } catch {
        // Ignore unrelated or unreadable Instagram responses.
      }
    })();
    responseTasks.push(task);
  });

  try {
    await page.goto(reelUrl, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    await page.waitForTimeout(PAGE_WAIT_MS);
    await Promise.allSettled(responseTasks);

    const candidates = exactObjects.map(extractMetricsFromExactObject);
    const metrics = { likes: null, comments: null, shares: null };
    for (const candidate of candidates) {
      for (const key of Object.keys(metrics)) {
        if (metrics[key] === null && candidate[key] !== null) metrics[key] = candidate[key];
      }
    }

    if (Object.values(metrics).every((value) => value === null)) {
      return {
        status: "FAILED",
        shortcode,
        ...metrics,
        reason: exactObjects.length
          ? "Instagram did not expose verified likes, comments, or shares for this Reel."
          : "No exact Reel data was found in Instagram responses."
      };
    }
    return { status: "FOUND", shortcode, ...metrics };
  } catch (error) {
    return { status: "FAILED", shortcode, reason: error.message || "Matrix extraction failed." };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  extractExactReelEngagement,
  findExactReelObjects,
  extractMetricsFromExactObject,
  toCount
};
