const test = require("node:test");
const assert = require("node:assert/strict");

const { sanitizeInstagramStorageState, ALLOWED_PLATFORM_USER_ID } =
  require("../services/instagramLocalSessionImport");

const validState = () => ({
  cookies: [
    { name: "sessionid", value: "secret-test-value", domain: ".instagram.com", secure: true },
    { name: "csrftoken", value: "csrf-test", domain: "www.instagram.com", secure: true },
    { name: "other", value: "not-instagram", domain: ".example.com", secure: true }
  ],
  origins: [
    { origin: "https://www.instagram.com", localStorage: [{ name: "ig", value: "test" }] },
    { origin: "https://example.com", localStorage: [{ name: "other", value: "test" }] },
    { origin: "http://instagram.com", localStorage: [] }
  ]
});

test("keeps only HTTPS Instagram cookies and origins", () => {
  const result = sanitizeInstagramStorageState(validState());
  assert.deepEqual(result.cookies.map(cookie => cookie.name), ["sessionid", "csrftoken"]);
  assert.deepEqual(result.origins.map(origin => origin.origin), ["https://www.instagram.com"]);
  assert.equal(JSON.stringify(result).includes("not-instagram"), false);
});

test("rejects a missing or insecure Instagram session cookie", () => {
  const missing = validState();
  missing.cookies = missing.cookies.filter(cookie => cookie.name !== "sessionid");
  assert.throws(
    () => sanitizeInstagramStorageState(missing),
    error => error.code === "INSTAGRAM_SESSION_COOKIE_MISSING" && error.status === 400
  );

  const insecure = validState();
  insecure.cookies[0].secure = false;
  assert.throws(
    () => sanitizeInstagramStorageState(insecure),
    error => error.code === "INSTAGRAM_SESSION_COOKIE_MISSING"
  );
});

test("rejects malformed and oversized storage state", () => {
  assert.throws(
    () => sanitizeInstagramStorageState({ cookies: [], origins: [] }),
    error => error.code === "INSTAGRAM_SESSION_COOKIE_MISSING"
  );
  assert.throws(
    () => sanitizeInstagramStorageState({ cookies: "bad", origins: [] }),
    error => error.code === "INVALID_STORAGE_STATE"
  );
  const oversized = validState();
  oversized.origins.push({ origin: "https://www.instagram.com", localStorage: [{ name: "large", value: "x".repeat(900000) }] });
  assert.throws(
    () => sanitizeInstagramStorageState(oversized),
    error => error.code === "STORAGE_STATE_TOO_LARGE" && error.status === 413
  );
});

test("locks the local importer to the requested Platform user", () => {
  assert.equal(ALLOWED_PLATFORM_USER_ID, "1d62715d-f58f-40e8-b982-95167fb12274");
});
