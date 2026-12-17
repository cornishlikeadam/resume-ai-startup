// Small server-side client for treg (https://treg.to), plus the treg-backed job source.
// The treg token is read from TREG_API_KEY (or TREG_TOKEN) and is only ever sent
// server-side in the X-Treg-Token header. See README "treg job search".
const crypto = require("node:crypto");
const { plainText } = require("./jobs.cjs");

const TREG_BASE = "https://treg.to";
const ROUTED_JOB_SEARCH = "treg.companies.jobs.search";
const JOB_ID_PREFIX = "treg.";

function num(value, fallback) {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) && n >= 0
    ? n
    : fallback;
}

function readConfig(env = process.env) {
  const token = String(env.TREG_API_KEY || env.TREG_TOKEN || "").trim();
  const mode =
    String(env.TREG_JOBS_MODE || "free").toLowerCase() === "paid"
      ? "paid"
      : "free";
  return {
    token,
    enabled: Boolean(token) && env.TREG_JOBS_ENABLED !== "false",
    mode,
    // Per-call ceiling sent as X-Treg-Route-Max-Cost (paid mode only; free mode never charges).
    maxCostUsd: Math.min(num(env.TREG_MAX_COST_PER_CALL_USD, 0.01), 1),
    // Per-instance daily budget of treg calls.
    dailyCallLimit: Math.floor(num(env.TREG_DAILY_CALL_LIMIT, 30)),
    // Per-instance daily spend budget in USD (paid mode only).
    dailyBudgetUsd: num(env.TREG_DAILY_BUDGET_USD, 0.05),
    limit: Math.min(Math.max(Math.floor(num(env.TREG_JOBS_LIMIT, 25)), 1), 50),
    timeoutMs: Math.min(num(env.TREG_TIMEOUT_MS, 9000), 30000),
    cacheMs: num(env.TREG_CACHE_MINUTES, 30) * 60 * 1000,
  };
}

function logCall(entry) {
  // Telemetry: provider, cost, latency, outcome. Never the token or query text.
  console.log(JSON.stringify({ event: "treg_call", ...entry }));
}

function createTregClient({
  env = process.env,
  fetcher = fetch,
  now = Date.now,
} = {}) {
  const config = readConfig(env);
  let day = null;
  let callsToday = 0;
  let spentToday = 0;

  function rollDay() {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      callsToday = 0;
      spentToday = 0;
    }
  }

  function budgetBlock() {
    rollDay();
    if (callsToday >= config.dailyCallLimit) return "daily_call_limit";
    if (
      config.mode === "paid" &&
      spentToday + config.maxCostUsd > config.dailyBudgetUsd
    )
      return "daily_budget";
    return null;
  }

  async function call(endpointId, body, { free = false, maxCostUsd = 0 } = {}) {
    const blocked = budgetBlock();
    if (blocked) {
      logCall({
        endpoint: endpointId,
        outcome: "skipped",
        reason: blocked,
        calls_today: callsToday,
      });
      throw Object.assign(new Error("treg daily budget reached."), {
        code: "TREG_BUDGET",
        reason: blocked,
      });
    }
    callsToday += 1;
    const started = now();
    const headers = {
      "X-Treg-Token": config.token,
      "content-type": "application/json",
      Accept: "application/json",
    };
    // Free mode targets "<id>:free": treg only asks providers covered by the daily
    // free allowance (or priced at $0), so the call is never charged.
    const target = free ? endpointId + ":free" : endpointId;
    if (!free) headers["X-Treg-Route-Max-Cost"] = String(maxCostUsd);
    let response;
    try {
      response = await fetcher(TREG_BASE + "/call/" + target, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      logCall({
        endpoint: target,
        outcome: "network_error",
        type: error.name,
        latency_ms: now() - started,
      });
      throw Object.assign(new Error("treg could not be reached."), {
        code: "TREG_UNAVAILABLE",
      });
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const meta = payload?._treg || {};
    const chargedHeader = response.headers?.get?.("x-treg-charged-micro");
    const chargedMicro = Number.isFinite(Number(meta.charged_micro))
      ? Number(meta.charged_micro)
      : Number(chargedHeader) || 0;
    const costUsd = chargedMicro / 1e6;
    spentToday += costUsd;
    const provider =
      meta.served_by || response.headers?.get?.("x-treg-served-by") || null;
    logCall({
      endpoint: target,
      provider,
      status: response.status,
      outcome: response.ok
        ? response.status === 202
          ? "pending"
          : "ok"
        : "error",
      cost_usd: costUsd,
      latency_ms: now() - started,
      calls_today: callsToday,
      spent_today_usd: Number(spentToday.toFixed(6)),
    });
    if (!response.ok || response.status === 202 || !payload)
      throw Object.assign(new Error("treg call failed."), {
        code: "TREG_FAILED",
        status: response.status,
      });
    return { payload, provider, costUsd };
  }

  return {
    config,
    budgetBlock,
    stats: () => ({
      day,
      calls_today: callsToday,
      spent_today_usd: spentToday,
    }),
    searchJobs(params) {
      const free = config.mode === "free";
      return call(ROUTED_JOB_SEARCH, params, {
        free,
        maxCostUsd: config.maxCostUsd,
      });
    },
  };
}

function httpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function str(value) {
  return typeof value === "string"
    ? value.trim()
    : typeof value === "number"
      ? String(value)
      : "";
}

function isoDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  const date =
    Number.isFinite(n) && String(value).trim() !== "" && n > 1e8
      ? new Date(n < 1e11 ? n * 1000 : n)
      : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function money(n, currency) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency || "USD",
    maximumFractionDigits: 0,
  }).format(n);
}

// Routed job rows come back in the serving provider's own format, so read the
// common field names across providers (Hirebase, JobsPipe, TheirStack, Crustdata,
// LeadMagic, PredictLeads, MobiusEngine) and drop rows without a title and https link.
function normalizeTregJob(input, included = []) {
  if (!input || typeof input !== "object") return null;
  const row =
    input.attributes && typeof input.attributes === "object"
      ? { ...input.attributes, id: input.id }
      : input;
  const title = str(row.title || row.job_title || row.name);
  const url = httpsUrl(
    row.url ||
      row.application_link ||
      row.apply_url ||
      row.final_url ||
      row.job_url ||
      row.link,
  );
  if (!title || !url) return null;
  let company = str(
    row.company_name ||
      row.organization ||
      (typeof row.company === "string" ? row.company : "") ||
      row.company?.basic_info?.name ||
      row.company?.name,
  );
  if (!company && input.relationships?.company?.data?.id) {
    const match = included.find(
      (c) => c.id === input.relationships.company.data.id,
    );
    company = str(match?.attributes?.company_name);
  }
  const locations = Array.isArray(row.locations_derived)
    ? row.locations_derived.filter((l) => typeof l === "string").join("; ")
    : Array.isArray(row.locations)
      ? row.locations
          .map((l) => (typeof l === "string" ? l : str(l?.name || l?.city)))
          .filter(Boolean)
          .join("; ")
      : "";
  const location =
    str(row.location) ||
    str(row.location_raw) ||
    locations ||
    str(row.country) ||
    "";
  const remote =
    row.remote === true ||
    row.remote_friendly === true ||
    /remote/i.test(
      str(row.location_type) ||
        str(row.arrangement) ||
        str(row.work_arrangement),
    );
  let salary = null;
  const currency = str(row.salary_currency) || "USD";
  const min = Number(
    row.min_annual_salary_usd ?? row.salary_min ?? row.min_salary,
  );
  const max = Number(
    row.max_annual_salary_usd ?? row.salary_max ?? row.max_salary,
  );
  if (Number.isFinite(min) && min > 0 && Number.isFinite(max) && max > 0)
    salary =
      min === max
        ? money(min, currency)
        : money(min, currency) + " – " + money(max, currency);
  else if (Number.isFinite(min) && min > 0)
    salary = "From " + money(min, currency);
  else if (Number.isFinite(max) && max > 0)
    salary = "Up to " + money(max, currency);
  const tags =
    [
      row.skills,
      row.technologies,
      row.ai_key_skills,
      row.technology_slugs,
    ].find((t) => Array.isArray(t)) || [];
  return {
    provider_id: str(row.id ?? row._id ?? row.platform_job_id) || url,
    title,
    company,
    location,
    remote: Boolean(remote),
    url,
    description: plainText(
      str(row.description) ||
        str(row.description_raw) ||
        str(row.description_text) ||
        "",
    ).slice(0, 16000),
    tags: tags.filter((t) => typeof t === "string").slice(0, 20),
    salary,
    posted_at: isoDate(
      row.date_posted ?? row.posted_at ?? row.first_seen_at ?? row.published_at,
    ),
  };
}

function extractRows(payload) {
  const candidates = [
    payload?.output?.jobs,
    payload?.output?.data,
    payload?.output?.results,
    payload?.output?.job_listings,
    Array.isArray(payload?.output) ? payload.output : null,
    payload?.jobs,
    payload?.data,
    payload?.results,
  ];
  const rows = candidates.find((c) => Array.isArray(c)) || [];
  const included = Array.isArray(payload?.output?.included)
    ? payload.output.included
    : Array.isArray(payload?.included)
      ? payload.included
      : [];
  return { rows, included };
}

// Job ids for treg results are self-contained and signed, so saving or tailoring a
// treg job works on any serverless instance without a database. The description is
// kept only as a short excerpt to bound the id size.
function createJobSigner(env = process.env) {
  const secret =
    env.JWT_SECRET && env.JWT_SECRET.length >= 32
      ? "treg-job-id:" + env.JWT_SECRET
      : crypto.randomBytes(32).toString("hex");
  const sign = (data) =>
    crypto
      .createHmac("sha256", secret)
      .update(data)
      .digest("base64url")
      .slice(0, 22);
  return {
    encode(job) {
      const data = Buffer.from(
        JSON.stringify({
          t: job.title.slice(0, 200),
          c: job.company.slice(0, 120),
          l: job.location.slice(0, 160),
          r: job.remote,
          u: job.url.slice(0, 600),
          d: job.description.slice(0, 1200),
          s: job.salary,
          p: job.posted_at,
          o: job.source,
          f: job.fetched_at,
          g: job.tags.slice(0, 8),
        }),
      ).toString("base64url");
      return JOB_ID_PREFIX + data + "." + sign(data);
    },
    decode(id) {
      if (typeof id !== "string" || !id.startsWith(JOB_ID_PREFIX)) return null;
      const rest = id.slice(JOB_ID_PREFIX.length);
      const dot = rest.lastIndexOf(".");
      if (dot <= 0) return null;
      const data = rest.slice(0, dot);
      const signature = rest.slice(dot + 1);
      const expected = sign(data);
      if (
        signature.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
      )
        return null;
      try {
        const p = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
        if (!str(p.t) || !httpsUrl(p.u)) return null;
        return {
          id,
          title: str(p.t),
          company: str(p.c),
          location: str(p.l),
          remote: Boolean(p.r),
          url: httpsUrl(p.u),
          description: str(p.d),
          tags: Array.isArray(p.g) ? p.g : [],
          salary: typeof p.s === "string" ? p.s : null,
          source: str(p.o) || "treg",
          source_url: httpsUrl(p.u),
          fetched_at: str(p.f) || null,
          posted_at: typeof p.p === "string" ? p.p : null,
          mode: "live",
        };
      } catch {
        return null;
      }
    },
  };
}

function createTregJobSource({
  env = process.env,
  fallback,
  fetcher = fetch,
  now = Date.now,
} = {}) {
  const client = createTregClient({ env, fetcher, now });
  const signer = createJobSigner(env);
  const cache = new Map();

  async function fallbackSearch(params, notice) {
    const result = await fallback.search(params);
    return notice
      ? { ...result, notice: [notice, result.notice].filter(Boolean).join(" ") }
      : result;
  }

  return {
    client,
    async search(params = {}) {
      const { query = "", location = "", remote = false } = params;
      if (!client.config.enabled) return fallback.search(params);
      // The routed search needs at least a title, company or domain.
      if (!query)
        return fallbackSearch(
          params,
          "Enter a role or keyword to search treg's broader job index; showing the Arbeitnow batch.",
        );
      const key = JSON.stringify([
        query.toLowerCase(),
        location.toLowerCase(),
        remote,
      ]);
      const hit = cache.get(key);
      if (hit && now() - hit.time < client.config.cacheMs) return hit.result;
      try {
        const body = { title: query, limit: client.config.limit };
        if (location) body.location = location;
        if (remote) body.remote = true;
        const { payload, provider } = await client.searchJobs(body);
        const { rows, included } = extractRows(payload);
        const fetchedAt = new Date(now()).toISOString();
        const source = provider ? "treg · " + provider : "treg";
        const seen = new Set();
        const jobs = [];
        for (const row of rows) {
          const job = normalizeTregJob(row, included);
          if (!job) continue;
          if (remote && !job.remote) continue;
          const dedupe = job.url;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          const full = {
            ...job,
            source,
            source_url: job.url,
            fetched_at: fetchedAt,
            mode: "live",
          };
          delete full.provider_id;
          jobs.push({ ...full, id: signer.encode(full) });
        }
        if (!jobs.length)
          return fallbackSearch(
            params,
            "treg returned no usable listings for this search; showing Arbeitnow results instead.",
          );
        const result = {
          jobs: jobs.slice(0, 50),
          total: jobs.length,
          scanned: rows.length,
          fetched_at: fetchedAt,
          source,
          coverage:
            "treg routed job search across job indexes and employer career pages. Provider filters are best-effort; check location, remote eligibility and freshness on the original listing.",
          mode: "live",
          notice: null,
        };
        if (cache.size > 200) cache.delete(cache.keys().next().value);
        cache.set(key, { time: now(), result });
        return result;
      } catch (error) {
        const reason =
          error.code === "TREG_BUDGET"
            ? "Today's treg search budget for this server is used up"
            : "treg job search is unavailable right now";
        return fallbackSearch(
          params,
          reason + "; showing Arbeitnow results instead.",
        );
      }
    },
    async get(id) {
      if (typeof id === "string" && id.startsWith(JOB_ID_PREFIX))
        return signer.decode(id);
      return fallback.get(id);
    },
  };
}

module.exports = {
  createTregClient,
  createTregJobSource,
  createJobSigner,
  normalizeTregJob,
  extractRows,
  readConfig,
  JOB_ID_PREFIX,
};
