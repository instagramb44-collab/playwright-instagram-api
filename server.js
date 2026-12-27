const express = require("express");
const http = require("node:http");
const { randomUUID } = require("crypto");
const { requireSupabaseUser } = require("./middleware/requireSupabaseUser");
const { getConnectionStatus, disconnect } = require("./services/instagramConnectionStore");
const { createPairing, getPairingStatus, acceptPairing, verifyHelperToken, revokeHelperTokens } = require("./services/instagramLocalHelperPairing");
const { lookupReelCreator } = require("./services/instagramReelLookup");
const { scrapeInstagramPublishedDate } = require("./services/instagramPublishedDateScraper");
const { analyzeInstagramCompetitor, normalizeInstagramProfileInput } = require("./services/instagramCompetitorAnalysis");
const {
  createCompetitorAnalysisHistory,
  updateCompetitorAnalysisHistory,
  fetchCompetitorAnalysisHistory,
  fetchCompetitorAnalysisById,
  updateCompetitorReelPublishedAt,
  updateCompetitorReelPubRunState,
  failStaleCompetitorAnalyses
} = require("./services/competitorAnalysisHistoryStore");
const { loadStorageState } = require("./services/instagramConnectionStore");
const { saveCreatorLookupHistory, fetchCreatorLookupHistory } = require("./services/creatorLookupHistoryStore");
const { createLookupSession, getOwnedSession, closeLookupSession, attachReelLookupWebSocket } = require("./services/instagramReelLookupSession");
const {
  createPubRunTask,
  createPubRunFastTask,
  fetchTaskForUser,
  fetchRecentTasksForUser,
  fetchRecentFastTasksForUser,
  fetchRecentResearchTasksForUser,
  prepareFastTaskSlowFallback,
  cancelTask,
  claimNextPendingFastItem,
  fetchFastItemForHelper,
  fetchScraperResultForItem,
  claimFastItemForHelper,
  touchFastItemLease,
  markFastItemForHelper,
  fetchJob,
  updateJob,
  saveScraperResult,
  refreshJobProgress
} = require("./services/scraperTaskStore");
const {
  startPubRunTaskProcessor,
  wakePubRunTaskProcessor
} = require("./services/pubRunTaskProcessor");
const {
  startLoginSession,
  getFrame,
  sendInput,
  completeLoginSession,
  closeUserSessions,
  closeOwnedSession
} = require("./services/instagramBrowserSession");

const app = express();
const PORT = process.env.PORT || 3000;

const ALLOWED_ORIGINS = new Set([
  "https://reeldata-platform.vercel.app",
  "https://reeldata-platform65.vercel.app",
  "https://reeldata-platform65-1cqryikny-instagramb44-8528.vercel.app",
  "https://reeldata-platform-9ug5.vercel.app",
  "https://reeldata-platform6544.vercel.app",
  "https://reeldata-platform-6olvqsrwn-instagramb44-8528.vercel.app",
  "http://localhost:5173"
]);

// Allow preview deployments belonging to this ReelData Vercel project only.
// Vercel creates a new deployment hostname for each preview deployment.
const isAllowedOrigin = (origin) =>
  ALLOWED_ORIGINS.has(origin) ||
  /^https:\/\/reeldata-platform-[a-z0-9-]+-instagramb44-8528\.vercel\.app$/.test(origin);

app.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }

  if (req.method === "OPTIONS") {
    if (origin && !isAllowedOrigin(origin)) {
      return res.sendStatus(403);
    }
    return res.sendStatus(204);
  }

  return next();
});

app.use(express.json({ limit: "1mb" }));

const jobs = new Map();

function validateReelUrl(input) {
  try {
    const url = new URL(input.trim());

    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !["instagram.com", "www.instagram.com"].includes(url.hostname.toLowerCase())) {
      return null;
    }

    const match = url.pathname.match(/^\/(?:reel|reels)\/([A-Za-z0-9_-]+)\/?$/);
    if (!match) return null;

    return {
      normalizedUrl: `https://www.instagram.com/reel/${match[1]}/`,
      shortcode: match[1]
    };
  } catch {
    return null;
  }
}

app.get("/health", (req, res) => {
  res.json({ status: "online", service: "ReelData API" });
});
 
// Durable Pub Run task endpoints. The queue state lives in Platform Supabase,
// so the task is not tied to the browser tab or the Reels Research component.
app.post("/api/tasks/pub-run", requireSupabaseUser, async (req, res, next) => {
  try {
    const submittedItems = req.body?.items;
    if (!Array.isArray(submittedItems) || submittedItems.length === 0) {
      return res.status(400).json({ error: "Select at least one Reel to run Pub Run." });
    }
    if (submittedItems.length > 100) {
      return res.status(400).json({ error: "Maximum 100 Reels allowed per Pub Run task." });
    }

    const items = [];
    for (const submitted of submittedItems) {
      const parsed = typeof submitted?.reelUrl === "string"
        ? validateReelUrl(submitted.reelUrl)
        : null;
      const username = typeof submitted?.username === "string"
        ? submitted.username.trim().replace(/^@+/, "")
        : "";
      const shortcode = typeof submitted?.shortcode === "string"
        ? submitted.shortcode.trim()
        : "";
      const analysisId = typeof submitted?.analysisId === "string"
        ? submitted.analysisId.trim()
        : "";

      if (!parsed || !/^[A-Za-z0-9._]{1,30}$/.test(username) ||
          shortcode !== parsed.shortcode ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(analysisId)) {
        return res.status(400).json({
          error: "One or more selected Reels have invalid URL, username, shortcode, or analysis details.",
          code: "INVALID_PUB_RUN_ITEM"
        });
      }

      items.push({
        inputUrl: submitted.reelUrl,
        normalizedUrl: parsed.normalizedUrl,
        username,
        shortcode,
        analysisId
      });
    }

    const job = await createPubRunTask(req.user.id, items);
    const task = await fetchTaskForUser(job.id, req.user.id);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(task);
    wakePubRunTaskProcessor();
  } catch (error) {
    return next(error);
  }
});


// Create a Fast Pub Run using the same durable Platform Supabase task/result tables.
// Fast items are separate queue item types; the existing Slow extraction route is unchanged.
app.post("/api/tasks/pub-run-fast", requireSupabaseUser, async (req, res, next) => {
  try {
    const submittedItems = req.body?.items;
    if (!Array.isArray(submittedItems) || submittedItems.length === 0) {
      return res.status(400).json({ error: "Select at least one Reel to run Fast Pub Run." });
    }
    if (submittedItems.length > 100) {
      return res.status(400).json({ error: "Maximum 100 Reels allowed per Fast Pub Run task." });
    }

    const items = [];
    for (const submitted of submittedItems) {
      const parsed = typeof submitted?.reelUrl === "string"
        ? validateReelUrl(submitted.reelUrl)
        : null;
      const username = typeof submitted?.username === "string"
        ? submitted.username.trim().replace(/^@+/, "")
        : "";
      // The Reel URL is canonical. Older Competitor Analysis rows can contain
      // truncated shortcode values (for example "g" or "f"); derive the
      // shortcode from the validated URL instead of excluding those Reels.
      const analysisId = typeof submitted?.analysisId === "string"
        ? submitted.analysisId.trim()
        : "";

      if (
        !parsed ||
        !/^[A-Za-z0-9._]{1,30}$/.test(username) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(analysisId)
      ) {
        return res.status(400).json({
          error: "One or more selected Reels have invalid URL, username, or analysis details.",
          code: "INVALID_PUB_RUN_FAST_ITEM"
        });
      }

      items.push({
        inputUrl: submitted.reelUrl,
        normalizedUrl: parsed.normalizedUrl,
        username,
        shortcode: parsed.shortcode,
        analysisId
      });
    }

    const job = await createPubRunFastTask(req.user.id, items);
    const task = await fetchTaskForUser(job.id, req.user.id);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(task);
    wakePubRunTaskProcessor();
  } catch (error) {
    return next(error);
  }
});

// Convert only failed Fast items to the existing Slow queue, preserving their
// item IDs so the eventual scraper_results upsert does not create a second row.
app.post("/api/tasks/pub-run-fast/:taskId/run-failed-using-slow", requireSupabaseUser, async (req, res, next) => {
  try {
    const result = await prepareFastTaskSlowFallback(req.params.taskId, req.user.id);
    if (!result) return res.status(404).json({ error: "Fast Pub Run task not found." });
    if (result.notReady) {
      return res.status(409).json({ error: "Fast extraction is still running. Wait until it finishes before starting Slow fallback." });
    }
    if (!result.converted) {
      return res.status(409).json({ error: "There are no failed Fast Reels available for Slow fallback." });
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      converted: result.converted,
      task: result.task
    });
    wakePubRunTaskProcessor();
  } catch (error) {
    return next(error);
  }
});

app.get("/api/tasks", requireSupabaseUser, async (req, res, next) => {
  try {
    const type = typeof req.query.type === "string" ? req.query.type : "pub_run";
    if (!["pub_run", "pub_run_fast", "pub_run_all"].includes(type)) {
      return res.status(400).json({ error: "Unsupported task type." });
    }
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 50)
      : 20;
    const tasks = type === "pub_run_fast"
      ? await fetchRecentFastTasksForUser(req.user.id, limit)
      : type === "pub_run_all"
        ? await fetchRecentResearchTasksForUser(req.user.id, limit)
        : await fetchRecentTasksForUser(req.user.id, limit);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ items: tasks });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/tasks/:taskId", requireSupabaseUser, async (req, res, next) => {
  try {
    const task = await fetchTaskForUser(req.params.taskId, req.user.id);
    if (!task) return res.status(404).json({ error: "Task not found." });
    res.setHeader("Cache-Control", "no-store");
    return res.json(task);
  } catch (error) {
    return next(error);
  }
});

app.delete("/api/tasks/:taskId", requireSupabaseUser, async (req, res, next) => {
  try {
    const task = await cancelTask(req.params.taskId, req.user.id);
    if (!task) return res.status(404).json({ error: "Task not found." });
    res.setHeader("Cache-Control", "no-store");
    return res.json(task);
  } catch (error) {
    return next(error);
  }
});


// Instagram connection status is scoped to the verified Supabase user.
app.get("/api/instagram/connection", requireSupabaseUser, async (req, res, next) => {
  try {
    const connection = await getConnectionStatus(req.user.id);
    res.json({
      status: connection?.status || "disconnected",
      connectedAt: connection?.connected_at || null,
      updatedAt: connection?.updated_at || null
    });
  } catch (error) {
    next(error);
  }
});

// Create a five-minute, single-use pairing code for the signed-in ReelData user.
app.post("/api/instagram/local-helper/pairing", requireSupabaseUser, async (req, res, next) => {
  try {
    const pairing = await createPairing(req.user.id);
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(pairing);
  } catch (error) {
    next(error);
  }
});

app.get("/api/instagram/local-helper/pairing/:pairingId", requireSupabaseUser, async (req, res, next) => {
  try {
    const pairing = await getPairingStatus(req.params.pairingId, req.user.id);
    if (!pairing) return res.status(404).json({ error: "Pairing not found." });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ status: pairing.status, expiresAt: pairing.expires_at });
  } catch (error) { return next(error); }
});
// The one-time pairing code is the helper's narrowly-scoped proof of user intent.
app.post("/api/instagram/local-helper/complete", async (req, res, next) => {
  try {
    const { pairingCode, storageState } = req.body || {};
    if (JSON.stringify(storageState || {}).length > 800000) {
      return res.status(413).json({ error: "Browser session payload is too large." });
    }
    const paired = await acceptPairing(pairingCode, storageState);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ status: "connected", helperToken: paired.helperToken });
  } catch (error) {
    return next(error);
  }
});

// Local Helper worker authentication is independent from Instagram cookies and
// from the user's Supabase browser session. The bearer token is random and only
// its hash is stored in the sessions project.
async function requireLocalHelper(req, res, next) {
  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return res.status(401).json({ error: "Local Helper authorization is required." });
  try {
    const helper = await verifyHelperToken(match[1]);
    if (!helper) return res.status(401).json({ error: "Local Helper token is invalid or revoked." });
    req.localHelper = helper;
    return next();
  } catch (error) {
    return next(error);
  }
}

app.post("/api/instagram/local-helper/worker/claim", requireLocalHelper, async (req, res, next) => {
  try {
    const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
    const limit = Number.isInteger(req.body?.limit) ? req.body.limit : 5;
    const resumeItemIds = Array.isArray(req.body?.resumeItemIds) ? req.body.resumeItemIds : [];
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(workerId) || limit < 1 || limit > 5 ||
        resumeItemIds.length > 5 || resumeItemIds.some(id => typeof id !== "string")) {
      return res.status(400).json({ error: "A valid worker ID, resume list, and batch size from 1 to 5 are required." });
    }
    const resumedItemIds = [];
    for (const itemId of resumeItemIds) {
      if (await claimFastItemForHelper(itemId, req.localHelper.userId, workerId)) {
        resumedItemIds.push(itemId);
      }
    }
    const items = [];
    for (let index = 0; index < limit; index += 1) {
      const item = await claimNextPendingFastItem(workerId, req.localHelper.userId);
      if (!item) break;
      const job = await fetchJob(item.job_id, req.localHelper.userId);
      if (!job || job.status === "cancelled") {
        await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
          status: "skipped",
          processed_at: new Date().toISOString(),
          locked_at: null,
          locked_by: null,
          error_message: "Task was cancelled before this Reel started."
        });
        continue;
      }
      const metadata = job.request_metadata?.item_metadata?.[item.normalized_url];
      if (!metadata?.username || !metadata?.shortcode) {
        await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
          status: "failed",
          processed_at: new Date().toISOString(),
          locked_at: null,
          locked_by: null,
          error_message: "The saved Pub Run task is missing Reel details."
        });
        await refreshJobProgress(item.job_id, req.localHelper.userId);
        continue;
      }
      const savedResult = await fetchScraperResultForItem(item.id, req.localHelper.userId);
      if (savedResult?.published_at && savedResult.platform_content_id === metadata.shortcode) {
        const targets = metadata.analysisTargets?.length
          ? metadata.analysisTargets
          : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
        for (const target of targets) {
          await updateCompetitorReelPublishedAt(
            req.localHelper.userId,
            target.analysisId,
            target.shortcode,
            savedResult.published_at
          );
        }
        await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
          status: "completed",
          processed_at: new Date().toISOString(),
          locked_at: null,
          locked_by: null,
          error_message: null
        });
        await refreshJobProgress(item.job_id, req.localHelper.userId);
        continue;
      }
      if (!job.started_at) {
        await updateJob(job.id, req.localHelper.userId, {
          status: "processing",
          started_at: new Date().toISOString()
        });
      }
      items.push({
        itemId: item.id,
        jobId: item.job_id,
        reelUrl: item.normalized_url,
        username: metadata.username,
        shortcode: metadata.shortcode,
        analysisId: metadata.analysisId || null,
        analysisTargets: Array.isArray(metadata.analysisTargets) ? metadata.analysisTargets : null
      });
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json({ items, resumedItemIds, batchSize: 5 });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/instagram/local-helper/worker/heartbeat", requireLocalHelper, async (req, res, next) => {
  try {
    const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
    const itemIds = Array.isArray(req.body?.itemIds) ? req.body.itemIds : [];
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(workerId) || itemIds.length > 5 ||
        itemIds.some(id => typeof id !== "string")) {
      return res.status(400).json({ error: "Invalid Local Helper heartbeat payload." });
    }
    const renewed = [];
    for (const itemId of itemIds) {
      if (await touchFastItemLease(itemId, req.localHelper.userId, workerId)) renewed.push(itemId);
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json({ renewed });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/instagram/local-helper/worker/results", requireLocalHelper, async (req, res, next) => {
  try {
    const workerId = typeof req.body?.workerId === "string" ? req.body.workerId.trim() : "";
    const results = Array.isArray(req.body?.results) ? req.body.results : [];
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(workerId) || results.length < 1 || results.length > 5) {
      return res.status(400).json({ error: "Submit between one and five Local Helper results." });
    }

    const acknowledgements = [];
    const changedJobs = new Set();
    for (const result of results) {
      try {
        const itemId = typeof result?.itemId === "string" ? result.itemId : "";
        const item = await fetchFastItemForHelper(itemId, req.localHelper.userId);
        if (!item) throw new Error("Fast task item not found.");
        if (item.status === "completed" || item.status === "failed" || item.status === "skipped") {
          changedJobs.add(item.job_id);
          acknowledgements.push({ itemId, accepted: true, alreadyFinal: true });
          continue;
        }
        if (!await claimFastItemForHelper(itemId, req.localHelper.userId, workerId)) {
          throw new Error("This Reel is currently leased by another Local Helper or is no longer available.");
        }
        const job = await fetchJob(item.job_id, req.localHelper.userId);
        const metadata = job?.request_metadata?.item_metadata?.[item.normalized_url];
        if (!job) throw new Error("Fast task not found.");
        if (job.status === "cancelled") {
          const marked = await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
            status: "skipped",
            processed_at: new Date().toISOString(),
            locked_at: null,
            locked_by: null,
            error_message: "Task was cancelled by the user."
          });
          if (!marked) throw new Error("The cancelled Reel lease changed before acknowledgement.");
          changedJobs.add(item.job_id);
          acknowledgements.push({ itemId, accepted: true, cancelled: true });
          continue;
        }
        if (!metadata?.shortcode || result.shortcode !== metadata.shortcode) {
          throw new Error("The submitted result does not match the exact Reel shortcode.");
        }

        if (result.status === "FOUND") {
          const publishedAt = typeof result.publishedAt === "string" ? result.publishedAt : "";
          const parsedDate = Date.parse(publishedAt);
          if (!publishedAt || !Number.isFinite(parsedDate)) {
            throw new Error("A valid publication timestamp is required for a successful result.");
          }
          const normalizedPublishedAt = new Date(parsedDate).toISOString();
          await saveScraperResult(item, { ...metadata, extractionSource: "FAST" }, {
            status: "completed",
            publishedDate: normalizedPublishedAt,
            ageHours: null
          });
          const targets = metadata.analysisTargets?.length
            ? metadata.analysisTargets
            : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
          for (const target of targets) {
            await updateCompetitorReelPublishedAt(
              req.localHelper.userId,
              target.analysisId,
              target.shortcode,
              normalizedPublishedAt
            );
          }
          const marked = await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
            status: "completed",
            processed_at: new Date().toISOString(),
            locked_at: null,
            locked_by: null,
            error_message: null
          });
          if (!marked) throw new Error("The Reel lease changed before the result was acknowledged.");
        } else if (result.status === "FAILED") {
          const reason = typeof result.reason === "string" && result.reason.trim()
            ? result.reason.trim().slice(0, 500)
            : "Fast extraction did not return a verified publication timestamp.";
          const targets = metadata.analysisTargets?.length
            ? metadata.analysisTargets
            : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
          for (const target of targets) {
            await updateCompetitorReelPubRunState(
              req.localHelper.userId,
              target.analysisId,
              target.shortcode,
              { status: "failed", method: "fast", error: reason }
            );
          }
          const marked = await markFastItemForHelper(item.id, req.localHelper.userId, workerId, {
            status: "failed",
            processed_at: new Date().toISOString(),
            locked_at: null,
            locked_by: null,
            error_message: reason
          });
          if (!marked) throw new Error("The Reel lease changed before the failure was acknowledged.");
        } else {
          throw new Error("Result status must be FOUND or FAILED.");
        }
        changedJobs.add(item.job_id);
        acknowledgements.push({ itemId, accepted: true });
      } catch (error) {
        acknowledgements.push({
          itemId: typeof result?.itemId === "string" ? result.itemId : null,
          accepted: false,
          error: (error?.message || "Result was not accepted.").slice(0, 240)
        });
      }
    }

    for (const jobId of changedJobs) {
      await refreshJobProgress(jobId, req.localHelper.userId);
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json({ acknowledgements });
  } catch (error) {
    return next(error);
  }
});

// Start a short-lived, user-owned remote browser for manual Instagram login.
app.post("/api/instagram/login/session", requireSupabaseUser, async (req, res, next) => {
  try {
    const session = await startLoginSession(req.user.id);
    res.status(201).json(session);
  } catch (error) {
    next(error);
  }
});

app.get("/api/instagram/login/session/:sessionId/frame", requireSupabaseUser, async (req, res, next) => {
  try {
    const frame = await getFrame(req.params.sessionId, req.user.id);
    if (!frame) return res.status(404).json({ error: "Browser session expired or not found." });
    res.setHeader("Cache-Control", "no-store");
    res.type("jpeg").send(frame);
  } catch (error) {
    next(error);
  }
});

app.post("/api/instagram/login/session/:sessionId/input", requireSupabaseUser, async (req, res, next) => {
  try {
    const accepted = await sendInput(req.params.sessionId, req.user.id, req.body || {});
    if (!accepted) return res.status(404).json({ error: "Browser session expired or not found." });
    res.setHeader("Cache-Control", "no-store");
    res.json({ accepted: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/instagram/login/session/:sessionId/complete", requireSupabaseUser, async (req, res, next) => {
  try {
    const connected = await completeLoginSession(req.params.sessionId, req.user.id);
    if (!connected) {
      return res.status(409).json({ error: "Instagram login is not complete yet. Finish logging in inside the browser." });
    }
    res.json({ status: "connected" });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/instagram/login/session/:sessionId", requireSupabaseUser, async (req, res, next) => {
  try {
    const closed = await closeOwnedSession(req.params.sessionId, req.user.id);
    if (!closed) return res.status(404).json({ error: "Browser session expired or not found." });
    res.json({ status: "closed" });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/instagram/connection", requireSupabaseUser, async (req, res, next) => {
  try {
    await closeUserSessions(req.user.id);
    await disconnect(req.user.id);
    await revokeHelperTokens(req.user.id);
    res.json({ status: "disconnected" });
  } catch (error) {
    next(error);
  }
});

// Start a short-lived live browser session for a Reel creator lookup.
app.post("/api/instagram/reel/lookup/session", requireSupabaseUser, async (req, res, next) => {
  try {
    const input = req.body?.url;
    const parsed = typeof input === "string" ? validateReelUrl(input) : null;
    if (!parsed) return res.status(400).json({ error: "Please provide a valid Instagram Reel URL.", code: "INVALID_REEL_URL" });
    const storageState = await loadStorageState(req.user.id);
    if (!storageState) return res.status(409).json({ error: "Connect your Instagram account before looking up Reel creators.", code: "INSTAGRAM_NOT_CONNECTED" });
    const session = createLookupSession(req.user.id, parsed.normalizedUrl, parsed.shortcode);
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json(session);
  } catch (error) { return next(error); }
});

app.delete("/api/instagram/reel/lookup/session/:sessionId", requireSupabaseUser, async (req, res, next) => {
  try {
    const session = getOwnedSession(req.params.sessionId, req.user.id);
    if (!session) return res.status(204).end();
    await closeLookupSession(session.sessionId);
    return res.status(204).end();
  } catch (error) { return next(error); }
});
// Look up the creator of one Reel using the signed-in user's saved Instagram session.
app.post("/api/instagram/reel/profile", requireSupabaseUser, async (req, res, next) => {
  try {
    const input = req.body?.url;
    const parsed = typeof input === "string" ? validateReelUrl(input) : null;
    if (!parsed) {
      return res.status(400).json({
        error: "Please provide a valid Instagram Reel URL.",
        code: "INVALID_REEL_URL"
      });
    }

    const creator = await lookupReelCreator(req.user.id, parsed.normalizedUrl);
    return res.json({
      reelUrl: parsed.normalizedUrl,
      shortcode: parsed.shortcode,
      creator
    });
  } catch (error) {
    return next(error);
  }
});


// Extract one Reel's original publication date using an isolated scraper.
// This route shares the existing browser-capacity guard and saved user session;
// it does not modify or call the Competitor Analysis extraction pipeline.
app.post("/api/instagram/reel/published-date", requireSupabaseUser, async (req, res, next) => {
  try {
    const input = req.body?.reelUrl;
    const parsed = typeof input === "string" ? validateReelUrl(input) : null;
    if (!parsed) {
      return res.status(400).json({
        success: false,
        error: "Please provide a valid Instagram Reel URL.",
        code: "INVALID_REEL_URL"
      });
    }

    const username = typeof req.body?.username === "string"
      ? req.body.username.trim().replace(/^@+/, "")
      : "";
    if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) {
      return res.status(400).json({
        success: false,
        error: "Please provide the Instagram username for this Reel.",
        code: "INVALID_INSTAGRAM_USERNAME"
      });
    }

    const result = await scrapeInstagramPublishedDate(req.user.id, parsed.normalizedUrl, username);
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      success: result.status === "completed",
      reelUrl: parsed.normalizedUrl,
      shortcode: parsed.shortcode,
      publishedDate: result.publishedDate,
      ageHours: result.ageHours,
      status: result.status
    });
  } catch (error) {
    return next(error);
  }
});

// Analyze a public Instagram competitor profile using the signed-in user's
// saved Instagram browser session. Persist each run under the verified Platform user.
app.post("/api/competitor-analysis", requireSupabaseUser, async (req, res, next) => {
  let historyId;
  try {
    const input = req.body?.username ?? req.body?.profileUrl ?? req.body?.url;
    const target = normalizeInstagramProfileInput(input);
    if (!target) {
      const validationError = new Error("Enter a valid Instagram username or profile URL.");
      validationError.status = 400;
      validationError.code = "INVALID_INSTAGRAM_PROFILE";
      throw validationError;
    }
    const history = await createCompetitorAnalysisHistory(req.user.id, target);
    historyId = history.id;
    await updateCompetitorAnalysisHistory(req.user.id, historyId, {
      status: "processing",
      started_at: new Date().toISOString()
    });

    const result = await analyzeInstagramCompetitor(req.user.id, target.username);
    const { reels, ...profileData } = result;
    const extractedReels = Array.isArray(reels) ? reels : [];
    const extractionStatus = extractedReels.length > 0 ? "completed" : "partially_completed";
    await updateCompetitorAnalysisHistory(req.user.id, historyId, {
      status: extractionStatus,
      profile_data: profileData,
      reels_data: extractedReels,
      error_message: extractedReels.length > 0
        ? null
        : "Profile details were retrieved, but no Reel items could be extracted. Instagram may have withheld the Reel grid or the extraction was incomplete.",
      completed_at: new Date().toISOString()
    });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ ...result, analysisId: historyId });
  } catch (error) {
    if (historyId) {
      await updateCompetitorAnalysisHistory(req.user.id, historyId, {
        status: "failed",
        error_message: (error.message || "Competitor analysis failed.").slice(0, 500),
        completed_at: new Date().toISOString()
      }).catch((historyError) => {
        console.error("[Competitor Analysis] Failed to update history status:", historyError.message);
      });
    }
    return next(error);
  }
});

app.patch("/api/competitor-analysis/:analysisId/reels/:shortcode/published-date", requireSupabaseUser, async (req, res, next) => {
  try {
    const shortcode = String(req.params.shortcode || "");
    const publishedAt = typeof req.body?.publishedAt === "string"
      ? req.body.publishedAt.trim()
      : "";
    if (!/^[A-Za-z0-9_-]{5,20}$/.test(shortcode)) {
      return res.status(400).json({ error: "Invalid Reel shortcode.", code: "INVALID_REEL_SHORTCODE" });
    }
    const parsedDate = Date.parse(publishedAt);
    if (!publishedAt || !Number.isFinite(parsedDate)) {
      return res.status(400).json({ error: "A valid Reel publication date is required.", code: "INVALID_PUBLISHED_DATE" });
    }
    const updatedReel = await updateCompetitorReelPublishedAt(
      req.user.id,
      req.params.analysisId,
      shortcode,
      new Date(parsedDate).toISOString()
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({ success: true, reel: updatedReel });
  } catch (error) {
    return next(error);
  }
});

app.get("/api/competitor-analysis/history", requireSupabaseUser, async (req, res, next) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 100)
      : 50;
    const items = await fetchCompetitorAnalysisHistory(req.user.id, limit);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ items });
  } catch (error) {
    return next(error);
  }
});


// Return one saved analysis only when it belongs to the authenticated Platform user.
// Keep this before other parameterized competitor routes.
async function handleCompetitorAnalysisDetail(req, res, next) {
  try {
    const item = await fetchCompetitorAnalysisById(req.user.id, req.params.analysisId);
    if (!item) return res.status(404).json({ error: "Competitor analysis not found." });
    const profileData = item.profile_data && typeof item.profile_data === "object"
      ? item.profile_data
      : null;
    const reels = Array.isArray(item.reels_data) ? item.reels_data : [];
    const payload = {
      id: item.id,
      analysisId: item.id,
      userId: item.user_id,
      targetUsername: item.target_username,
      targetProfileUrl: item.profile_url,
      status: item.status,
      createdAt: item.created_at,
      updatedAt: item.updated_at,
      startedAt: item.started_at,
      completedAt: item.completed_at,
      errorMessage: item.error_message,
      warningMessage: item.status === "partially_completed" ? item.error_message : null,
      profile: profileData ? {
        ...profileData,
        username: profileData.username || item.target_username,
        profileUrl: profileData.profileUrl || item.profile_url
      } : null,
      reels,
      reelsCount: reels.length
    };
    res.setHeader("Cache-Control", "no-store");
    return res.json(payload);
  } catch (error) {
    return next(error);
  }
}

app.get("/api/competitor-analysis/:analysisId", requireSupabaseUser, handleCompetitorAnalysisDetail);
// Backward-compatible plural alias used by older frontend builds.
app.get("/api/competitor-analyses/:analysisId", requireSupabaseUser, handleCompetitorAnalysisDetail);

// History is server-only and scoped to the verified Platform Supabase user.
app.get("/api/creator-lookups/history", requireSupabaseUser, async (req, res, next) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 200)
      : 200;
    const items = await fetchCreatorLookupHistory(req.user.id, limit);
    return res.json({ items });
  } catch (error) {
    return next(error);
  }
});

// Find Creator runs each lookup synchronously and returns final results only.
// Lookups are sequential because the Render service has one shared Chromium slot.
app.post("/api/jobs", requireSupabaseUser, async (req, res) => {
  const { urls } = req.body || {};

  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: "Please provide an array of Reel URLs." });
  }
  if (urls.length > 100) {
    return res.status(400).json({ error: "Maximum 100 Reel URLs allowed per batch." });
  }

  const results = [];
  for (const input of urls) {
    const id = randomUUID();
    const parsed = typeof input === "string" ? validateReelUrl(input) : null;
    const reelUrl = parsed ? parsed.normalizedUrl : String(input);

    if (!parsed) {
      results.push({
        id,
        reelUrl,
        creator: null,
        username: null,
        profileName: null,
        profileUrl: null,
        error: "Unable to find creator. Please try again."
      });
      continue;
    }

    try {
      const creator = await lookupReelCreator(req.user.id, parsed.normalizedUrl);
      const safeCreator = {
        username: creator.username,
        profileName: creator.profileName || null,
        profileUrl: creator.profileUrl || `https://www.instagram.com/${creator.username}/`
      };
      results.push({
        id,
        reelUrl,
        creator: safeCreator,
        ...safeCreator
      });
    } catch (error) {
      console.warn("[Find Creator] lookup failed", {
        userId: req.user.id,
        shortcode: parsed.shortcode,
        status: Number.isInteger(error.status) ? error.status : 502,
        code: error.code || "CREATOR_LOOKUP_FAILED"
      });
      results.push({
        id,
        reelUrl,
        creator: null,
        username: null,
        profileName: null,
        profileUrl: null,
        error: "Unable to find creator. Please try again."
      });
    }
  }

  const batchId = randomUUID();
  await saveCreatorLookupHistory(req.user.id, results, batchId);

  return res.status(200).json({
    jobId: batchId,
    total: results.length,
    results
  });
});

app.get("/api/jobs/:jobId", requireSupabaseUser, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id) {
    return res.status(404).json({ error: "Job not found." });
  }
  const { results, userId, ...jobDetails } = job;
  res.json(jobDetails);
});

app.get("/api/jobs/:jobId/results", requireSupabaseUser, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id) {
    return res.status(404).json({ error: "Job not found." });
  }
  res.json({ jobId: job.id, total: job.results.length, results: job.results });
});

app.use((error, req, res, next) => {
  console.error("API error:", error.message);
  res.status(error.status || 500).json({
    error: error.status ? error.message : "An unexpected server error occurred.",
    ...(error.code ? { code: error.code } : {})
  });
});

const server = http.createServer(app);
attachReelLookupWebSocket(server, ALLOWED_ORIGINS);

// A previous Render process may have been OOM-killed while a history row was
// processing. Recover interrupted rows at startup and periodically while the
// service is running. Normal analyses complete well inside this three-minute
// safety window; this also prevents history rows staying Processing forever.
const STALE_COMPETITOR_ANALYSIS_MINUTES = 3;
async function recoverStaleCompetitorAnalyses() {
  try {
    const count = await failStaleCompetitorAnalyses(STALE_COMPETITOR_ANALYSIS_MINUTES);
    if (count) {
      console.warn("[Competitor Analysis] marked interrupted analyses as failed", { count });
    }
  } catch (error) {
    console.error("[Competitor Analysis] stale history recovery failed", error.message);
  }
}
recoverStaleCompetitorAnalyses();
const staleAnalysisRecoveryTimer = setInterval(recoverStaleCompetitorAnalyses, 60 * 1000);
staleAnalysisRecoveryTimer.unref();

startPubRunTaskProcessor();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ReelData API running on port ${PORT}`);
});
