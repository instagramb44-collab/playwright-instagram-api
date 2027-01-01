const PLATFORM_URL = Deno.env.get("SUPABASE_URL") ?? "https://idsvtzsravxgxpotkfzc.supabase.co";
const PLATFORM_SECRET = Deno.env.get("PLATFORM_SUPABASE_SECRET_KEY") ?? "";
const SESSIONS_URL = Deno.env.get("SESSIONS_SUPABASE_URL") ?? "https://ssrzmdtdrmevydfioxba.supabase.co";
const SESSIONS_SECRET = Deno.env.get("SESSIONS_SUPABASE_SERVICE_ROLE_KEY") ?? "";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
function fail(message: string, status = 400, code?: string) {
  return response({ error: message, ...(code ? { code } : {}) }, status);
}
async function rest(base: string, key: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("apikey", key);
  headers.set("Authorization", "Bearer " + key);
  headers.set("Content-Type", "application/json");
  const res = await fetch(base + "/rest/v1/" + path, { ...init, headers });
  const raw = await res.text();
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!res.ok) {
    const error = new Error(data?.message || data?.error || raw || "Database request failed");
    (error as any).status = res.status;
    throw error;
  }
  return data;
}
async function authenticateUser(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token || !PLATFORM_SECRET) return null;
  const res = await fetch(PLATFORM_URL + "/auth/v1/user", {
    headers: { apikey: PLATFORM_SECRET, Authorization: "Bearer " + token },
  });
  if (!res.ok) return null;
  const user = await res.json();
  return typeof user?.id === "string" ? user.id : null;
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function authenticateHelper(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token || token.length < 40 || token.length > 100 || !SESSIONS_SECRET) return null;
  const hash = await sha256(token);
  const rows = await rest(
    SESSIONS_URL,
    SESSIONS_SECRET,
    "reeldata_fast_helper_pairings?select=id,user_id,status,worker_id&helper_token_hash=eq." +
      encodeURIComponent(hash) + "&status=eq.active&limit=1",
  );
  const pairing = rows?.[0];
  if (!pairing?.user_id || !pairing?.worker_id) return null;
  await rest(
    SESSIONS_URL,
    SESSIONS_SECRET,
    "reeldata_fast_helper_pairings?id=eq." + encodeURIComponent(pairing.id) + "&status=eq.active",
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ worker_last_seen_at: new Date().toISOString() }),
    },
  ).catch(() => null);
  return { userId: pairing.user_id, workerId: pairing.worker_id };
}
function qs(params: Record<string, string>) {
  return new URLSearchParams(params).toString();
}
function parseReelUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" || url.username || url.password || url.port ||
      !["instagram.com", "www.instagram.com"].includes(url.hostname.toLowerCase())
    ) return null;
    const match = url.pathname.match(/^\/(?:reel|reels)\/([A-Za-z0-9_-]+)\/?$/);
    if (!match) return null;
    return {
      normalizedUrl: "https://www.instagram.com/reel/" + match[1] + "/",
      shortcode: match[1],
    };
  } catch {
    return null;
  }
}

async function taskForUser(jobId: string, userId: string) {
  const jobs = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs?" + qs({
    select: "id,user_id,platform_id,job_type,status,total_items,completed_items,failed_items,request_metadata,error_message,created_at,started_at,completed_at",
    id: "eq." + jobId,
    user_id: "eq." + userId,
    job_type: "eq.matrix_run",
    limit: "1",
  }));
  const job = jobs?.[0];
  if (!job) return null;
  const items = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?" + qs({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,status,attempt_count,max_attempts,available_at,locked_at,locked_by,error_message,created_at,processed_at",
    job_id: "eq." + jobId,
    user_id: "eq." + userId,
    item_type: "eq.engagement_metrics",
    order: "created_at.asc",
  }));
  const ids = (items || []).map((item: any) => item.id);
  const results = ids.length ? await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_results?" + qs({
    select: "job_item_id,metrics,extracted_data,scraped_at",
    job_item_id: "in.(" + ids.join(",") + ")",
    user_id: "eq." + userId,
  })) : [];
  const byId = new Map((results || []).map((item: any) => [item.job_item_id, item]));
  return {
    ...job,
    items: (items || []).map((item: any) => ({
      ...item,
      result: byId.get(item.id) || null,
    })),
  };
}

async function createTask(items: any[], userId: string) {
  if (!Array.isArray(items) || items.length === 0) {
    throw Object.assign(new Error("Select at least one Reel for Matrix Run."), { status: 400 });
  }
  if (items.length > 100) {
    throw Object.assign(new Error("Maximum 100 Reels allowed per Matrix Run task."), { status: 400 });
  }
  const itemMetadata: Record<string, any> = {};
  const uniqueItems: any[] = [];
  for (const submitted of items) {
    const parsed = parseReelUrl(submitted?.reelUrl);
    const username = typeof submitted?.username === "string"
      ? submitted.username.trim().replace(/^@+/, "")
      : "";
    const analysisId = typeof submitted?.analysisId === "string" ? submitted.analysisId.trim() : "";
    if (
      !parsed ||
      !/^[A-Za-z0-9._]{1,30}$/.test(username) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(analysisId) ||
      (submitted?.shortcode && submitted.shortcode !== parsed.shortcode)
    ) {
      throw Object.assign(new Error("One or more selected Reels have invalid URL, username, or analysis details."), { status: 400 });
    }
    const key = parsed.normalizedUrl;
    if (!itemMetadata[key]) {
      itemMetadata[key] = {
        username,
        shortcode: parsed.shortcode,
        analysisId,
        analysisTargets: [],
      };
      uniqueItems.push({
        input_url: submitted.reelUrl,
        normalized_url: parsed.normalizedUrl,
        item_type: "engagement_metrics",
        status: "pending",
        max_attempts: 2,
      });
    }
    const targets = itemMetadata[key].analysisTargets;
    if (!targets.some((target: any) => target.analysisId === analysisId && target.shortcode === parsed.shortcode)) {
      targets.push({ analysisId, shortcode: parsed.shortcode });
    }
  }

  const platforms = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_platforms?" + qs({
    select: "id",
    platform_key: "eq.instagram",
    enabled: "eq.true",
    limit: "1",
  }));
  const platformId = platforms?.[0]?.id;
  if (!platformId) throw Object.assign(new Error("Instagram scraping is currently disabled."), { status: 503 });

  const created = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      user_id: userId,
      platform_id: platformId,
      job_type: "matrix_run",
      status: "queued",
      total_items: uniqueItems.length,
      request_metadata: { task_type: "matrix_run", source: "reels_research_fast", item_metadata: itemMetadata },
    }]),
  });
  const job = created?.[0];
  if (!job?.id) throw Object.assign(new Error("Unable to create Matrix Run task."), { status: 502 });

  try {
    await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(uniqueItems.map((item) => ({
        ...item,
        job_id: job.id,
        user_id: userId,
      }))),
    });
  } catch (error) {
    await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs?id=eq." + encodeURIComponent(job.id) + "&user_id=eq." + encodeURIComponent(userId), {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "failed", error_message: "Unable to create Matrix Run task items.", completed_at: new Date().toISOString() }),
    }).catch(() => null);
    throw error;
  }
  return await taskForUser(job.id, userId);
}

async function getHelperItem(itemId: string, userId: string) {
  const rows = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?" + qs({
    select: "id,job_id,user_id,input_url,normalized_url,item_type,status,locked_at,locked_by",
    id: "eq." + itemId,
    user_id: "eq." + userId,
    item_type: "eq.engagement_metrics",
    limit: "1",
  }));
  return rows?.[0] || null;
}

async function helperClaim(body: any, userId: string) {
  const workerId = typeof body.workerId === "string" ? body.workerId.trim() : "";
  const limit = Number.isInteger(body.limit) ? body.limit : 5;
  const resumeIds = Array.isArray(body.resumeItemIds) ? body.resumeItemIds : [];
  if (
    !/^[A-Za-z0-9_-]{12,80}$/.test(workerId) ||
    limit < 1 || limit > 5 || resumeIds.length > 5 ||
    resumeIds.some((value: unknown) => typeof value !== "string")
  ) {
    throw Object.assign(new Error("A valid worker ID, resume list, and batch size from 1 to 5 are required."), { status: 400 });
  }

  const resumedItemIds: string[] = [];
  const items: any[] = [];
  for (const id of resumeIds) {
    const ok = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_matrix_claim_resume", {
      method: "POST",
      body: JSON.stringify({ p_user_id: userId, p_item_id: id, p_worker_id: workerId }),
    });
    if (ok === true) resumedItemIds.push(id);
  }
  for (const id of resumedItemIds) {
    const item = await getHelperItem(id, userId);
    if (!item) continue;
    const job = await taskForUser(item.job_id, userId);
    const meta = job?.request_metadata?.item_metadata?.[item.normalized_url];
    if (meta?.username && meta?.shortcode) {
      items.push({
        itemId: item.id,
        jobId: item.job_id,
        reelUrl: item.normalized_url,
        username: meta.username,
        shortcode: meta.shortcode,
        analysisTargets: Array.isArray(meta.analysisTargets) ? meta.analysisTargets : [],
      });
    }
  }

  while (items.length < limit) {
    const claimed = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_matrix_claim_next", {
      method: "POST",
      body: JSON.stringify({ p_user_id: userId, p_worker_id: workerId }),
    });
    if (!claimed?.id) break;
    const job = await taskForUser(claimed.job_id, userId);
    const meta = job?.request_metadata?.item_metadata?.[claimed.normalized_url];
    if (!job || job.status === "cancelled" || !meta?.username || !meta?.shortcode) {
      await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_job_items?id=eq." + claimed.id + "&user_id=eq." + userId, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          status: job?.status === "cancelled" ? "skipped" : "failed",
          processed_at: new Date().toISOString(),
          locked_at: null,
          locked_by: null,
          error_message: "Task was cancelled or saved Reel details are missing.",
        }),
      });
      continue;
    }
    items.push({
      itemId: claimed.id,
      jobId: claimed.job_id,
      reelUrl: claimed.normalized_url,
      username: meta.username,
      shortcode: meta.shortcode,
      analysisTargets: Array.isArray(meta.analysisTargets) ? meta.analysisTargets : [],
    });
  }
  return { items, resumedItemIds, batchSize: 5 };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (!PLATFORM_SECRET || !SESSIONS_SECRET) {
    return fail("Matrix Run Edge Function secrets are not configured.", 503, "edge_secrets_missing");
  }
  try {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = String(body.action || url.searchParams.get("action") || "");

    if (["claim", "heartbeat", "results"].includes(action)) {
      const helper = await authenticateHelper(req);
      if (!helper) return fail("Local Helper token is invalid or revoked. Pair Local Helper from Reels Research Fast first.", 401, "helper_unauthorized");
      if (String(body.workerId || "").trim() !== helper.workerId) {
        return fail("This request does not match the paired Local Helper worker.", 403, "worker_mismatch");
      }
      if (action === "claim") return response(await helperClaim(body, helper.userId));
      if (action === "heartbeat") {
        const ids = Array.isArray(body.itemIds) ? body.itemIds : [];
        if (ids.length > 5 || ids.some((value: unknown) => typeof value !== "string")) {
          return fail("Invalid Matrix Run Local Helper heartbeat payload.");
        }
        const renewed = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_matrix_heartbeat", {
          method: "POST",
          body: JSON.stringify({ p_user_id: helper.userId, p_worker_id: helper.workerId, p_item_ids: ids }),
        });
        return response({ renewed: renewed || [] });
      }
      if (!Array.isArray(body.results) || body.results.length < 1 || body.results.length > 5) {
        return fail("Submit between one and five Matrix Run results.");
      }
      const result = await rest(PLATFORM_URL, PLATFORM_SECRET, "rpc/reeldata_matrix_submit_results", {
        method: "POST",
        body: JSON.stringify({ p_user_id: helper.userId, p_worker_id: helper.workerId, p_results: body.results }),
      });
      return response(result);
    }

    const userId = await authenticateUser(req);
    if (!userId) return fail("A valid ReelData Platform session is required.", 401, "unauthenticated");

    if (action === "create") {
      const task = await createTask(Array.isArray(body.items) ? body.items : [], userId);
      return response(task, 201);
    }
    if (action === "get") {
      const id = url.searchParams.get("id") || body.taskId || "";
      if (!id) return fail("Task ID is required.");
      const task = await taskForUser(id, userId);
      return task ? response(task) : fail("Matrix Run task not found.", 404, "task_not_found");
    }
    if (action === "list") {
      const rawLimit = Number(url.searchParams.get("limit") || body.limit || 20);
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
      const jobs = await rest(PLATFORM_URL, PLATFORM_SECRET, "scraper_jobs?" + qs({
        select: "id",
        user_id: "eq." + userId,
        job_type: "eq.matrix_run",
        order: "created_at.desc",
        limit: String(limit),
      }));
      const tasks = await Promise.all((jobs || []).map((job: any) => taskForUser(job.id, userId)));
      return response({ items: tasks.filter(Boolean) });
    }
    return fail("Unknown Matrix Run action.");
  } catch (error) {
    const status = Number((error as any)?.status) || 500;
    console.error("[matrix-run]", error);
    return fail(error instanceof Error ? error.message : "Matrix Run request failed.", status);
  }
});
