"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");
const { protectToken } = require("./secure-store");

const FAST_EDGE_URL = (process.env.REELDATA_FAST_EDGE_URL || "https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/pub-run-fast").replace(/\/+$/, "");
const PUBLISHABLE_KEY = (process.env.REELDATA_SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || "").trim();
const DATA_DIR = path.join(os.homedir(), ".reeldata");
const CREDENTIALS_FILE = path.join(DATA_DIR, "fast-helper-worker.json");

async function main() {
  if (!PUBLISHABLE_KEY) {
    throw new Error("REELDATA_SUPABASE_PUBLISHABLE_KEY is missing. Set it in Windows, then open a new CMD window.");
  }

  const rl = readline.createInterface({ input: stdin, output: stdout });
  let code;
  try {
    code = (await rl.question("Paste the one-time code from Reels Research Fast: ")).trim().toUpperCase();
  } finally {
    rl.close();
  }
  if (!/^[A-F0-9]{24}$/.test(code)) {
    throw new Error("That does not look like a valid Fast pairing code. Generate a new code in Reels Research Fast.");
  }

  const response = await fetch(FAST_EDGE_URL + "/?action=exchange_pairing", {
    method: "POST",
    headers: {
      apikey: PUBLISHABLE_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ action: "exchange_pairing", code }),
    signal: AbortSignal.timeout(30000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || typeof payload.token !== "string" || typeof payload.workerId !== "string") {
    throw new Error(payload.error || "Fast pairing failed (HTTP " + response.status + "). Generate a fresh code and try again.");
  }

  const encryptedToken = protectToken(payload.token);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = CREDENTIALS_FILE + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify({
    encryptedToken,
    workerId: payload.workerId,
    pairedAt: new Date().toISOString()
  }, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, CREDENTIALS_FILE);

  console.log("[Local Helper] Pairing successful for Fast Pub Run and Matrix Run.");
  console.log("[Local Helper] Instagram Connection was not changed and no cookies/session data were transferred.");
  console.log("[Local Helper] Start the shared Fast Pub Run and Matrix Run worker: node local-helper\\worker.js");
}

if (require.main === module) {
  main().catch(error => {
    console.error("[Local Helper] Pairing failed:", error.message || error);
    process.exitCode = 1;
  });
}

module.exports = { main };
