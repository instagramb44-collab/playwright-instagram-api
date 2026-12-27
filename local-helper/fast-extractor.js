"use strict";

// The extraction logic below follows the locally proven test-pub-run-fast.js:
// capture Instagram JSON responses and accept a timestamp only from the exact
// Reel shortcode. Keep extraction sequential and do not infer from another Reel.
const PAGE_WAIT_MS = 12000;
const NAVIGATION_TIMEOUT_MS = 45000;
const TIMESTAMP_FIELDS = [
  "taken_at_timestamp",
  "taken_at",
  "published_at",
  "date_published",
  "upload_date",
  "created_at"
];

function normalizeTimestamp(value) {
  if (typeof value === "string" && !/^\d+$/.test(value)) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const milliseconds = number < 100000000000 ? number * 1000 : number;
  return Number.isNaN(new Date(milliseconds).getTime()) ? null : milliseconds;
}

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

function extractDirectTimestamps(object) {
  const candidates = [];
  for (const field of TIMESTAMP_FIELDS) {
    if (object[field] === undefined || object[field] === null) continue;
    const timestamp = normalizeTimestamp(object[field]);
    if (timestamp) {
      candidates.push({
        field,
        timestamp,
        publishedAt: new Date(timestamp).toISOString()
      });
    }
  }
  return candidates;
}

async function extractExactReelTimestamp(context, reelUrl) {
  const urlMatch = reelUrl.match(/instagram\.com\/(?:reel|reels|p)\/([^/?#]+)/i);
  if (!urlMatch) {
    return { status: "FAILED", reason: "Invalid Instagram Reel URL" };
  }
  const shortcode = urlMatch[1];
  const page = await context.newPage();
  const exactObjects = [];
  const responseTasks = [];

  page.on("response", response => {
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
        // Ignore unreadable or unrelated responses.
      }
    })();
    responseTasks.push(task);
  });

  try {
    await page.goto(reelUrl, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS
    });
    await page.waitForTimeout(PAGE_WAIT_MS);
    await Promise.allSettled(responseTasks);

    const candidates = [];
    for (const object of exactObjects) {
      candidates.push(...extractDirectTimestamps(object));
    }
    const uniqueTimestamps = [
      ...new Map(candidates.map(candidate => [candidate.timestamp, candidate])).values()
    ];

    if (uniqueTimestamps.length === 1) {
      const found = uniqueTimestamps[0];
      return {
        status: "FOUND",
        shortcode,
        publishedAt: found.publishedAt,
        timestampField: found.field
      };
    }
    return {
      status: "FAILED",
      shortcode,
      reason: uniqueTimestamps.length === 0
        ? "Exact Reel publication timestamp not found"
        : "Conflicting publication timestamps",
      exactObjectsFound: exactObjects.length,
      candidateCount: uniqueTimestamps.length
    };
  } catch (error) {
    return { status: "FAILED", shortcode, reason: error.message || "Fast extraction failed." };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  extractExactReelTimestamp,
  normalizeTimestamp,
  findExactReelObjects,
  extractDirectTimestamps
};
