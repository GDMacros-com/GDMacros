import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const account = "12345678-1000-2000-3000-000000000001";
const id = "12345678-1000-2000-3000-000000000002";
const access = "sample-supabase-access-token";
const verifier = "a".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("hex");
let role = "admin";
let storageReads = 0;
let submissionsReads = 0;
let trialReads = 0;
let valid = true;
let status = "pending";
let owner = account;
let sentHistory = false;
const rpcCalls = [];
const cleaned = [];
const notified = [];

function compile(path, deps) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, Request, Response, URL, Buffer, console,
    process: { env: { SUPABASE_SECRET_KEY: "local-test-secret" } },
    require(name) {
      if (name.startsWith("node:")) return require(name);
      if (Object.hasOwn(deps, name)) return deps[name];
      throw new Error("Unmocked dependency " + name);
    },
  }, { filename: path });
  return exports;
}

const row = () => ({
  id, submitted_by: account, file_size: 4, status, processing_by: owner,
  recorder: "Eclipse", game_version: "2.2091", level_name: "Test", level_id: "1",
});

function submissions(trial) {
  submissionsReads++;
  if (trial) trialReads++;
  const query = {
    select: () => query, eq: () => query, order: () => query, in: () => query,
    not: () => query, limit: () => query, range: () => query,
    then(resolve) { return Promise.resolve({ data: status === "gone" ? [] : [row()], error: null }).then(resolve); },
    maybeSingle: async () => ({ data: status === "gone" ? null : row(), error: null }),
  };
  return query;
}

const db = {
  auth: { getUser: async (value) => ({ data: { user: valid && value === access ? { id: account } : null } }) },
  from(table) {
    if (table === "submissions") return submissions(false);
    if (table === "published_submissions") {
      return { select: () => ({ in: async () => ({ data: sentHistory ? [{ submission_id: id }] : [], error: null }) }) };
    }
    assert.equal(table, "user_roles");
    return { select: () => ({
      eq(column, user) {
        assert.equal(column, "user_id");
        assert.equal(user, account);
        return { in: async () => ({ data: role ? [{ role }] : [], error: null }) };
      },
    }) };
  },
  rpc: async (method, args) => {
    rpcCalls.push({ method, args });
    if (method === "start_processing") {
      assert.equal(status, "pending");
      status = "processing";
    }
    if (method === "reject_submission") {
      status = "gone";
      return { data: { storagePath: "sample/replay", notificationId: "sample-notification" }, error: null };
    }
    return { data: null, error: null };
  },
};

const sessions = compile("src/lib/modSession.ts", {
  "server-only": {},
  "@supabase/supabase-js": { createClient: () => db },
  "@/lib/supabase/config": { isSupabaseConfigured: true, SUPABASE_URL: "https://example.invalid", SUPABASE_PUBLISHABLE_KEY: "test" },
});
const route = compile("src/app/api/admin-mod/v1/route.ts", {
  "next/cache": { revalidatePath() {} },
  "@/lib/actions/submissionResultEmail": { sendSubmissionResultBestEffort: async (id) => notified.push(id) },
  "@/lib/modSession": sessions,
  "@/lib/publish/publisher": {
    runPublish: async () => ({ ok: true, finished: true, stage: "published" }),
    parseFinishEnvelope: (data) => data,
    preparePublishBatch: async (_db, ids, claim) => Promise.all(ids.map(async (id) => ({ ...await claim(id), stage: "uploading" }))),
    commitPublishBatch: async (_db, ids) => ids.map(() => ({ ok: true, state: "catalog_committed" })),
    finishPublishBatch: async (_db, ids) => ids.map(() => ({ ok: true, finished: true })),
  },
  "@/lib/submissions": { LIMITS: { rejectionReason: 500 }, MAX_FILE_BYTES: 2 * 1024 * 1024, MIN_REJECTION_REASON: 3 },
  "@/lib/supabase/storage-admin": {
    deleteSubmissionObjectByPath: async (path) => { cleaned.push(path); return { ok: true }; },
    async downloadSubmissionObject(userId, submissionId) {
      assert.equal(userId, account);
      assert.equal(submissionId, id);
      storageReads++;
      return { ok: true, bytes: Buffer.from("test") };
    },
  },
  "@/lib/trialMod": {
    trialModSubmissions: () => submissions(true),
    trialModStaffClient: () => db,
    scheduleTrialModLogDelivery() {},
  },
  "@/lib/types": { CURRENT_GAME_VERSION: "2.2091" },
});

const call = (action, fields = {}, token) => route.POST(new Request("https://example.invalid/api/admin-mod/v1", {
  method: "POST",
  headers: token ? { Authorization: "Bearer " + token } : {},
  body: JSON.stringify({ action, ...fields }),
}));
const code = sessions.createPairCode(access, Date.now() / 1000 + 300, challenge);
assert.equal((await call("queue")).status, 401);
assert.equal((await call("replay", { id })).status, 401);
assert.equal((await call("reject", { id, reason: "Test" }, access)).status, 401);
assert.equal((await call("pair", { code, verifier: "b".repeat(64) })).status, 401);
assert.equal((await call("queue", {}, code)).status, 401);
assert.equal(submissionsReads, 0);
assert.equal(storageReads, 0);
console.log("ok - unauthenticated, raw Supabase token, and mismatched approvals cannot use the API");

for (const allowed of ["admin", "mod", "trial_mod"]) {
  role = allowed;
  const response = await call("pair", { code, verifier });
  assert.equal(response.status, 200);
  const grant = await response.json();
  assert.equal(grant.user, account);
  assert.notEqual(grant.token, access);
  assert.equal((await (await call("access", {}, grant.token)).json()).role, allowed);
  const queue = await (await call("queue", {}, grant.token)).json();
  assert.equal(queue.rows[0].id, id);
  const replay = await call("replay", { id }, grant.token);
  assert.equal(replay.headers.get("cache-control"), "no-store");
  assert.equal(await replay.text(), "test");
  assert.equal((await call("replay", { id: "../other", path: "untrusted" }, grant.token)).status, 400);
  const readCount = submissionsReads;
  const fileCount = storageReads;
  role = "";
  for (const action of ["access", "queue", "remaining", "replay", "reject", "publish", "prepare", "commit", "finish"]) {
    assert.equal((await call(action, { id, ids: [id] }, grant.token)).status, 401, action);
  }
  assert.equal(submissionsReads, readCount);
  assert.equal(storageReads, fileCount);
  assert.equal((await call("pair", { code, verifier })).status, 401);
}
assert.equal(trialReads, 2);
console.log("ok - all staff roles can review, and revocation immediately blocks every protected action");

role = "mod";
const { token } = await (await call("pair", { code, verifier })).json();
status = "processing";
owner = id;
assert.equal((await call("publish", { id }, token)).status, 409);
assert.equal((await call("replay", { id }, token)).status, 409);
status = "gone";
sentHistory = true;
assert.equal((await (await call("publish", { id }, token)).json()).finished, true);
sentHistory = false;
assert.equal((await call("publish", { id }, token)).status, 409);
valid = false;
assert.equal((await call("replay", { id }, token)).status, 401);
console.log("ok - competing claims, missing records and retry after confirmed publication");

// The browser route must require the existing website session and an explicit
// approval from the same origin before returning any device-bound grant.
let browserStaff = null;
const browser = compile("src/app/admin/mod-pair/route.ts", {
  "next/server": { NextResponse: { redirect: (url) => Response.redirect(url, 307) } },
  "@/lib/admin": { getCurrentStaff: async () => browserStaff },
  "@/lib/modSession": sessions,
  "@/lib/site": { site: { url: "https://example.invalid" } },
  "@/lib/supabase/server": {
    createClient: async () => ({
      auth: {
        getUser: async () => ({ data: { user: { id: account } } }),
        getSession: async () => ({ data: { session: { access_token: access, expires_at: Date.now() / 1000 + 300 } } }),
      },
    }),
  },
});
const pairUrl = new URL("https://example.invalid/admin/mod-pair?device=" + challenge);
function browserApproval(origin, nextUrl = pairUrl, fetchSite = "same-origin") {
  const request = new Request(pairUrl, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": fetchSite },
    body: new URLSearchParams({ device: challenge }),
  });
  return Object.assign(request, { nextUrl });
}
assert.equal((await browser.GET({ nextUrl: pairUrl })).status, 403);
assert.equal((await browser.POST(browserApproval(pairUrl.origin))).status, 403);
browserStaff = { id: account, role: "trial_mod" };
assert.equal((await browser.POST(browserApproval("https://other.invalid"))).status, 403);
const review = await browser.GET({ nextUrl: pairUrl });
assert.match(await review.text(), /Approve this mod/);
assert.equal(review.headers.get("referrer-policy"), "same-origin");
assert.equal((await browser.POST(browserApproval("null"))).status, 403);
assert.equal((await browser.POST(browserApproval(pairUrl.origin, pairUrl, "cross-site"))).status, 403);
const proxyUrl = new URL("http://internal-proxy:3000/admin/mod-pair");
const approval = await browser.POST(browserApproval(pairUrl.origin, proxyUrl));
assert.equal(approval.status, 200);
const html = await approval.text();
assert.equal(approval.headers.get("cache-control"), "no-store");
assert.match(approval.headers.get("content-security-policy"), /frame-ancestors 'none'/);
assert.ok(!html.includes(access));
const copiedCode = html.match(/readonly>([a-zA-Z0-9_-]+)<\/textarea>/)[1];
valid = true;
assert.equal((await call("pair", { code: copiedCode, verifier })).status, 200);
assert.match(html, /readonly>[a-zA-Z0-9_-]+<\/textarea>/);
console.log("ok - browser approval denies ordinary accounts and cross-site requests");

const authorized = await (await call("pair", { code: copiedCode, verifier })).json();
status = "pending";
owner = account;
assert.equal((await call("reject", { id, reason: "x" }, authorized.token)).status, 400);
assert.equal((await call("reject", { id, reason: "Sample playback desynced" }, authorized.token)).status, 200);
assert.equal(rpcCalls.at(-1).method, "reject_submission");
assert.equal(rpcCalls.at(-1).args.p_reason, "Sample playback desynced");
assert.deepEqual(cleaned, ["sample/replay"]);
assert.deepEqual(notified, ["sample-notification"]);

status = "pending";
const preparing = await call("prepare", { ids: [id] }, authorized.token);
assert.equal(preparing.status, 200);
assert.deepEqual((await preparing.json()).results, [{ id, ok: true, stage: "uploading" }]);
assert.equal(status, "processing");
const claims = rpcCalls.length;
assert.equal((await call("prepare", { ids: [id] }, authorized.token)).status, 200);
assert.equal(rpcCalls.length, claims);
const committed = await call("commit", { ids: [id] }, authorized.token);
assert.equal(committed.status, 200);
assert.equal((await committed.json()).results[0].state, "catalog_committed");
const finished = await call("finish", { ids: [id] }, authorized.token);
assert.equal(finished.status, 200);
assert.equal((await finished.json()).results[0].finished, true);
status = "gone";
sentHistory = true;
assert.equal((await (await call("finish", { ids: [id] }, authorized.token)).json()).results[0].finished, true);
status = "processing";
sentHistory = false;
owner = id;
assert.deepEqual((await (await call("commit", { ids: [id] }, authorized.token)).json()).blocked, [id]);
assert.equal((await call("prepare", { ids: [id, id] }, authorized.token)).status, 400);
console.log("ok - sample rejection and grouped publishing, including duplicate requests and conflicting reviewers");
