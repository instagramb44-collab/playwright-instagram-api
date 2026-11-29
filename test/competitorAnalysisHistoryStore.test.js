const test = require("node:test");
const assert = require("node:assert/strict");

process.env.PLATFORM_SUPABASE_URL = "https://platform.example.test";
process.env.PLATFORM_SUPABASE_SECRET_KEY = "server-only-test-key";

const {
  createCompetitorAnalysisHistory,
  updateCompetitorAnalysisHistory,
  fetchCompetitorAnalysisHistory
} = require("../services/competitorAnalysisHistoryStore");

test("creates history owned by the verified Platform user", async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify([{ id: "history-1" }]), { status: 201 });
  };
  try {
    const row = await createCompetitorAnalysisHistory("user-123", "@Creator.Name");
    assert.equal(row.id, "history-1");
    assert.match(request.url, /competitor_analysis_history\?select=id$/);
    const body = JSON.parse(request.options.body);
    assert.equal(body[0].user_id, "user-123");
    assert.equal(body[0].target_username, "creator.name");
    assert.equal(body[0].profile_url, "https://www.instagram.com/creator.name/");
    assert.equal(request.options.headers.Authorization, "Bearer server-only-test-key");
  } finally {
    global.fetch = originalFetch;
  }
});

test("updates history only when both record and owner IDs match", async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(null, { status: 204 });
  };
  try {
    await updateCompetitorAnalysisHistory("user-123", "history-1", { status: "completed" });
    assert.match(request.url, /id=eq\.history-1/);
    assert.match(request.url, /user_id=eq\.user-123/);
    assert.equal(JSON.parse(request.options.body).status, "completed");
  } finally {
    global.fetch = originalFetch;
  }
});

test("history reads are owner-filtered and limit is capped", async () => {
  const originalFetch = global.fetch;
  let requestUrl;
  global.fetch = async (url) => {
    requestUrl = new URL(url);
    return new Response("[]", { status: 200 });
  };
  try {
    const rows = await fetchCompetitorAnalysisHistory("user-123", 999);
    assert.deepEqual(rows, []);
    assert.equal(requestUrl.searchParams.get("user_id"), "eq.user-123");
    assert.equal(requestUrl.searchParams.get("limit"), "100");
    assert.equal(requestUrl.searchParams.get("order"), "created_at.desc");
  } finally {
    global.fetch = originalFetch;
  }
});

test("detail reads require both the requested record ID and authenticated owner ID", async () => {
  const originalFetch = global.fetch;
  let requestUrl;
  global.fetch = async (url) => {
    requestUrl = new URL(url);
    return new Response(JSON.stringify([{ id: "history-1", user_id: "user-123", reels_data: [] }]), { status: 200 });
  };
  try {
    const { fetchCompetitorAnalysisById } = require("../services/competitorAnalysisHistoryStore");
    const row = await fetchCompetitorAnalysisById("user-123", "history-1");
    assert.equal(row.id, "history-1");
    assert.equal(requestUrl.searchParams.get("id"), "eq.history-1");
    assert.equal(requestUrl.searchParams.get("user_id"), "eq.user-123");
    assert.equal(requestUrl.searchParams.get("limit"), "1");
  } finally {
    global.fetch = originalFetch;
  }
});

test("detail lookup returns null for a record not owned by the authenticated user", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response("[]", { status: 200 });
  try {
    const { fetchCompetitorAnalysisById } = require("../services/competitorAnalysisHistoryStore");
    assert.equal(await fetchCompetitorAnalysisById("other-user", "history-1"), null);
  } finally {
    global.fetch = originalFetch;
  }
});
