#!/usr/bin/env node
"use strict";

// ReelData Local Helper (Windows): opens real Instagram in a local Chrome profile,
// then transfers Playwright storage state once using a short-lived pairing code.
const readline = require("node:readline");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { chromium } = require("playwright");
const { runLocalHelperWorker } = require("./worker");
const { protectToken } = require("./secure-store");

const API_BASE = (process.env.REELDATA_API_URL || "https://reeldata-api.onrender.com").replace(/\/+$/, "");
const DATA_DIR = path.join(os.homedir(), ".reeldata");
const TOKEN_FILE = path.join(DATA_DIR, "local-helper-worker.json");
const TEST_PROFILE_DIR = path.join(os.homedir(), "Desktop", "instagram-reel-research", ".ig-fast-profile");
const PROFILE_DIR = process.env.REELDATA_IG_PROFILE_DIR ||
  (fs.existsSync(TEST_PROFILE_DIR) ? TEST_PROFILE_DIR : path.join(DATA_DIR, "instagram-chrome"));

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer); }));
}

async function main() {
  const suppliedPairingCode = (process.env.REELDATA_PAIRING_CODE || process.argv[2] || "").trim();
  if (!suppliedPairingCode && fs.existsSync(TOKEN_FILE)) {
    console.log("Existing Local Helper pairing found. Resuming pending Fast work.");
    await runLocalHelperWorker();
    return;
  }
  const pairingCode = (suppliedPairingCode || await ask("Paste the one-time pairing code shown in ReelData: ")).trim();
  if (!pairingCode) throw new Error("A one-time ReelData pairing code is required.");

  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  console.log("Opening the official Instagram website in a dedicated local Chrome profile.");
  console.log("Sign in directly on Instagram. Never enter your Instagram password in this terminal.");
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: false,
    viewport: null,
    args: ["--no-first-run"]
  });

  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto("https://www.instagram.com/accounts/login/", { waitUntil: "domcontentloaded" });
    await ask("\nAfter Instagram shows you are logged in, return here and press Enter to securely transfer the browser session. ");
    const state = await context.storageState();
    const response = await fetch(`${API_BASE}/api/instagram/local-helper/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode, storageState: state })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status !== "connected" || typeof result.helperToken !== "string") {
      throw new Error(result.error || `Session transfer failed (HTTP ${response.status}).`);
    }
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const protectedToken = protectToken(result.helperToken);
    fs.writeFileSync(TOKEN_FILE, JSON.stringify({
      encryptedToken: protectedToken,
      workerId: crypto.randomUUID()
    }, null, 2), { mode: 0o600 });
    console.log("Instagram browser session transferred. ReelData should now show Connected.");
    console.log("Local Helper is now ready to process Reels Research Fast in batches of five.");
  } finally {
    await context.close();
  }

  await runLocalHelperWorker();
}

main().catch(error => {
  console.error(error.message || "Local helper failed.");
  process.exitCode = 1;
});
