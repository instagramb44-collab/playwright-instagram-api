const PLATFORM_SUPABASE_URL = process.env.PLATFORM_SUPABASE_URL;
const PLATFORM_SUPABASE_SECRET_KEY = process.env.PLATFORM_SUPABASE_SECRET_KEY;

function getConfig() {
  if (!PLATFORM_SUPABASE_URL || !PLATFORM_SUPABASE_SECRET_KEY) {
    const error = new Error("Platform Supabase server secret is not configured.");
    error.status = 503;
    throw error;
  }
  return {
    url: PLATFORM_SUPABASE_URL.replace(/\/$/, ""),
    key: PLATFORM_SUPABASE_SECRET_KEY
  };
}

async function platformRequest(path, options = {}) {
  const config = getConfig();
  const response = await fetch(config.url + "/rest/v1/" + path, {
    ...options,
    headers: {
      apikey: config.key,
      Authorization: "Bearer " + config.key,
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("[Competitor Analysis History] Platform database request failed", {
      status: response.status,
      detail: detail.slice(0, 300)
    });
    const error = new Error("Unable to save or load competitor analysis history.");
    error.status = 502;
    throw error;
  }
  const body = await response.text();
  if (!body.trim()) return [];
  return JSON.parse(body);
}

function normalizeInput(input) {
  if (input && typeof input === "object" &&
      typeof input.username === "string" && typeof input.profileUrl === "string") {
    return { username: input.username.toLowerCase(), profileUrl: input.profileUrl };
  }
  if (typeof input !== "string") return { username: "unknown", profileUrl: "https://www.instagram.com/" };
  const value = input.trim();
  let username = value.startsWith("@") ? value.slice(1) : value;
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      username = url.pathname.split("/").filter(Boolean)[0] || "unknown";
    } catch {
      username = "unknown";
    }
  }
  username = String(username || "unknown").toLowerCase().slice(0, 30);
  return {
    username,
    profileUrl: "https://www.instagram.com/" + encodeURIComponent(username) + "/"
  };
}

async function createCompetitorAnalysisHistory(userId, input) {
  if (!userId) throw new Error("Verified Platform user ID is required.");
  const target = normalizeInput(input);
  const rows = await platformRequest("competitor_analysis_history?select=id", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      user_id: userId,
      target_username: target.username,
      profile_url: target.profileUrl
    }])
  });
  if (!Array.isArray(rows) || !rows[0]?.id) {
    const error = new Error("Unable to create competitor analysis history record.");
    error.status = 502;
    throw error;
  }
  return rows[0];
}

async function updateCompetitorAnalysisHistory(userId, historyId, patch) {
  if (!userId || !historyId) throw new Error("Verified user and history IDs are required.");
  const query = new URLSearchParams({
    id: "eq." + historyId,
    user_id: "eq." + userId
  });
  await platformRequest("competitor_analysis_history?" + query.toString(), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() })
  });
}

async function fetchCompetitorAnalysisHistory(userId, limit = 50) {
  if (!userId) throw new Error("Verified Platform user ID is required.");
  const safeLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  const query = new URLSearchParams({
    select: "id,target_username,profile_url,status,profile_data,reels_data,error_message,created_at,started_at,completed_at,updated_at",
    user_id: "eq." + userId,
    order: "created_at.desc",
    limit: String(safeLimit)
  });
  return platformRequest("competitor_analysis_history?" + query.toString(), { method: "GET" });
}

async function fetchCompetitorAnalysisById(userId, historyId) {
  if (!userId || !historyId) throw new Error("Verified user and history IDs are required.");
  const query = new URLSearchParams({
    select: "id,user_id,target_username,profile_url,status,profile_data,reels_data,error_message,created_at,started_at,completed_at,updated_at",
    id: "eq." + historyId,
    user_id: "eq." + userId,
    limit: "1"
  });
  const rows = await platformRequest("competitor_analysis_history?" + query.toString(), { method: "GET" });
  return Array.isArray(rows) ? rows[0] || null : null;
}


async function updateCompetitorReelPubRunState(userId, historyId, shortcode, state = {}) {
  const history = await fetchCompetitorAnalysisById(userId, historyId);
  if (!history) {
    const error = new Error("Competitor analysis not found.");
    error.status = 404;
    throw error;
  }

  const reels = Array.isArray(history.reels_data) ? history.reels_data : [];
  const normalizeShortcode = (value) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (/^[A-Za-z0-9_-]{5,20}$/.test(trimmed)) return trimmed;
    try {
      const parsed = new URL(trimmed);
      const match = parsed.pathname.match(/(?:^|\/)(?:reel|reels|p)\/([A-Za-z0-9_-]+)\/?$/i);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  };
  const targetShortcode = normalizeShortcode(shortcode);
  const index = reels.findIndex(reel => {
    if (!reel || typeof reel !== "object") return false;
    const storedShortcodes = [
      reel.shortcode,
      reel.reelShortcode,
      reel.reel_shortcode,
      reel.reelUrl,
      reel.reel_url,
      reel.url,
      reel.permalink
    ].map(normalizeShortcode).filter(Boolean);
    return targetShortcode && storedShortcodes.includes(targetShortcode);
  });
  if (index < 0) {
    const error = new Error("Reel was not found in this competitor analysis.");
    error.status = 404;
    throw error;
  }

  const current = reels[index];
  const patch = {};
  const requestedDate = typeof state.publishedAt === "string" ? state.publishedAt : null;
  const existingDate = typeof current.publishedAt === "string" &&
    Number.isFinite(Date.parse(current.publishedAt))
    ? current.publishedAt
    : null;

  // A previously verified publication date is authoritative and is never overwritten.
  if (!existingDate && requestedDate && Number.isFinite(Date.parse(requestedDate))) {
    patch.publishedAt = requestedDate;
  }
  if (["waiting", "processing", "completed", "failed", "unavailable"].includes(state.status)) {
    patch.publishedAtStatus = existingDate ? "completed" : state.status;
  }
  if (state.method === "fast" || state.method === "slow") {
    patch.publishedAtMethod = state.method;
  }
  if (typeof state.error === "string" && state.error.trim()) {
    patch.publishedAtError = state.error.trim().slice(0, 500);
  } else if (state.status === "processing" || state.status === "completed" || state.status === "waiting") {
    patch.publishedAtError = null;
  }

  if (Object.keys(patch).length === 0) return current;
  const updatedReels = reels.map((reel, reelIndex) =>
    reelIndex === index ? { ...reel, ...patch } : reel
  );
  await updateCompetitorAnalysisHistory(userId, historyId, { reels_data: updatedReels });
  return updatedReels[index];
}

async function updateCompetitorReelPublishedAt(userId, historyId, shortcode, publishedAt) {
  return updateCompetitorReelPubRunState(userId, historyId, shortcode, {
    status: "completed",
    publishedAt
  });
}

async function updateCompetitorReelEngagement(userId, historyId, shortcode, metrics = {}) {
  const history = await fetchCompetitorAnalysisById(userId, historyId);
  if (!history) {
    const error = new Error("Competitor analysis not found.");
    error.status = 404;
    throw error;
  }
  const reels = Array.isArray(history.reels_data) ? history.reels_data : [];
  const target = typeof shortcode === "string" ? shortcode.trim() : "";
  const index = reels.findIndex(reel => {
    if (!reel || typeof reel !== "object") return false;
    const candidates = [reel.shortcode, reel.reelShortcode, reel.reel_shortcode,
      reel.reelUrl, reel.reel_url, reel.url, reel.permalink];
    return candidates.some(value => {
      if (typeof value !== "string") return false;
      if (value === target) return true;
      try {
        const url = new URL(value);
        return url.pathname.match(/\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/i)?.[1] === target;
      } catch { return false; }
    });
  });
  if (index < 0) {
    const error = new Error("Reel was not found in this competitor analysis.");
    error.status = 404;
    throw error;
  }
  const patch = {};
  for (const key of ["likes", "comments", "shares"]) {
    const value = metrics[key];
    if (Number.isSafeInteger(value) && value >= 0) patch[key] = value;
  }
  if (!Object.keys(patch).length) return reels[index];
  const updatedReels = reels.map((reel, reelIndex) =>
    reelIndex === index ? { ...reel, ...patch } : reel
  );
  await updateCompetitorAnalysisHistory(userId, historyId, { reels_data: updatedReels });
  return updatedReels[index];
}

async function failStaleCompetitorAnalyses(olderThanMinutes = 10) {
  const minutes = Number.isFinite(olderThanMinutes)
    ? Math.min(60, Math.max(5, Math.floor(olderThanMinutes)))
    : 10;
  const cutoff = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const query = new URLSearchParams({
    status: "eq.processing",
    started_at: "lt." + cutoff
  });
  const rows = await platformRequest("competitor_analysis_history?" + query.toString(), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "failed",
      error_message: "Analysis was interrupted before completion. Please run the analysis again.",
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
  });
  return Array.isArray(rows) ? rows.length : 0;
}

module.exports = {
  failStaleCompetitorAnalyses,
  createCompetitorAnalysisHistory,
  updateCompetitorAnalysisHistory,
  fetchCompetitorAnalysisHistory,
  fetchCompetitorAnalysisById,
  updateCompetitorReelPublishedAt,
  updateCompetitorReelPubRunState,
  updateCompetitorReelEngagement
};
