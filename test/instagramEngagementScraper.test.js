const test = require("node:test");
const assert = require("node:assert/strict");

const {
  findExactReelObjects,
  findExactReelObjectsInTexts,
  extractMetricsFromExactObject,
  toCount
} = require("../services/instagramEngagementScraper");
const { parseInstagramJsonResponseText } = require("../services/instagramResponseParser");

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


test("parses anti-JSON-prefixed Instagram response bodies", () => {
  const payload = { data: { shortcode: "DgExact123", like_count: 321 } };
  const source = "for (;;);" + JSON.stringify(payload);
  assert.deepEqual(parseInstagramJsonResponseText(source), payload);
});

test("parses Instagram JSON wrapped in a JavaScript assignment", () => {
  const payload = {
    data: {
      shortcode: "DgExact123",
      like_count: 321,
      nested: { text: "brace characters { } inside a string" }
    }
  };
  const source = "window.__additionalDataLoaded(" + JSON.stringify(payload) + ");";
  const parsed = parseInstagramJsonResponseText(source);
  assert.deepEqual(parsed, payload);
  const exact = findExactReelObjects(parsed, "DgExact123");
  assert.equal(exact.length, 1);
  assert.equal(exact[0].like_count, 321);
});

test("rejects malformed or empty Instagram response bodies", () => {
  assert.equal(parseInstagramJsonResponseText(""), null);
  assert.equal(parseInstagramJsonResponseText("not-json-or-an-object"), null);
});


test("finds the requested Reel in direct-page embedded script JSON", () => {
  const scripts = [
    "window.__otherData = " + JSON.stringify({ shortcode: "DgOther456", like_count: 999 }) + ";",
    "window.__additionalDataLoaded(" + JSON.stringify({
      data: {
        shortcode: "DgExact123",
        like_count: 456,
        edge_media_to_parent_comment: { count: 12 },
        share_count: 34
      }
    }) + ");"
  ];
  const matches = findExactReelObjectsInTexts(scripts, "DgExact123");
  assert.equal(matches.length, 1);
  assert.deepEqual(extractMetricsFromExactObject(matches[0]), {
    likes: 456, comments: 12, shares: 34
  });
});

test("ignores embedded script data for a different Reel", () => {
  const scripts = [
    JSON.stringify({ shortcode: "DgOther456", like_count: 999 })
  ];
  assert.deepEqual(findExactReelObjectsInTexts(scripts, "DgExact123"), []);
});
