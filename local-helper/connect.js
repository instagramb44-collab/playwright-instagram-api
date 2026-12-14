#!/usr/bin/env node
"use strict";

// ReelData Local Helper (Windows): opens real Instagram in a local Chrome profile,
// then transfers Playwright storage state once using a short-lived pairing code.
const readline = require("node:readline");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { chromium } = require("playwright");

const API_BASE = (process.env.REELDATA_API_URL || "https://reeldata-api.onrender.com").replace(/\/+$/, "");
const PROFILE_DIR = path.join(os.homedir(), ".reeldata", "instagram-chrome");

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => { rl.close(); resolve(answer); }));
}

async function main() {
  const pairingCode = (process.env.REELDATA_PAIRING_CODE || process.argv[2] || "").trim();
  if (!pairingCode) {
    console.error("Missing pairing code. Start a connection in ReelData and run:");
    console.error("  node local-helper/connect.js <PAIRING_CODE>");
    process.exitCode = 1;
    return;
  }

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
    if (!response.ok || result.status !== "connected") {
      throw new Error(result.error || `Session transfer failed (HTTP ${response.status}).`);
    }
    console.log("Instagram browser session transferred. ReelData should now show Connected.");
    console.log("The local Chrome profile remains on this PC so you can reuse the browser login.");
  } finally {
    await context.close();
  }
}

main().catch(error => {
  console.error(error.message || "Local helper failed.");
  process.exitCode = 1;
});
