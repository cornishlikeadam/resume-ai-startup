const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../server/app.cjs");
const {
  createTregJobSource,
  createJobSigner,
  normalizeTregJob,
} = require("../server/treg.cjs");

const env = {
  TREG_API_KEY: "test-token-not-real",
  JWT_SECRET: "b".repeat(48),
  APP_URL: "https://resume.example",
};
const arbeitnowJob = {
  id: "arbeitnow-id",
  title: "Engineer",
  company: "Arbeitnow employer",
  url: "https://www.arbeitnow.com/jobs/test",
  description: "Build things.",
  source: "Arbeitnow",
  location: "Berlin",
  mode: "live",
};
const fallback = {
  search: async () => ({
    jobs: [arbeitnowJob],
    total: 1,
    scanned: 1,
    source: "Arbeitnow",
    mode: "live",
    notice: null,
  }),
  get: async (id) => (id === arbeitnowJob.id ? arbeitnowJob : null),
};

function fakeTreg(handler) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return handler(url, options);
  };
  return { calls, fetcher };
}
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const hirebaseAnswer = {
  output: {
    jobs: [
      {
        _id: "abc",
        job_title: "Software Engineer",
        company_name: "Ramp",
        application_link: "https://jobs.ashbyhq.com/ramp/123",
        location_raw: "New York, NY",
        location_type: "Remote",
        date_posted: "2026-11-13",
        description: "<p>Build <b>payments</b> systems.</p>",
      },
      { job_title: "No link role" },
    ],
  },
  _treg: { served_by: "hirebase", charged_micro: 0 },
};

test("treg results are normalized, signed, and served as the primary source", async () => {
  const treg = fakeTreg(() => json(200, hirebaseAnswer));
  const source = createTregJobSource({ env, fallback, fetcher: treg.fetcher });
  const result = await source.search({
    query: "software engineer",
    remote: true,
  });
  assert.equal(treg.calls.length, 1);
  assert.equal(
    treg.calls[0].url,
    "https://treg.to/call/treg.companies.jobs.search:free",
  );
  assert.equal(treg.calls[0].options.headers["X-Treg-Token"], env.TREG_API_KEY);
  assert.deepEqual(treg.calls[0].body, {
    title: "software engineer",
    limit: 25,
    remote: true,
  });
  assert.equal(result.source, "treg · hirebase");
  assert.equal(result.jobs.length, 1);
  const [job] = result.jobs;
  assert.ok(job.id.startsWith("treg."));
  assert.equal(job.company, "Ramp");
  assert.equal(job.remote, true);
  assert.equal(job.description, "Build payments systems.");
  assert.equal(job.url, "https://jobs.ashbyhq.com/ramp/123");
  // Signed id round-trips for save/tailor, including on another instance.
  const other = createTregJobSource({ env, fallback, fetcher: treg.fetcher });
  const restored = await other.get(job.id);
  assert.equal(restored.title, "Software Engineer");
  assert.equal(restored.url, job.url);
  // Tampered ids are rejected.
  assert.equal(await other.get(job.id.slice(0, -2) + "zz"), null);
  assert.equal(await other.get("treg.abc.def"), null);
  // Repeated identical searches are cached (no extra treg call).
  await source.search({ query: "software engineer", remote: true });
  assert.equal(treg.calls.length, 1);
  // Arbeitnow ids still resolve through the fallback.
  assert.equal((await source.get("arbeitnow-id")).id, "arbeitnow-id");
});

test("missing key, empty query, treg failure, and empty results fall back to Arbeitnow", async () => {
  const noKey = fakeTreg(() => json(200, hirebaseAnswer));
  const disabled = createTregJobSource({
    env: {},
    fallback,
    fetcher: noKey.fetcher,
  });
  assert.equal(
    (await disabled.search({ query: "engineer" })).source,
    "Arbeitnow",
  );
  assert.equal(noKey.calls.length, 0);

  const empty = fakeTreg(() => json(200, hirebaseAnswer));
  const withKey = createTregJobSource({
    env,
    fallback,
    fetcher: empty.fetcher,
  });
  assert.equal((await withKey.search({ query: "" })).source, "Arbeitnow");
  assert.equal(empty.calls.length, 0);

  for (const handler of [
    () => json(401, { error: "not authenticated" }),
    () => json(402, { error: "free exhausted" }),
    () => json(503, { error: "no_route_candidate" }),
    () => json(200, { output: { jobs: [] }, _treg: {} }),
    () => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    },
  ]) {
    const t = fakeTreg(handler);
    const source = createTregJobSource({ env, fallback, fetcher: t.fetcher });
    const result = await source.search({ query: "engineer" });
    assert.equal(result.source, "Arbeitnow");
    assert.match(result.notice, /Arbeitnow/);
  }
});

test("daily call limit stops treg calls and falls back", async () => {
  const treg = fakeTreg(() => json(200, hirebaseAnswer));
  const source = createTregJobSource({
    env: { ...env, TREG_DAILY_CALL_LIMIT: "1" },
    fallback,
    fetcher: treg.fetcher,
  });
  assert.equal(
    (await source.search({ query: "one" })).source,
    "treg · hirebase",
  );
  const second = await source.search({ query: "two" });
  assert.equal(second.source, "Arbeitnow");
  assert.match(second.notice, /budget/);
  assert.equal(treg.calls.length, 1);
});

test("paid mode drops :free and sends a per-call cost ceiling; daily budget is enforced", async () => {
  const treg = fakeTreg(() =>
    json(200, {
      ...hirebaseAnswer,
      _treg: { served_by: "hirebase", charged_micro: 1500 },
    }),
  );
  const source = createTregJobSource({
    env: {
      ...env,
      TREG_JOBS_MODE: "paid",
      TREG_MAX_COST_PER_CALL_USD: "0.01",
      TREG_DAILY_BUDGET_USD: "0.015",
    },
    fallback,
    fetcher: treg.fetcher,
  });
  await source.search({ query: "one" });
  assert.equal(
    treg.calls[0].url,
    "https://treg.to/call/treg.companies.jobs.search",
  );
  assert.equal(treg.calls[0].options.headers["X-Treg-Route-Max-Cost"], "0.01");
  // 0.0015 spent; next call could add 0.01 -> 0.0115 <= 0.015, allowed.
  await source.search({ query: "two" });
  assert.equal(treg.calls.length, 2);
  // Each call costs $0.0015; a call is refused once spent + $0.01 ceiling would exceed $0.015.
  await source.search({ query: "three" });
  await source.search({ query: "four" });
  const afterBudget = await source.search({ query: "five" });
  assert.equal(afterBudget.source, "Arbeitnow");
  assert.equal(treg.calls.length, 4);
});

test("normalizes other provider row shapes", () => {
  const mobius = normalizeTregJob({
    id: "workday:x",
    title: "Sr Engineer",
    organization: "Nationwide",
    url: "https://nationwide.wd1.myworkdayjobs.com/job/1",
    locations_derived: ["Columbus, OH"],
    remote_friendly: false,
    date_posted: "2026-10-27",
  });
  assert.equal(mobius.company, "Nationwide");
  assert.equal(mobius.location, "Columbus, OH");
  const pipe = normalizeTregJob({
    job_title: "Data Lead",
    company: "Mindex",
    final_url: "https://apply.workable.com/j/1",
    min_annual_salary_usd: 105000,
    max_annual_salary_usd: 155000,
  });
  assert.equal(pipe.salary, "$105,000 – $155,000");
  const crust = normalizeTregJob({
    company: { basic_info: { name: "Stripe" } },
    job_details: { title: "x" },
    title: "Partnerships Lead",
    url: "http://insecure.example/job",
  });
  assert.equal(crust, null);
  const predict = normalizeTregJob(
    {
      id: "p1",
      attributes: { title: "AE", url: "https://stripe.com/careers/1" },
      relationships: { company: { data: { id: "c1" } } },
    },
    [{ id: "c1", attributes: { company_name: "Stripe, Inc." } }],
  );
  assert.equal(predict.company, "Stripe, Inc.");
  const signer = createJobSigner(env);
  assert.equal(signer.decode("plain-id"), null);
});

test("HTTP: /api/search uses treg when configured and never exposes the token", async () => {
  const original = global.fetch;
  const seen = [];
  global.fetch = async (url, options) => {
    seen.push(String(url));
    if (String(url).startsWith("https://treg.to/"))
      return json(200, hirebaseAnswer);
    return original(url, options);
  };
  const server = createApp({
    env,
    repository: { configured: false, health: async () => false },
  }).listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const response = await original(base + "/api/search?q=software%20engineer");
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.ok(
      seen.some((u) =>
        u.includes("treg.to/call/treg.companies.jobs.search:free"),
      ),
    );
    assert.equal(JSON.parse(body).source, "treg · hirebase");
    assert.ok(!body.includes(env.TREG_API_KEY));
  } finally {
    global.fetch = original;
    server.close();
  }
});
