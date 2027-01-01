const { randomUUID } = require("node:crypto");
const {
  scrapeInstagramPublishedDate,
  closePublishedDateBrowserSession
} = require("./instagramPublishedDateScraper");
const {
  scrapeInstagramPublishedDateFast,
  closePublishedDateFastBrowserSession
} = require("./instagramPublishedDateFastScraper");
const { updateCompetitorReelPublishedAt, updateCompetitorReelPubRunState, updateCompetitorReelEngagement } = require("./competitorAnalysisHistoryStore");
const { scrapeInstagramEngagement } = require("./instagramEngagementScraper");
const {
  claimNextPendingItem,
  claimNextPendingFastItem,
  claimNextPendingMatrixItem,
  markItem,
  saveScraperResult,
  fetchJob,
  updateJob,
  refreshJobProgress,
  recoverExpiredItemLocks,
  recoverExpiredFastItemLocks,
  recoverExpiredMatrixItemLocks,
  getNextQueueWakeDelayMs
} = require("./scraperTaskStore");

const WORKER_ID = "reeldata-api-" + process.pid + "-" + randomUUID();
let processorStarted = false;
let draining = false;
let wakeRequested = false;
let scheduledWakeTimer = null;

function retryDelayMs(attemptCount) {
  return Math.min(60000, 10000 * Math.max(1, attemptCount));
}

function shouldRetry(error, attemptCount, maxAttempts) {
  if (attemptCount >= maxAttempts) return false;
  const status = Number.isInteger(error?.status) ? error.status : 0;
  return status === 429 || status >= 500 || status === 0;
}

async function processClaimedMatrixItem(item) {
  try {
    const job = await fetchJob(item.job_id, item.user_id);
    if (!job || job.status === "cancelled") {
      await markItem(item.id, {
        status: "skipped",
        processed_at: new Date().toISOString(),
        locked_at: null,
        locked_by: null,
        error_message: "Task was cancelled before this Reel started."
      });
      return;
    }

    const metadata = job.request_metadata?.item_metadata?.[item.normalized_url];
    if (!metadata?.username || !metadata?.shortcode || !metadata?.analysisId) {
      throw new Error("The saved Matrix Run task is missing Reel details.");
    }
    if (!job.started_at) {
      await updateJob(job.id, job.user_id, {
        status: "processing",
        started_at: new Date().toISOString()
      });
    }

    // Matrix uses the same Render Chromium capacity as publication-date extraction.
    // Close idle date contexts before launching the Matrix browser.
    await closePublishedDateBrowserSession();
    await closePublishedDateFastBrowserSession();

    const result = await scrapeInstagramEngagement(
      item.user_id,
      item.normalized_url,
      metadata.shortcode
    );
    const targets = metadata.analysisTargets?.length
      ? metadata.analysisTargets
      : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];

    for (const target of targets) {
      await updateCompetitorReelEngagement(
        item.user_id,
        target.analysisId,
        target.shortcode,
        result
      );
    }

    await markItem(item.id, {
      status: "completed",
      processed_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: null
    });
  } catch (error) {
    const retry = shouldRetry(error, item.attempt_count, item.max_attempts);
    const message = (error?.message || "Matrix Run failed.").slice(0, 500);
    await markItem(item.id, {
      status: retry ? "pending" : "failed",
      available_at: retry
        ? new Date(Date.now() + retryDelayMs(item.attempt_count)).toISOString()
        : new Date().toISOString(),
      processed_at: retry ? null : new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: message
    });
    console.warn("[Matrix Run] Reel task item failed", {
      jobId: item.job_id,
      itemId: item.id,
      attempt: item.attempt_count,
      willRetry: retry,
      code: error?.code || null,
      status: error?.status || null
    });
  } finally {
    await refreshJobProgress(item.job_id, item.user_id).catch(error => {
      console.error("[Matrix Run] Unable to refresh task progress:", error.message);
    });
  }
}

async function processClaimedItem(item) {
  const job = await fetchJob(item.job_id, item.user_id);
  if (!job || job.status === "cancelled") {
    await markItem(item.id, {
      status: "skipped",
      processed_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: "Task was cancelled before this Reel started."
    });
    return;
  }

  const metadata = job.request_metadata?.item_metadata?.[item.normalized_url];
  if (!metadata?.username || !metadata?.shortcode || !metadata?.analysisId) {
    await markItem(item.id, {
      status: "failed",
      processed_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: "The saved Pub Run task is missing Reel details."
    });
    await refreshJobProgress(item.job_id, item.user_id);
    return;
  }

  try {
    const isFastItem = item.item_type === "published_date_fast";
    const historyTargets = metadata.analysisTargets?.length
      ? metadata.analysisTargets
      : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
    const extractionMethod = isFastItem ? "fast" : "slow";
    for (const target of historyTargets) {
      await updateCompetitorReelPubRunState(item.user_id, target.analysisId, target.shortcode, {
        status: "processing",
        method: extractionMethod
      });
    }

    if (!job.started_at) {
      await updateJob(job.id, job.user_id, { status: "processing", started_at: new Date().toISOString() });
    }

    // Both methods share the one Render Chromium slot. Close the other method's
    // idle context before switching engines so Fast and Slow never compete for memory.
    if (isFastItem) {
      await closePublishedDateBrowserSession();
    } else {
      await closePublishedDateFastBrowserSession();
    }

    // The existing Slow scraper call and its extraction logic remain unchanged.
    const result = isFastItem
      ? await scrapeInstagramPublishedDateFast(item.user_id, item.normalized_url, metadata.username)
      : await scrapeInstagramPublishedDate(
          item.user_id,
          item.normalized_url,
          metadata.username
        );

    // A Fast miss is a real failed item, not a completed/unavailable result.
    // It is left for the user's explicit Run Failed Reels Using Slow action.
    if (isFastItem && (result.status !== "completed" || !result.publishedDate)) {
      const errorMessage = (result.reason || "Fast extraction did not return a verified publication date.").slice(0, 500);
      await markItem(item.id, {
        status: "failed",
        processed_at: new Date().toISOString(),
        locked_at: null,
        locked_by: null,
        error_message: errorMessage
      });
      for (const target of historyTargets) {
        await updateCompetitorReelPubRunState(item.user_id, target.analysisId, target.shortcode, {
          status: "failed",
          method: extractionMethod,
          error: errorMessage
        });
      }
      return;
    }

    await saveScraperResult(item, metadata, result);

    if (result.status === "completed" && result.publishedDate) {
      const historyTargets = metadata.analysisTargets?.length
        ? metadata.analysisTargets
        : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
      for (const target of historyTargets) {
        await updateCompetitorReelPublishedAt(
          item.user_id,
          target.analysisId,
          target.shortcode,
          result.publishedDate
        );
      }
    }

    await markItem(item.id, {
      status: "completed",
      processed_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: result.status === "completed"
        ? null
        : "Instagram did not provide a publication date."
    });
    if (result.status !== "completed" || !result.publishedDate) {
      for (const target of historyTargets) {
        await updateCompetitorReelPubRunState(item.user_id, target.analysisId, target.shortcode, {
          status: isFastItem ? "failed" : "unavailable",
          method: extractionMethod,
          error: "Instagram did not provide a verified publication date."
        });
      }
    }
  } catch (error) {
    const retry = shouldRetry(error, item.attempt_count, item.max_attempts);
    const message = (error?.message || "Pub Run failed.").slice(0, 500);
    await markItem(item.id, {
      status: retry ? "pending" : "failed",
      available_at: retry
        ? new Date(Date.now() + retryDelayMs(item.attempt_count)).toISOString()
        : new Date().toISOString(),
      processed_at: retry ? null : new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: message
    });
    const metadata = (await fetchJob(item.job_id, item.user_id))?.request_metadata?.item_metadata?.[item.normalized_url];
    if (metadata?.analysisId && metadata?.shortcode) {
      const historyTargets = metadata.analysisTargets?.length
        ? metadata.analysisTargets
        : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
      for (const target of historyTargets) {
        await updateCompetitorReelPubRunState(item.user_id, target.analysisId, target.shortcode, {
          status: retry ? "waiting" : "failed",
          method: item.item_type === "published_date_fast" ? "fast" : "slow",
          error: retry ? null : message
        }).catch(stateError => {
          console.warn("[Pub Run] Unable to synchronize shared Reel status:", stateError.message);
        });
      }
    }
    console.warn("[Pub Run] Reel task item failed", {
      jobId: item.job_id,
      itemId: item.id,
      attempt: item.attempt_count,
      willRetry: retry,
      code: error?.code || null,
      status: error?.status || null
    });
  } finally {
    await refreshJobProgress(item.job_id, item.user_id).catch(error => {
      console.error("[Pub Run] Unable to refresh task progress:", error.message);
    });
  }
}

function scheduleQueueWake(delayMs) {
  if (scheduledWakeTimer) clearTimeout(scheduledWakeTimer);
  scheduledWakeTimer = setTimeout(() => {
    scheduledWakeTimer = null;
    wakePubRunTaskProcessor();
  }, Math.max(1000, delayMs));
  scheduledWakeTimer.unref();
}

async function drainPubRunQueue() {
  if (draining) return;
  draining = true;

  try {
    await recoverExpiredItemLocks(5);
    await recoverExpiredFastItemLocks(5);
    await recoverExpiredMatrixItemLocks(5);

    // Deliberately sequential: Fast and Slow share one Chromium slot.
    // Fast items are preferred; only an explicit fallback changes an item
    // to published_date so the unchanged Slow scraper can process it.
    while (true) {
      const item = await claimNextPendingFastItem(WORKER_ID) ||
        await claimNextPendingMatrixItem(WORKER_ID) ||
        await claimNextPendingItem(WORKER_ID);
      if (!item) break;
      if (item.item_type === "matrix_engagement") {
        await processClaimedMatrixItem(item);
      } else {
        await processClaimedItem(item);
      }
    }

    const nextWakeDelay = await getNextQueueWakeDelayMs();
    if (nextWakeDelay !== null) scheduleQueueWake(nextWakeDelay);
  } catch (error) {
    console.error("[Pub Run] Queue processor cycle failed:", error.message);
    // A temporary database failure should not strand a durable task forever.
    scheduleQueueWake(30000);
  } finally {
    await closePublishedDateBrowserSession().catch(error => {
      console.warn("[Pub Run] Reusable browser session cleanup failed:", error.message);
    });
    await closePublishedDateFastBrowserSession().catch(error => {
      console.warn("[Pub Run Fast] Reusable browser session cleanup failed:", error.message);
    });
    draining = false;
    if (wakeRequested) {
      wakeRequested = false;
      wakePubRunTaskProcessor();
    }
  }
}

function wakePubRunTaskProcessor() {
  if (draining) {
    wakeRequested = true;
    return;
  }
  if (scheduledWakeTimer) {
    clearTimeout(scheduledWakeTimer);
    scheduledWakeTimer = null;
  }
  setImmediate(() => {
    drainPubRunQueue().catch(error => {
      console.error("[Pub Run] Queue wake failed:", error.message);
      scheduleQueueWake(30000);
    });
  });
}

function startPubRunTaskProcessor() {
  if (processorStarted) return;
  processorStarted = true;

  // This processor lives inside the existing Render web service; it does not
  // create a separate paid worker. Supabase is the durable source of task state.
  // It wakes on startup, task submission, and scheduled retry/lease recovery.
  wakePubRunTaskProcessor();
}

module.exports = {
  startPubRunTaskProcessor,
  wakePubRunTaskProcessor
};
