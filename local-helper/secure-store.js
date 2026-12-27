"use strict";

const { spawnSync } = require("node:child_process");

function runPowerShell(script, input) {
  if (process.platform !== "win32") {
    throw new Error("Local Helper credential protection requires Windows DPAPI.");
  }
  const result = spawnSync("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    script
  ], {
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
  if (result.error || result.status !== 0) {
    throw new Error("Windows could not protect or unlock the Local Helper credential.");
  }
  const output = (result.stdout || "").trim();
  if (!output) throw new Error("Windows returned an empty protected credential.");
  return output;
}

function protectToken(token) {
  if (typeof token !== "string" || !token) throw new Error("A Local Helper token is required.");
  const script = [
    "$plain = [Console]::In.ReadToEnd()",
    "$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force",
    "ConvertFrom-SecureString -SecureString $secure"
  ].join("; ");
  return runPowerShell(script, token);
}

function unprotectToken(encryptedToken) {
  if (typeof encryptedToken !== "string" || !encryptedToken) {
    throw new Error("The protected Local Helper credential is missing.");
  }
  const script = [
    "$encrypted = [Console]::In.ReadToEnd()",
    "$secure = ConvertTo-SecureString -String $encrypted",
    "$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)",
    "try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }",
    "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }"
  ].join("; ");
  return runPowerShell(script, encryptedToken);
}

module.exports = { protectToken, unprotectToken };
