const test = require("node:test");
const assert = require("node:assert/strict");

process.env.PLATFORM_SUPABASE_URL = "https://platform.example.test";
process.env.PLATFORM_SUPABASE_SECRET_KEY = "test-service-role-secret";

const {
  updateCompetitorReelEngagement
} = require("../services/competitorAnalysisHistoryStore");

test("Matrix engagement writes use the atomic owner-scoped database RPC", async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      text: async () => JSON.stringify({
        analysisId: "11111111-1111-4111-8111-111111111111",
        shortcode: "DgExact123",
        updatedCount: 1,
        status: "completed"
      })
    };
  };

  try {
    const result = await updateCompetitorReelEngagement(
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
      "DgExact123",
      { likes: 123, comments: null, shares: 0 }
    );

    assert.match(request.url, /\/rest\/v1\/rpc\/reeldata_update_matrix_engagement$/);
    assert.equal(request.options.method, "POST");
    assert.deepEqual(JSON.parse(request.options.body), {
      p_user_id: "22222222-2222-4222-8222-222222222222",
      p_analysis_id: "11111111-1111-4111-8111-111111111111",
      p_shortcode: "DgExact123",
      p_likes: 123,
      p_comments: null,
      p_shares: 0,
      p_status: "completed",
      p_error: null
    });
    assert.equal(result.updatedCount, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Matrix engagement rejects an empty shortcode before database access", async () => {
  await assert.rejects(
    updateCompetitorReelEngagement(
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
      " ",
      { likes: 1 }
    ),
    /A Reel shortcode is required/
  );
});
