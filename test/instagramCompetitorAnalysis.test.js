const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeInstagramProfileInput,
  normalizeProfileData,
  parseInstagramCount,
  extractPublishedAtFromTimestampElements
} = require("../services/instagramCompetitorAnalysis");

test("accepts Instagram usernames and normalizes case", () => {
  assert.deepEqual(normalizeInstagramProfileInput("@Creator.Name"), {
    username: "creator.name",
    profileUrl: "https://www.instagram.com/creator.name/"
  });
});

test("accepts an Instagram profile URL", () => {
  assert.deepEqual(normalizeInstagramProfileInput("https://www.instagram.com/Creator_01/"), {
    username: "creator_01",
    profileUrl: "https://www.instagram.com/creator_01/"
  });
});

test("rejects non-profile Instagram URLs and unsafe hosts", () => {
  assert.equal(normalizeInstagramProfileInput("https://www.instagram.com/reel/abc123/"), null);
  assert.equal(normalizeInstagramProfileInput("https://instagram.com.evil.test/creator/"), null);
  assert.equal(normalizeInstagramProfileInput("http://www.instagram.com/creator/"), null);
  assert.equal(normalizeInstagramProfileInput("https://www.instagram.com/accounts/login/"), null);
  assert.equal(normalizeInstagramProfileInput("not a username"), null);
});

test("normalizes profile metrics and at most two Reel records", () => {
  const result = normalizeProfileData({
    user: {
      username: "creator",
      full_name: "Creator Name",
      follower_count: 1200,
      following_count: 80,
      media_count: 14,
      is_private: false,
      is_verified: true
    },
    reels: [
      { shortcode: "first", video_view_count: 5500, like_count: 120, comment_count: 8, caption: "First" },
      { shortcode: "second", play_count: 4200, caption: "Second" },
      { shortcode: "third", view_count: 3000 }
    ]
  }, "creator");

  assert.equal(result.username, "creator");
  assert.equal(result.followerCount, 1200);
  assert.equal(result.reels.length, 2);
  assert.equal(result.reels[0].viewCount, 5500);
  assert.equal(result.reels[1].viewCount, 4200);
  assert.equal(result.reels[0].url, "https://www.instagram.com/reel/first/");
});

test("does not invent unavailable metrics", () => {
  const result = normalizeProfileData({
    user: { username: "creator" },
    reels: [{ shortcode: "one" }]
  }, "creator");
  assert.equal(result.followerCount, null);
  assert.equal(result.reels[0].viewCount, null);
});

test("rejects profile data for a different username", () => {
  assert.equal(normalizeProfileData({ user: { username: "someone-else" }, reels: [] }, "creator"), null);
});

test("parses Instagram abbreviated Reel view counts", () => {
  assert.equal(parseInstagramCount("25.1K"), 25100);
  assert.equal(parseInstagramCount("1.2M views"), 1200000);
  assert.equal(parseInstagramCount("1,234"), 1234);
  assert.equal(parseInstagramCount(""), null);
  assert.equal(parseInstagramCount(null), null);
});


test("normalizes Reel publish timestamps without inventing missing values", () => {
  const { normalizePublishedAt } = require("../services/instagramCompetitorAnalysis");
  assert.equal(normalizePublishedAt("2026-12-01T08:30:00Z"), "2026-12-01T08:30:00.000Z");
  assert.equal(normalizePublishedAt("1764577800"), new Date(1764577800 * 1000).toISOString());
  assert.equal(normalizePublishedAt(null), null);
  assert.equal(normalizePublishedAt("not-a-date"), null);
});


test("extracts publication time only from two matching non-comment timestamps", () => {
  const publishedAt = "2026-10-04T13:38:40.000Z";
  const timestamps = [
    { datetime: publishedAt, insideCommentLink: false },
    { datetime: "2026-10-04T13:36:10.000Z", insideCommentLink: true },
    { datetime: publishedAt, insideCommentLink: false }
  ];
  assert.equal(extractPublishedAtFromTimestampElements(timestamps), publishedAt);
});

test("returns unavailable when non-comment timestamps are missing, mismatched, or ambiguous", () => {
  assert.equal(extractPublishedAtFromTimestampElements([]), null);
  assert.equal(extractPublishedAtFromTimestampElements([
    { datetime: "2026-10-04T13:38:40.000Z", insideCommentLink: false }
  ]), null);
  assert.equal(extractPublishedAtFromTimestampElements([
    { datetime: "2026-10-04T13:38:40.000Z", insideCommentLink: false },
    { datetime: "2026-10-04T13:39:40.000Z", insideCommentLink: false }
  ]), null);
  assert.equal(extractPublishedAtFromTimestampElements([
    { datetime: "2026-10-04T13:38:40.000Z", insideCommentLink: false },
    { datetime: "2026-10-04T13:38:40.000Z", insideCommentLink: false },
    { datetime: "2026-10-04T13:38:40.000Z", insideCommentLink: false }
  ]), null);
  assert.equal(extractPublishedAtFromTimestampElements([
    { datetime: "not-a-date", insideCommentLink: false },
    { datetime: "not-a-date", insideCommentLink: false }
  ]), null);
});
