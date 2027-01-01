const test = require("node:test");
const assert = require("node:assert/strict");

const {
  findExactReelObjects,
  extractMetricsFromExactObject,
  toCount
} = require("../services/instagramEngagementScraper");

test("finds only the exact requested Reel shortcode", () => {
  const payload = {
    data: {
      requested: { shortcode: "DgExact123", like_count: 120 },
      unrelated: { shortcode: "DgOther456", like_count: 999 }
    }
  };
  const matches = findExactReelObjects(payload, "DgExact123");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].like_count, 120);
});

test("extracts verified engagement counts from supported Instagram fields", () => {
  const metrics = extractMetricsFromExactObject({
    shortcode: "DgExact123",
    like_count: 1234,
    edge_media_to_parent_comment: { count: 56 },
    share_count: "78"
  });
  assert.deepEqual(metrics, { likes: 1234, comments: 56, shares: 78 });
});

test("keeps unavailable or invalid engagement counts null", () => {
  const metrics = extractMetricsFromExactObject({
    shortcode: "DgExact123",
    like_count: "not-a-count",
    comment_count: -1
  });
  assert.deepEqual(metrics, { likes: null, comments: null, shares: null });
});

test("normalizes only non-negative integer counts", () => {
  assert.equal(toCount("100"), 100);
  assert.equal(toCount(0), 0);
  assert.equal(toCount(-1), null);
  assert.equal(toCount("1.5"), null);
  assert.equal(toCount(""), null);
});
