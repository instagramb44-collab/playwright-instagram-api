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
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("[Scraper Tasks] Platform database request failed", {
      status: response.status,
      detail: detail.slice(0, 300)
    });
    const error = new Error("Unable to access the ReelData task queue.");
    error.status = 502;
    throw error;
  }

  const body = await response.text();
  return body.trim() ? JSON.parse(body) : [];
}

function queryString(values) {
  return new URLSearchParams(values).toString();
}

async function syncQueuedPubRunSharedState(userId, itemMetadataMap, method) {
  const { updateCompetitorReelPubRunState } = require("./competitorAnalysisHistoryStore");
  for (const metadata of Object.values(itemMetadataMap || {})) {
    if (!metadata?.analysisId || !metadata?.shortcode) continue;
    const targets = metadata.analysisTargets?.length
      ? metadata.analysisTargets
      : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
    for (const target of targets) {
      await updateCompetitorReelPubRunState(userId, target.analysisId, target.shortcode, {
        status: "waiting",
        method
      }).catch(error => {
        console.warn("[Pub Run] Unable to synchronize queued Reel status:", error.message);
      });
    }
  }
}

async function createPubRunTask(userId, items) {
  if (!userId || !Array.isArray(items) || items.length === 0) {
    throw new Error("A verified user and at least one Pub Run item are required.");
  }

  const platforms = await platformRequest(
    "scraper_platforms?" + queryString({
      select: "id",
      platform_key: "eq.instagram",
      enabled: "eq.true",
      limit: "1"
    })
  );
  const platformId = platforms[0]?.id;
  if (!platformId) {
    const error = new Error("Instagram scraping is currently disabled.");
    error.status = 503;
    throw error;
  }

  const itemMetadata = {};
  const uniqueItems = [];
  const seenUrls = new Set();
  for (const item of items) {
    if (!itemMetadata[item.normalizedUrl]) {
      itemMetadata[item.normalizedUrl] = {
        username: item.username,
        shortcode: item.shortcode,
        analysisId: item.analysisId,
        analysisTargets: []
      };
    }
    const targets = itemMetadata[item.normalizedUrl].analysisTargets;
    if (!targets.some(target => target.analysisId === item.analysisId && target.shortcode === item.shortcode)) {
      targets.push({ analysisId: item.analysisId, shortcode: item.shortcode });
    }
    if (seenUrls.has(item.normalizedUrl)) continue;
    seenUrls.add(item.normalizedUrl);
    uniqueItems.push(item);
  }

  const createdJobs = await platformRequest("scraper_jobs?select=id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,created_at,started_at,completed_at", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      user_id: userId,
      platform_id: platformId,
      job_type: "pub_run",
      status: "queued",
      total_items: uniqueItems.length,
      request_metadata: {
        task_type: "pub_run",
        source: "reels_research",
        item_metadata: itemMetadata
      }
    }])
  });
  const job = createdJobs[0];
  if (!job?.id) {
    const error = new Error("Unable to create the Pub Run task.");
    error.status = 502;
    throw error;
  }

  try {
    await platformRequest("scraper_job_items", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(uniqueItems.map(item => ({
        job_id: job.id,
        user_id: userId,
        input_url: item.inputUrl,
        normalized_url: item.normalizedUrl,
        item_type: "published_date",
        status: "pending",
        max_attempts: 2
      })))
    });
  } catch (error) {
    await platformRequest("scraper_jobs?id=eq." + encodeURIComponent(job.id) + "&user_id=eq." + encodeURIComponent(userId), {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "failed",
        error_message: "Unable to create Pub Run task items.",
        completed_at: new Date().toISOString()
      })
    }).catch(() => {});
    throw error;
  }

  await syncQueuedPubRunSharedState(userId, itemMetadata, "slow");
  return job;
}

async function createPubRunFastTask(userId, items) {
  if (!userId || !Array.isArray(items) || items.length === 0) {
    throw new Error("A verified user and at least one Fast Pub Run item are required.");
  }

  const platforms = await platformRequest(
    "scraper_platforms?" + queryString({
      select: "id",
      platform_key: "eq.instagram",
      enabled: "eq.true",
      limit: "1"
    })
  );
  const platformId = platforms[0]?.id;
  if (!platformId) {
    const error = new Error("Instagram scraping is currently disabled.");
    error.status = 503;
    throw error;
  }

  const itemMetadata = {};
  const uniqueItems = [];
  const seenUrls = new Set();

  for (const item of items) {
    if (!itemMetadata[item.normalizedUrl]) {
      itemMetadata[item.normalizedUrl] = {
        username: item.username || null,
        shortcode: item.shortcode,
        analysisId: item.analysisId,
        analysisTargets: [],
        taskType: "pub_run_fast",
        extractionSource: "FAST"
      };
    }
    const targets = itemMetadata[item.normalizedUrl].analysisTargets;
    if (!targets.some(target => target.analysisId === item.analysisId && target.shortcode === item.shortcode)) {
      targets.push({ analysisId: item.analysisId, shortcode: item.shortcode });
    }
    if (seenUrls.has(item.normalizedUrl)) continue;
    seenUrls.add(item.normalizedUrl);
    uniqueItems.push(item);
  }

  const createdJobs = await platformRequest("scraper_jobs?select=id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,created_at,started_at,completed_at", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      user_id: userId,
      platform_id: platformId,
      job_type: "pub_run_fast",
      status: "queued",
      total_items: uniqueItems.length,
      request_metadata: {
        task_type: "pub_run_fast",
        source: "reels_research_fast",
        item_metadata: itemMetadata
      }
    }])
  });

  const job = createdJobs[0];
  if (!job?.id) {
    const error = new Error("Unable to create the Fast Pub Run task.");
    error.status = 502;
    throw error;
  }

  try {
    await platformRequest("scraper_job_items", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(uniqueItems.map(item => ({
        job_id: job.id,
        user_id: userId,
        input_url: item.inputUrl,
        normalized_url: item.normalizedUrl,
        item_type: "published_date_fast",
        status: "pending",
        max_attempts: 1
      })))
    });
  } catch (error) {
    await platformRequest("scraper_jobs?id=eq." + encodeURIComponent(job.id) + "&user_id=eq." + encodeURIComponent(userId), {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "failed",
        error_message: "Unable to create Fast Pub Run task items.",
        completed_at: new Date().toISOString()
      })
    }).catch(() => {});
    throw error;
  }

  await syncQueuedPubRunSharedState(userId, itemMetadata, "fast");
  return job;
}

async function createMatrixRunTask(userId, items) {
  if (!userId || !Array.isArray(items) || items.length === 0) {
    throw new Error("A verified user and at least one Matrix Run item are required.");
  }
  const platforms = await platformRequest("scraper_platforms?" + queryString({
    select: "id", platform_key: "eq.instagram", enabled: "eq.true", limit: "1"
  }));
  const platformId = platforms[0]?.id;
  if (!platformId) {
    const error = new Error("Instagram scraping is currently disabled.");
    error.status = 503;
    throw error;
  }

  const itemMetadata = {};
  const uniqueItems = [];
  const seenUrls = new Set();
  for (const item of items) {
    if (!itemMetadata[item.normalizedUrl]) {
      itemMetadata[item.normalizedUrl] = {
        username: item.username,
        shortcode: item.shortcode,
        analysisId: item.analysisId,
        analysisTargets: [],
        taskType: "matrix_run",
        extractionSource: "RENDER"
      };
    }
    const targets = itemMetadata[item.normalizedUrl].analysisTargets;
    if (!targets.some(target => target.analysisId === item.analysisId && target.shortcode === item.shortcode)) {
      targets.push({ analysisId: item.analysisId, shortcode: item.shortcode });
    }
    if (!seenUrls.has(item.normalizedUrl)) {
      seenUrls.add(item.normalizedUrl);
      uniqueItems.push(item);
    }
  }

  const createdJobs = await platformRequest("scraper_jobs?select=id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,created_at,started_at,completed_at", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      user_id: userId,
      platform_id: platformId,
      job_type: "matrix_run",
      status: "queued",
      total_items: uniqueItems.length,
      request_metadata: {
        task_type: "matrix_run",
        source: "reels_research",
        item_metadata: itemMetadata
      }
    }])
  });
  const job = createdJobs[0];
  if (!job?.id) {
    const error = new Error("Unable to create the Matrix Run task.");
    error.status = 502;
    throw error;
  }
  try {
    await platformRequest("scraper_job_items", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(uniqueItems.map(item => ({
        job_id: job.id,
        user_id: userId,
        input_url: item.inputUrl,
        normalized_url: item.normalizedUrl,
        item_type: "matrix_engagement",
        status: "pending",
        max_attempts: 2
      })))
    });
  } catch (error) {
    await platformRequest("scraper_jobs?id=eq." + encodeURIComponent(job.id) + "&user_id=eq." + encodeURIComponent(userId), {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "failed",
        error_message: "Unable to create Matrix Run task items.",
        completed_at: new Date().toISOString()
      })
    }).catch(() => {});
    throw error;
  }
  return job;
}

async function fetchJob(jobId, userId) {
  const rows = await platformRequest("scraper_jobs?" + queryString({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    id: "eq." + jobId,
    user_id: "eq." + userId,
    limit: "1"
  }));
  return rows[0] || null;
}

async function fetchJobItems(jobId, userId) {
  return platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,status,attempt_count,max_attempts,available_at,locked_at,locked_by,error_message,created_at,processed_at",
    job_id: "eq." + jobId,
    user_id: "eq." + userId,
    order: "created_at.asc"
  }));
}

async function fetchJobResults(jobId, userId) {
  const items = await fetchJobItems(jobId, userId);
  if (!items.length) return [];
  const ids = items.map(item => item.id);
  return platformRequest("scraper_results?" + queryString({
    select: "id,job_item_id,user_id,content_type,source_url,canonical_url,platform_content_id,username,published_at,metrics,extracted_data,scraped_at",
    job_item_id: "in.(" + ids.join(",") + ")",
    user_id: "eq." + userId
  }));
}

async function fetchTaskForUser(jobId, userId) {
  const job = await fetchJob(jobId, userId);
  if (!job || !["pub_run", "pub_run_fast", "matrix_run"].includes(job.job_type)) return null;
  const [items, results] = await Promise.all([
    fetchJobItems(jobId, userId),
    fetchJobResults(jobId, userId)
  ]);
  const resultByItemId = new Map(results.map(result => [result.job_item_id, result]));
  return {
    ...job,
    items: items.map(item => ({ ...item, result: resultByItemId.get(item.id) || null }))
  };
}

async function fetchRecentTasksForUser(userId, limit = 20) {
  const jobs = await platformRequest("scraper_jobs?" + queryString({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    user_id: "eq." + userId,
    job_type: "eq.pub_run",
    order: "created_at.desc",
    limit: String(Math.min(50, Math.max(1, limit)))
  }));
  return Promise.all(jobs.map(job => fetchTaskForUser(job.id, userId)));
}

async function fetchRecentFastTasksForUser(userId, limit = 20) {
  const jobs = await platformRequest("scraper_jobs?" + queryString({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    user_id: "eq." + userId,
    job_type: "eq.pub_run_fast",
    order: "created_at.desc",
    limit: String(Math.min(50, Math.max(1, limit)))
  }));
  return Promise.all(jobs.map(job => fetchTaskForUser(job.id, userId)));
}

// Combined history for the shared Reels Research dataset. This exposes both
// execution methods without merging or mutating their individual task records.
async function fetchRecentResearchTasksForUser(userId, limit = 20) {
  const jobs = await platformRequest("scraper_jobs?" + queryString({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    user_id: "eq." + userId,
    job_type: "in.(pub_run,pub_run_fast)",
    order: "created_at.desc",
    limit: String(Math.min(50, Math.max(1, limit)))
  }));
  return Promise.all(jobs.map(job => fetchTaskForUser(job.id, userId)));
}

async function fetchRecentMatrixTasksForUser(userId, limit = 20) {
  const jobs = await platformRequest("scraper_jobs?" + queryString({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    user_id: "eq." + userId,
    job_type: "eq.matrix_run",
    order: "created_at.desc",
    limit: String(Math.min(50, Math.max(1, limit)))
  }));
  return Promise.all(jobs.map(job => fetchTaskForUser(job.id, userId)));
}

async function claimNextPendingMatrixItem(workerId) {
  const candidates = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,attempt_count,max_attempts",
    status: "eq.pending",
    item_type: "eq.matrix_engagement",
    available_at: "lte." + new Date().toISOString(),
    order: "created_at.asc",
    limit: "1"
  }));
  const candidate = candidates[0];
  if (!candidate) return null;
  const claimed = await platformRequest("scraper_job_items?" + queryString({
    id: "eq." + candidate.id,
    status: "eq.pending",
    item_type: "eq.matrix_engagement"
  }), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "processing",
      attempt_count: candidate.attempt_count + 1,
      locked_at: new Date().toISOString(),
      locked_by: workerId,
      error_message: null
    })
  });
  return claimed[0] || null;
}

async function claimNextPendingFastItem(workerId) {
  const candidates = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,attempt_count,max_attempts",
    status: "eq.pending",
    item_type: "eq.published_date_fast",
    available_at: "lte." + new Date().toISOString(),
    order: "created_at.asc",
    limit: "1"
  }));
  const candidate = candidates[0];
  if (!candidate) return null;

  const claimed = await platformRequest("scraper_job_items?" + queryString({
    id: "eq." + candidate.id,
    status: "eq.pending",
    item_type: "eq.published_date_fast"
  }), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "processing",
      attempt_count: candidate.attempt_count + 1,
      locked_at: new Date().toISOString(),
      locked_by: workerId,
      error_message: null
    })
  });
  return claimed[0] || null;
}

async function claimNextPendingItem(workerId) {
  const candidates = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,attempt_count,max_attempts",
    status: "eq.pending",
    item_type: "eq.published_date",
    available_at: "lte." + new Date().toISOString(),
    order: "created_at.asc",
    limit: "1"
  }));
  const candidate = candidates[0];
  if (!candidate) return null;

  // Compare-and-set: only one API process can move this item from pending to processing.
  const claimed = await platformRequest("scraper_job_items?" + queryString({
    id: "eq." + candidate.id,
    status: "eq.pending"
  }), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      status: "processing",
      attempt_count: candidate.attempt_count + 1,
      locked_at: new Date().toISOString(),
      locked_by: workerId,
      error_message: null
    })
  });
  return claimed[0] || null;
}

async function markItem(itemId, patch) {
  await platformRequest("scraper_job_items?id=eq." + encodeURIComponent(itemId), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(patch)
  });
}

async function saveScraperResult(item, metadata, result) {
  const extractedData = {
    taskType: metadata.taskType || "pub_run",
    status: result.status,
    publishedDate: result.publishedDate || null,
    ageHours: Number.isFinite(result.ageHours) ? result.ageHours : null,
    shortcode: metadata.shortcode,
    ...(metadata.extractionSource ? { extractionSource: metadata.extractionSource } : {})
  };
  await platformRequest("scraper_results?on_conflict=job_item_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{
      job_item_id: item.id,
      user_id: item.user_id,
      content_type: "instagram_reel",
      source_url: item.input_url,
      canonical_url: item.normalized_url,
      platform_content_id: metadata.shortcode,
      username: metadata.username,
      published_at: result.publishedDate || null,
      metrics: {},
      extracted_data: extractedData,
      raw_data: {}
    }])
  });
}

async function updateJob(jobId, userId, patch) {
  await platformRequest("scraper_jobs?" + queryString({
    id: "eq." + jobId,
    user_id: "eq." + userId
  }), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(patch)
  });
}

async function refreshJobProgress(jobId, userId) {
  const [job, items] = await Promise.all([
    fetchJob(jobId, userId),
    fetchJobItems(jobId, userId)
  ]);
  if (!job || job.status === "cancelled") return job;

  const completed = items.filter(item => item.status === "completed").length;
  const failed = items.filter(item => item.status === "failed").length;
  const unfinished = items.some(item => ["pending", "processing"].includes(item.status));
  const skipped = items.filter(item => item.status === "skipped").length;
  const now = new Date().toISOString();

  let status = "processing";
  let completedAt = null;
  if (!unfinished) {
    completedAt = now;
    if (failed === 0 && skipped === 0) status = "completed";
    else if (completed === 0 && failed > 0) status = "failed";
    else status = "partially_completed";
  }

  await updateJob(jobId, userId, {
    status,
    completed_items: completed,
    failed_items: failed,
    ...(status === "processing" && !job.started_at ? { started_at: now } : {}),
    ...(completedAt ? { completed_at: completedAt } : {})
  });
  return { ...job, status, completed_items: completed, failed_items: failed };
}

async function syncRecoveredPubRunSharedState(item, status, errorMessage) {
  const job = await fetchJob(item.job_id, item.user_id);
  const metadata = job?.request_metadata?.item_metadata?.[item.normalized_url];
  if (!metadata?.analysisId || !metadata?.shortcode) return;

  const { updateCompetitorReelPubRunState } = require("./competitorAnalysisHistoryStore");
  const targets = metadata.analysisTargets?.length
    ? metadata.analysisTargets
    : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
  const method = item.item_type === "published_date_fast" ? "fast" : "slow";

  for (const target of targets) {
    await updateCompetitorReelPubRunState(item.user_id, target.analysisId, target.shortcode, {
      status,
      method,
      ...(errorMessage ? { error: errorMessage } : {})
    });
  }
}

async function recoverExpiredItemLocks(olderThanMinutes = 5) {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000).toISOString();
  const expired = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,normalized_url,item_type,attempt_count,max_attempts",
    status: "eq.processing",
    item_type: "eq.published_date",
    locked_at: "lt." + cutoff
  }));
  for (const item of expired) {
    const retry = item.attempt_count < item.max_attempts;
    await markItem(item.id, {
      status: retry ? "pending" : "failed",
      available_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: "The previous API process stopped before this Reel finished."
    });
    await syncRecoveredPubRunSharedState(
      { ...item, item_type: "published_date" },
      retry ? "waiting" : "failed",
      retry ? null : "The previous API process stopped before this Reel finished."
    ).catch(error => console.warn("[Pub Run] Unable to synchronize recovered Reel status:", error.message));
    await refreshJobProgress(item.job_id, item.user_id);
  }
  return expired.length;
}

async function recoverExpiredFastItemLocks(olderThanMinutes = 5) {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000).toISOString();
  const expired = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,normalized_url,item_type",
    status: "eq.processing",
    item_type: "eq.published_date_fast",
    locked_at: "lt." + cutoff
  }));
  for (const item of expired) {
    await markItem(item.id, {
      status: "failed",
      processed_at: new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: "The Fast extraction stopped before this Reel finished. Run failed Reels using Slow when ready."
    });
    await syncRecoveredPubRunSharedState(
      { ...item, item_type: "published_date_fast" },
      "failed",
      "The Fast extraction stopped before this Reel finished. Run failed Reels using Slow when ready."
    ).catch(error => console.warn("[Pub Run Fast] Unable to synchronize recovered Reel status:", error.message));
    await refreshJobProgress(item.job_id, item.user_id);
  }
  return expired.length;
}

async function recoverExpiredMatrixItemLocks(olderThanMinutes = 5) {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000).toISOString();
  const expired = await platformRequest("scraper_job_items?" + queryString({
    select: "id,job_id,user_id,attempt_count,max_attempts",
    status: "eq.processing",
    item_type: "eq.matrix_engagement",
    locked_at: "lt." + cutoff
  }));
  for (const item of expired) {
    const canRetry = Number(item.attempt_count || 0) < Number(item.max_attempts || 1);
    await markItem(item.id, {
      status: canRetry ? "pending" : "failed",
      available_at: new Date().toISOString(),
      processed_at: canRetry ? null : new Date().toISOString(),
      locked_at: null,
      locked_by: null,
      error_message: canRetry
        ? "The Render Matrix worker restarted before this Reel finished. The Reel has been returned to the queue."
        : "The Render Matrix worker stopped before this Reel finished and the retry limit was reached."
    });
    await refreshJobProgress(item.job_id, item.user_id);
  }
  return expired.length;
}

async function prepareFastTaskSlowFallback(jobId, userId) {
  const job = await fetchJob(jobId, userId);
  if (!job || job.job_type !== "pub_run_fast") return null;
  if (["queued", "processing"].includes(job.status)) {
    return { notReady: true, converted: 0, task: await fetchTaskForUser(jobId, userId) };
  }

  const items = await fetchJobItems(jobId, userId);
  const failedFastItems = items.filter(item =>
    item.item_type === "published_date_fast" && item.status === "failed"
  );
  if (!failedFastItems.length) {
    return { converted: 0, task: await fetchTaskForUser(jobId, userId) };
  }

  const requestMetadata = job.request_metadata && typeof job.request_metadata === "object"
    ? { ...job.request_metadata }
    : {};
  const itemMetadata = requestMetadata.item_metadata && typeof requestMetadata.item_metadata === "object"
    ? { ...requestMetadata.item_metadata }
    : {};

  for (const item of failedFastItems) {
    const metadata = itemMetadata[item.normalized_url];
    if (metadata) itemMetadata[item.normalized_url] = {
      ...metadata,
      extractionSource: "SLOW_FALLBACK"
    };
  }

  await updateJob(jobId, userId, {
    request_metadata: { ...requestMetadata, item_metadata: itemMetadata }
  });

  let converted = 0;
  for (const item of failedFastItems) {
    const updated = await platformRequest("scraper_job_items?" + queryString({
      id: "eq." + item.id,
      job_id: "eq." + jobId,
      user_id: "eq." + userId,
      status: "eq.failed",
      item_type: "eq.published_date_fast"
    }), {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        item_type: "published_date",
        status: "pending",
        attempt_count: 0,
        max_attempts: 2,
        available_at: new Date().toISOString(),
        locked_at: null,
        locked_by: null,
        processed_at: null,
        error_message: null
      })
    });
    if (updated.length) converted += 1;
  }

  if (converted) await refreshJobProgress(jobId, userId);
  return { converted, task: await fetchTaskForUser(jobId, userId) };
}

async function getNextQueueWakeDelayMs() {
  const [pending, processing] = await Promise.all([
    platformRequest("scraper_job_items?" + queryString({
      select: "available_at",
      status: "eq.pending",
      item_type: "in.(published_date,published_date_fast,matrix_engagement)",
      order: "available_at.asc",
      limit: "1"
    })),
    platformRequest("scraper_job_items?" + queryString({
      select: "locked_at",
      status: "eq.processing",
      item_type: "in.(published_date,published_date_fast,matrix_engagement)",
      order: "locked_at.asc",
      limit: "1"
    }))
  ]);

  const now = Date.now();
  const delays = [];
  if (pending[0]?.available_at) {
    delays.push(Math.max(1000, Date.parse(pending[0].available_at) - now));
  }
  if (processing[0]?.locked_at) {
    delays.push(Math.max(1000, Date.parse(processing[0].locked_at) + 5 * 60 * 1000 - now));
  }
  return delays.length ? Math.min(...delays) : null;
}

async function cancelTask(jobId, userId) {
  const job = await fetchJob(jobId, userId);
  if (!job || !["pub_run", "pub_run_fast", "matrix_run"].includes(job.job_type)) return null;
  if (["completed", "partially_completed", "failed", "cancelled"].includes(job.status)) {
    return fetchTaskForUser(jobId, userId);
  }
  await updateJob(jobId, userId, {
    status: "cancelled",
    completed_at: new Date().toISOString()
  });
  await platformRequest("scraper_job_items?" + queryString({
    job_id: "eq." + jobId,
    user_id: "eq." + userId,
    status: "eq.pending"
  }), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      status: "skipped",
      processed_at: new Date().toISOString(),
      error_message: "Cancelled by the user."
    })
  });
  return fetchTaskForUser(jobId, userId);
}

module.exports = {
  createPubRunTask,
  createPubRunFastTask,
  createMatrixRunTask,
  fetchTaskForUser,
  fetchRecentTasksForUser,
  fetchRecentFastTasksForUser,
  fetchRecentMatrixTasksForUser,
  fetchRecentResearchTasksForUser,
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
  prepareFastTaskSlowFallback,
  getNextQueueWakeDelayMs,
  cancelTask
};
