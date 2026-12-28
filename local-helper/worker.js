"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { chromium } = require("playwright");
const { extractExactReelTimestamp } = require("./fast-extractor");
const { unprotectToken } = require("./secure-store");

const API_BASE = (process.env.REELDATA_API_URL || "https://reeldata-api.onrender.com").replace(/\/+$/, "");
const FAST_EDGE_URL = (process.env.REELDATA_FAST_EDGE_URL || "https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/pub-run-fast").replace(/\/+$/, "");
const SUPABASE_PUBLISHABLE_KEY = (process.env.REELDATA_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || "").trim();
const DATA_DIR = path.join(os.homedir(), ".reeldata");
const CREDENTIALS_FILE = path.join(DATA_DIR, "fast-helper-worker.json");
const CHECKPOINT_FILE = path.join(DATA_DIR, "fast-results-pending.json");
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

function readCheckpoint() {
  const value = readJson(CHECKPOINT_FILE, []);
  return Array.isArray(value) ? value : [];
}

function saveCheckpoint(items) {
  atomicWrite(CHECKPOINT_FILE, items);
}

async function apiRequest(route, token, body, baseUrl = API_BASE) {
  if (baseUrl === FAST_EDGE_URL && !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Set REELDATA_SUPABASE_PUBLISHABLE_KEY before running the Fast worker.");
  }
  const response = await fetch(baseUrl + route, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      ...(baseUrl === FAST_EDGE_URL ? { apikey: SUPABASE_PUBLISHABLE_KEY } : {}),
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

async function uploadReadyBatch(credentials, checkpoint, activeItems) {
  if (!checkpoint.length) return true;
  const batch = checkpoint.slice(0, BATCH_SIZE);
  try {
    const response = await apiRequest(
      "/?action=results",
      credentials.token,
      { action: "results", workerId: credentials.workerId, results: batch },
      FAST_EDGE_URL
    );
    const accepted = new Set(
      (response.acknowledgements || [])
        .filter(item => item.accepted)
        .map(item => item.itemId)
    );
    if (!accepted.size) {
      console.warn("[Local Helper] No results were acknowledged; keeping the local checkpoint.");
      return false;
    }
    const remaining = checkpoint.filter(item => !accepted.has(item.itemId));
    saveCheckpoint(remaining);
    for (const itemId of accepted) activeItems.delete(itemId);
    console.log("[Local Helper] SaaS acknowledged " + accepted.size + " of " + batch.length + " result(s).");
    return remaining.length === 0;
  } catch (error) {
    if (error.status === 401) throw error;
    console.warn("[Local Helper] Batch upload will retry: " + error.message);
    return false;
  }
}

async function runLocalHelperWorker() {
  const credentials = readCredentials();
  const configuredProfile = (process.env.REELDATA_IG_PROFILE_DIR || "").trim();
  const existingConnectionProfile = path.join(os.homedir(), "Desktop", "instagram-reel-research", ".ig-fast-profile");
  // Match connect.js profile resolution so Fast uses the exact same local Instagram session.
  const profileDir = configuredProfile || (fs.existsSync(existingConnectionProfile)
    ? existingConnectionProfile
    : path.join(DATA_DIR, "instagram-chrome"));

  fs.mkdirSync(profileDir, { recursive: true });
  console.log("[Local Helper] Fast worker is running. Batch upload size: 5.");
  console.log("[Local Helper] Chrome profile: " + profileDir);

  const context = await chromium.launchPersistentContext(profileDir, {
    channel: "chrome",
    headless: false,
    viewport: null,
    args: ["--no-first-run"]
  });

  const activeItems = new Map();
  let stopped = false;
  const heartbeat = setInterval(async () => {
    if (stopped || activeItems.size === 0) return;
    try {
      await apiRequest(
        "/?action=heartbeat",
        credentials.token,
        { action: "heartbeat", workerId: credentials.workerId, itemIds: Array.from(activeItems.keys()).slice(0, 5) },
        FAST_EDGE_URL
      );
    } catch (error) {
      console.warn("[Local Helper] Lease heartbeat will retry: " + error.message);
    }
  }, LEASE_HEARTBEAT_MS);

  try {
    while (true) {
      let checkpoint = readCheckpoint();
      for (const saved of checkpoint) activeItems.set(saved.itemId, true);

      if (checkpoint.length >= BATCH_SIZE) {
        const uploaded = await uploadReadyBatch(credentials, checkpoint, activeItems);
        if (!uploaded) {
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        checkpoint = readCheckpoint();
      }

      const requestedLimit = Math.max(1, BATCH_SIZE - checkpoint.length);
      let claim;
      try {
        claim = await apiRequest(
          "/?action=claim",
          credentials.token,
          {
            action: "claim", workerId: credentials.workerId,
            limit: requestedLimit,
            resumeItemIds: checkpoint.map(item => item.itemId)
          },
          FAST_EDGE_URL
        );
      } catch (error) {
        if (error.status === 401) throw error;
        console.warn("[Local Helper] Cannot reach ReelData; local checkpoints are safe. " + error.message);
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      const items = Array.isArray(claim.items) ? claim.items : [];
      if (!items.length) {
        if (checkpoint.length) {
          const uploaded = await uploadReadyBatch(credentials, checkpoint, activeItems);
          if (!uploaded) await sleep(POLL_INTERVAL_MS);
        } else {
          await sleep(POLL_INTERVAL_MS);
        }
        continue;
      }

      for (const item of items) {
        activeItems.set(item.itemId, true);
        console.log("[Local Helper] Extracting " + item.shortcode + " (" + item.username + ")");
        const extracted = await extractExactReelTimestamp(context, item.reelUrl);
        const outcome = {
          itemId: item.itemId,
          shortcode: item.shortcode,
          status: extracted.status,
          ...(extracted.publishedAt ? { publishedAt: extracted.publishedAt } : {}),
          ...(extracted.reason ? { reason: extracted.reason } : {})
        };
        checkpoint = readCheckpoint();
        checkpoint.push(outcome);
        saveCheckpoint(checkpoint);

        if (outcome.status === "FOUND") {
          console.log("[Local Helper] FOUND " + outcome.publishedAt);
        } else {
          console.log("[Local Helper] FAILED " + (outcome.reason || "No verified timestamp."));
        }

        if (checkpoint.length >= BATCH_SIZE) {
          const uploaded = await uploadReadyBatch(credentials, checkpoint, activeItems);
          if (!uploaded) break;
          checkpoint = readCheckpoint();
        }
      }

      // If the queue returned fewer than five items, send the final partial batch.
      if (items.length < requestedLimit && checkpoint.length) {
        await uploadReadyBatch(credentials, checkpoint, activeItems);
      }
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

module.exports = { runLocalHelperWorker };
