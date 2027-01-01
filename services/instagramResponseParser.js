function parseInstagramJsonResponseText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  let candidate = rawText.trim()
    .replace(/^for\s*\(\s*;;\s*\)\s*;?/, "")
    .replace(/^while\s*\(\s*1\s*\)\s*;?/, "")
    .replace(/^\)\]\}',?\s*/, "")
    .trim();

  try {
    return JSON.parse(candidate);
  } catch {
    // Some script-labelled responses wrap a JSON object in an assignment.
  }

  const firstBrace = candidate.indexOf("{");
  if (firstBrace < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = firstBrace; index < candidate.length; index += 1) {
    const character = candidate[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(firstBrace, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

module.exports = { parseInstagramJsonResponseText };
