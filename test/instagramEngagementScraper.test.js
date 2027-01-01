const test = require("node:test");
const assert = require("node:assert/strict");

const {
  findExactReelObjects,
  findExactReelObjectsInScriptContents,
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

test("finds exact Reel data embedded in direct-page script contents", () => {
  const requested = {
    data: { shortcode: "DgExact123", like_count: 444, comment_count: 12 }
  };
  const unrelated = {
    data: { shortcode: "DgOther456", like_count: 999 }
  };
  const scripts = [
    "window.__additionalDataLoaded(" + JSON.stringify(unrelated) + ");",
    "window.__additionalDataLoaded(" + JSON.stringify(requested) + ");"
  ];
  const matches = findExactReelObjectsInScriptContents(scripts, "DgExact123");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].like_count, 444);
  assert.equal(matches[0].comment_count, 12);
});

test("ignores oversized and non-string embedded script contents", () => {
  const scripts = [null, 123, "x".repeat(1500001)];
  assert.deepEqual(findExactReelObjectsInScriptContents(scripts, "DgExact123"), []);
});
