const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseInstagramTimestamp,
  findExactReelPublishedTimestamp,
  parseInstagramJsonResponseText
} = require("../services/instagramPublishedDateScraper");

test("parses Unix timestamps in seconds", () => {
  assert.equal(
    parseInstagramTimestamp(1796725800),
    "2026-12-08T10:30:00.000Z"
  );
});

test("parses Unix timestamps in milliseconds", () => {
  assert.equal(
    parseInstagramTimestamp(1796725800000),
    "2026-12-08T10:30:00.000Z"
  );
});

test("parses ISO timestamp strings", () => {
  assert.equal(
    parseInstagramTimestamp("2026-12-08T10:30:00+00:00"),
    "2026-12-08T10:30:00.000Z"
  );
});

test("rejects invalid timestamp values", () => {
  assert.equal(parseInstagramTimestamp(null), null);
  assert.equal(parseInstagramTimestamp("not-a-date"), null);
  assert.equal(parseInstagramTimestamp(0), null);
});

test("finds the timestamp belonging to the exact target shortcode", () => {
  const payload = {
    data: {
      media: [
        { code: "OTHER_REEL", taken_at: 1790000000 },
        { shortcode: "TARGET_REEL", taken_at_timestamp: 1796725800 }
      ]
    }
  };
  assert.equal(
    findExactReelPublishedTimestamp(payload, "TARGET_REEL"),
    "2026-12-08T10:30:00.000Z"
  );
});

test("does not borrow a timestamp from an unrelated Reel", () => {
  const payload = {
    data: {
      media: [
        { code: "OTHER_REEL", taken_at: 1796725800 },
        { shortcode: "ANOTHER_REEL", taken_at_timestamp: 1790000000 }
      ]
    }
  };
  assert.equal(findExactReelPublishedTimestamp(payload, "TARGET_REEL"), null);
});

test("parses a plain JSON response", () => {
  const payload = { data: { shortcode: "TARGET_REEL" } };
  assert.deepEqual(parseInstagramJsonResponseText(JSON.stringify(payload)), payload);
});

test("parses JSON embedded in a script assignment", () => {
  const payload = { data: { shortcode: "TARGET_REEL", taken_at: 1796725800 } };
  const responseText = "window.__additionalDataLoaded(" + JSON.stringify(payload) + ");";
  assert.deepEqual(parseInstagramJsonResponseText(responseText), payload);
});

test("returns null for malformed or non-JSON response text", () => {
  assert.equal(parseInstagramJsonResponseText("not JSON at all"), null);
  assert.equal(parseInstagramJsonResponseText('window.data = {"broken": };'), null);
});
