"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require("playwright");
const { extractExactReelTimestamp } = require("./fast-extractor");
const { extractExactReelEngagement } = require("./matrix-extractor");
const { unprotectToken } = require("./secure-store");

const FAST_EDGE_URL = (process.env.REELDATA_FAST_EDGE_URL || "https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/pub-run-fast").replace(/\/+$/, "");
const MATRIX_EDGE_URL = (process.env.REELDATA_MATRIX_EDGE_URL || "https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/matrix-run").replace(/\/+$/, "");
const SUPABASE_PUBLISHABLE_KEY = (process.env.REELDATA_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || "").trim();
const DATA_DIR = path.join(os.homedir(), ".reeldata");
const CREDENTIALS_FILE = path.join(DATA_DIR, "fast-helper-worker.json");
const FAST_CHECKPOINT_FILE = path.join(DATA_DIR, "fast-results-pending.json");
const MATRIX_CHECKPOINT_FILE = path.join(DATA_DIR, "matrix-results-pending.json");
const LEASE_HEARTBEAT_MS = 30000;
const POLL_INTERVAL_MS = 5000;
const BATCH_SIZE = 5;

function atomicWrite(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = filePath + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); }
  catch { return fallback; }
}

function readCredentials() {
  const value = readJson(CREDENTIALS_FILE, null);
  if (!value || typeof value.encryptedToken !== "string" || typeof value.workerId !== "string") {
    throw new Error("Local Helper credential is missing or not protected. Pair Local Helper again from ReelData.");
  }
  return { token: unprotectToken(value.encryptedToken), workerId: value.workerId };
}

async function apiRequest(route, token, body, baseUrl) {
  if ((baseUrl === FAST_EDGE_URL || baseUrl === MATRIX_EDGE_URL) && !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Set REELDATA_SUPABASE_PUBLISHABLE_KEY before running the Local Helper.");
  }
  const response = await fetch(baseUrl + route, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      ...(baseUrl === FAST_EDGE_URL || baseUrl === MATRIX_EDGE_URL ? { apikey: SUPABASE_PUBLISHABLE_KEY } : {}),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || "ReelData API request failed (HTTP " + response.status + ").");
    error.status = response.status;
    throw error;
  }
  return payload;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function uploadReadyBatch(queue, credentials, checkpoint, activeItems) {
  if (!checkpoint.length) return true;
  const batch = checkpoint.slice(0, BATCH_SIZE);
  try {
    const response = await apiRequest(
      "/?action=results",
      credentials.token,
      { action: "results", workerId: credentials.workerId, results: batch },
      queue.url
    );
    const accepted = new Set(
      (response.acknowledgements || [])
        .filter(item => item.accepted)
        .map(item => item.itemId)
    );
    if (!accepted.size) {
      console.warn("[Local Helper] " + queue.label + ": no results were acknowledged; keeping the local checkpoint.");
      return false;
    }
    const remaining = checkpoint.filter(item => !accepted.has(item.itemId));
    atomicWrite(queue.checkpointFile, remaining);
    for (const itemId of accepted) activeItems.delete(itemId);
    console.log("[Local Helper] " + queue.label + ": SaaS acknowledged " + accepted.size + " of " + batch.length + " result(s).");
    return remaining.length === 0;
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
    console.warn("[Local Helper] " + queue.label + " batch upload will retry: " + error.message);
    return false;
  }
}

async function processQueueOnce(queue, credentials, context, activeItems) {
  let checkpoint = readJson(queue.checkpointFile, []);
  if (!Array.isArray(checkpoint)) checkpoint = [];
  for (const saved of checkpoint) activeItems.set(saved.itemId, true);

  if (checkpoint.length >= BATCH_SIZE) {
    const uploaded = await uploadReadyBatch(queue, credentials, checkpoint, activeItems);
    if (!uploaded) return false;
    checkpoint = readJson(queue.checkpointFile, []);
  }

  const requestedLimit = Math.max(1, BATCH_SIZE - checkpoint.length);
  let claim;
  try {
    claim = await apiRequest(
      "/?action=claim",
      credentials.token,
      {
        action: "claim",
        workerId: credentials.workerId,
        limit: requestedLimit,
        resumeItemIds: checkpoint.map(item => item.itemId)
      },
      queue.url
    );
    queue.unavailableLogged = false;
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
    if (queue === matrixQueue && error.status === 404) {
      if (!queue.unavailableLogged) {
        console.warn("[Local Helper] Matrix Run endpoint is not deployed yet; Fast Pub Run remains available.");
        queue.unavailableLogged = true;
      }
      return false;
    }
    console.warn("[Local Helper] " + queue.label + " queue request will retry: " + error.message);
    return false;
  }

  const items = Array.isArray(claim.items) ? claim.items : [];
  if (!items.length) {
    if (checkpoint.length) {
      const uploaded = await uploadReadyBatch(queue, credentials, checkpoint, activeItems);
      return uploaded && false;
    }
    return false;
  }

  for (const item of items) {
    activeItems.set(item.itemId, true);
    console.log("[Local Helper] " + queue.label + ": extracting " + item.shortcode + " (@" + item.username + ")");
    const extracted = await queue.extractor(context, item.reelUrl);
    const outcome = {
      itemId: item.itemId,
      shortcode: item.shortcode,
      status: extracted.status,
      ...(queue.name === "fast" && extracted.publishedAt ? { publishedAt: extracted.publishedAt } : {}),
      ...(queue.name === "matrix" ? {
        likes: extracted.likes ?? null,
        comments: extracted.comments ?? null,
        shares: extracted.shares ?? null
      } : {}),
      ...(extracted.reason ? { reason: extracted.reason } : {})
    };

    checkpoint = readJson(queue.checkpointFile, []);
    if (!Array.isArray(checkpoint)) checkpoint = [];
    checkpoint.push(outcome);
    atomicWrite(queue.checkpointFile, checkpoint);

    if (outcome.status === "FOUND") {
      if (queue.name === "fast") {
        console.log("[Local Helper] Fast Pub Run FOUND " + outcome.publishedAt);
      } else {
        console.log("[Local Helper] Matrix Run FOUND likes=" + outcome.likes + " comments=" + outcome.comments + " shares=" + outcome.shares);
      }
    } else {
      console.log("[Local Helper] " + queue.label + " FAILED " + (outcome.reason || "No verified data."));
    }

    if (checkpoint.length >= BATCH_SIZE) {
      const uploaded = await uploadReadyBatch(queue, credentials, checkpoint, activeItems);
      if (!uploaded) break;
      checkpoint = readJson(queue.checkpointFile, []);
    }
  }

  if (items.length < requestedLimit) {
    checkpoint = readJson(queue.checkpointFile, []);
    if (Array.isArray(checkpoint) && checkpoint.length) {
      await uploadReadyBatch(queue, credentials, checkpoint, activeItems);
    }
  }
  return true;
}

const fastQueue = {
  name: "fast",
  label: "Fast Pub Run",
  url: FAST_EDGE_URL,
  checkpointFile: FAST_CHECKPOINT_FILE,
  extractor: extractExactReelTimestamp,
  unavailableLogged: false
};
const matrixQueue = {
  name: "matrix",
  label: "Matrix Run",
  url: MATRIX_EDGE_URL,
  checkpointFile: MATRIX_CHECKPOINT_FILE,
  extractor: extractExactReelEngagement,
  unavailableLogged: false
};

async function runLocalHelperWorker() {
  const credentials = readCredentials();
  const configuredProfile = (process.env.REELDATA_IG_PROFILE_DIR || "").trim();
  const existingConnectionProfile = path.join(os.homedir(), "Desktop", "instagram-reel-research", ".ig-fast-profile");
  const profileDir = configuredProfile || (fs.existsSync(existingConnectionProfile)
    ? existingConnectionProfile
    : path.join(DATA_DIR, "instagram-chrome"));

  fs.mkdirSync(profileDir, { recursive: true });
  console.log("[Local Helper] Fast Pub Run and Matrix Run worker is running. Batch upload size: 5.");
  console.log("[Local Helper] Chrome profile: " + profileDir);

  const context = await chromium.launchPersistentContext(profileDir, {
    channel: "chrome",
    headless: false,
    viewport: null,
    args: ["--no-first-run"]
  });

  const activeFastItems = new Map();
  const activeMatrixItems = new Map();
  let stopped = false;
  const heartbeat = setInterval(async () => {
    if (stopped) return;
    for (const [queue, activeItems] of [
      [fastQueue, activeFastItems],
      [matrixQueue, activeMatrixItems]
    ]) {
      if (!activeItems.size) continue;
      try {
        await apiRequest(
          "/?action=heartbeat",
          credentials.token,
          {
            action: "heartbeat",
            workerId: credentials.workerId,
            itemIds: Array.from(activeItems.keys()).slice(0, BATCH_SIZE)
          },
          queue.url
        );
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          console.error("[Local Helper] " + queue.label + " heartbeat rejected: " + error.message);
        } else {
          console.warn("[Local Helper] " + queue.label + " heartbeat will retry: " + error.message);
        }
      }
    }
  }, LEASE_HEARTBEAT_MS);

  try {
    let matrixFirst = false;
    while (true) {
      const queues = matrixFirst ? [
        [matrixQueue, activeMatrixItems],
        [fastQueue, activeFastItems]
      ] : [
        [fastQueue, activeFastItems],
        [matrixQueue, activeMatrixItems]
      ];
      matrixFirst = !matrixFirst;
      let didWork = false;
      for (const [queue, activeItems] of queues) {
        const worked = await processQueueOnce(queue, credentials, context, activeItems);
        didWork = worked || didWork;
      }
      if (!didWork) await sleep(POLL_INTERVAL_MS);
    }
  } finally {
    stopped = true;
    clearInterval(heartbeat);
    await context.close().catch(() => {});
  }
}

if (require.main === module) {
  runLocalHelperWorker().catch(error => {
    console.error("[Local Helper] Worker stopped:", error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { runLocalHelperWorker, processQueueOnce };
