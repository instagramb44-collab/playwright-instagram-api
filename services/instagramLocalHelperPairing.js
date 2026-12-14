const crypto = require("node:crypto");
const { saveStorageState } = require("./instagramConnectionStore");

function hashCode(code) {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

function config() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new Error("Supabase backend configuration is missing.");
  return { url: url.replace(/\/$/, ""), key };
}

async function db(path, options = {}) {
  const { url, key } = config();
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("[Local helper pairing] database request failed", response.status, detail.slice(0, 300));
    throw new Error("Local helper pairing storage operation failed.");
  }
  if (response.status === 204) return null;
  return response.json();
}

async function createPairing(userId) {
  if (!userId) throw new Error("A verified user is required.");
  const code = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await db("instagram_local_pairings", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      user_id: userId,
      code_hash: hashCode(code),
      status: "pending",
      expires_at: expiresAt
    })
  });
  return { pairingId: inserted?.[0]?.id, pairingCode: code, expiresAt };
}

async function getPairingStatus(pairingId, userId) {\n  const rows = await db(\n    "instagram_local_pairings?select=status,expires_at&id=eq." + encodeURIComponent(pairingId) + "&user_id=eq." + encodeURIComponent(userId) + "&limit=1"\n  );\n  return rows[0] || null;\n}\n\nasync function acceptPairing(code, storageState) {
  if (typeof code !== "string" || code.length < 40 || code.length > 100) {
    const error = new Error("Invalid or expired pairing code.");
    error.status = 400;
    throw error;
  }
  if (!storageState || typeof storageState !== "object" ||
      !Array.isArray(storageState.cookies) || !Array.isArray(storageState.origins)) {
    const error = new Error("A valid Playwright storage state is required.");
    error.status = 400;
    throw error;
  }

  const allowedOrigins = storageState.origins.every((entry) => {\n    try {\n      const host = new URL(entry.origin).hostname.toLowerCase();\n      return host === "instagram.com" || host.endsWith(".instagram.com");\n    } catch { return false; }\n  });\n  const allowedCookies = storageState.cookies.every((cookie) => {\n    const domain = String(cookie.domain || "").replace(/^\\./, "").toLowerCase();\n    return domain === "instagram.com" || domain.endsWith(".instagram.com");\n  });\n  if (!allowedOrigins || !allowedCookies) {\n    const error = new Error("The helper may transfer Instagram-domain browser data only.");\n    error.status = 400;\n    throw error;\n  }\n\n  const codeHash = hashCode(code);
  const rows = await db(
    `instagram_local_pairings?select=id,user_id,status,expires_at&code_hash=eq.${encodeURIComponent(codeHash)}&status=eq.pending&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&limit=1`
  );
  const pairing = rows[0];
  if (!pairing) {
    const error = new Error("Invalid, expired, or already-used pairing code.");
    error.status = 410;
    throw error;
  }

  // Claim the one-time code before writing credentials so concurrent submissions cannot reuse it.
  const claimed = await db(
    `instagram_local_pairings?id=eq.${encodeURIComponent(pairing.id)}&status=eq.pending`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "processing" })
    }
  );
  if (!claimed || claimed.length !== 1) {
    const error = new Error("This pairing code has already been used.");
    error.status = 410;
    throw error;
  }

  try {
    await saveStorageState(pairing.user_id, storageState);
    await db(`instagram_local_pairings?id=eq.${encodeURIComponent(pairing.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "completed", completed_at: new Date().toISOString() })
    });
    return { connected: true };
  } catch (error) {
    await db(`instagram_local_pairings?id=eq.${encodeURIComponent(pairing.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "failed" })
    }).catch(() => {});
    throw error;
  }
}

module.exports = { createPairing, getPairingStatus, acceptPairing };
