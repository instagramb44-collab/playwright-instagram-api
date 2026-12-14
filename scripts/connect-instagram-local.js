const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");
const { chromium } = require("playwright");

const FRONTEND_URL = process.env.REELDATA_FRONTEND_URL || "https://reeldata-platform.vercel.app";
const API_URL = (process.env.REELDATA_API_URL || "https://reeldata-api.onrender.com").replace(/\/$/, "");
const EXPECTED_USER_ID = "1d62715d-f58f-40e8-b982-95167fb12274";

function instagramHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\./, "");
  return host === "instagram.com" || host.endsWith(".instagram.com");
}

function instagramOnlyState(state) {
  const cookies = state.cookies.filter(cookie => instagramHost(cookie.domain));
  const origins = state.origins.filter(entry => {
    try {
      const url = new URL(entry.origin);
      return url.protocol === "https:" && instagramHost(url.hostname);
    } catch {
      return false;
    }
  });
  return { cookies, origins };
}

async function getPlatformSession(page) {
  return page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (!key.endsWith("-auth-token")) continue;
      try {
        const stored = JSON.parse(localStorage.getItem(key) || "null");
        const session = stored?.currentSession || stored;
        if (typeof session?.access_token === "string" && session?.user?.id) {
          return { accessToken: session.access_token, userId: session.user.id };
        }
      } catch {}
    }
    return null;
  });
}

async function main() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  let browser;
  try {
    console.log("\nReelData local Instagram session connector");
    console.log("Target ReelData user:", EXPECTED_USER_ID);
    console.log("\n1) A local Chrome window will open on the ReelData website.");
    console.log("2) Sign in to the correct ReelData account in that window.");
    console.log("3) Return here and press Enter. The tool verifies the account ID.");
    await rl.question("\nPress Enter to open ReelData... ");

    browser = await chromium.launch({ headless: false });
    const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const page = await context.newPage();
    await page.goto(FRONTEND_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    await rl.question("\nAfter ReelData login is complete, press Enter here... ");
    const platformSession = await getPlatformSession(page);
    if (!platformSession) {
      throw new Error("Could not find a signed-in ReelData session in this browser. Sign in to ReelData and run the tool again.");
    }
    if (platformSession.userId !== EXPECTED_USER_ID) {
      throw new Error("Wrong ReelData account. This connector is restricted to the configured target user and did not upload anything.");
    }

    console.log("\nReelData account verified.");
    console.log("Instagram login will now open in the same local browser.");
    await page.goto("https://www.instagram.com/accounts/login/", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    console.log("\nLog in to Instagram in Chrome. Complete OTP or any security check if Instagram asks.");
    await rl.question("After Instagram shows that you are logged in, press Enter here to securely import the session... ");

    const cookies = await context.cookies("https://www.instagram.com");
    if (!cookies.some(cookie => cookie.name === "sessionid" && cookie.value && cookie.secure === true)) {
      throw new Error("Instagram's secure session cookie was not detected. Nothing was uploaded. Finish Instagram login and try again.");
    }

    const rawState = await context.storageState();
    const storageState = instagramOnlyState(rawState);
    const byteLength = Buffer.byteLength(JSON.stringify(storageState), "utf8");
    if (byteLength > 850 * 1024) {
      throw new Error("Instagram session data is larger than the safe upload limit. Nothing was uploaded.");
    }

    const response = await fetch(API_URL + "/api/instagram/local-session/import", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + platformSession.accessToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ storageState })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || "ReelData could not save the Instagram session.");
    }

    console.log("\nSUCCESS: Instagram session securely imported into ReelData.");
    console.log("The session was encrypted by the backend and linked to the verified ReelData user.");
    console.log("No Instagram password, OTP, or session file was written to disk.");
  } finally {
    if (browser) await browser.close().catch(() => {});
    rl.close();
  }
}

main().catch(error => {
  console.error("\nConnection stopped:", error.message);
  process.exitCode = 1;
});
