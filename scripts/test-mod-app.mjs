// Exercise server gates and rendered navigation with mocked external services.
// Database permissions and real RPC behavior are covered by test-mod.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
const require = createRequire(import.meta.url);
const { jsx } = require('react/jsx-runtime');
let roles = [], signedIn = true, queryError = null, calls = [], id = 'test-user', owner = false;
let configured = true;
const fail = (name) => () => { throw new Error(`Unexpected external call: ${name}`); };
function query(table) {
  const filters = [];
  const q = {
    select() { return q; },
    eq(key, value) { filters.push([key, [value]]); return q; },
    in(key, values) { filters.push([key, values]); return q; },
    limit() { return q; },
    then(resolve) {
      if (table === 'user_roles') {
        const rows = roles.map(role => ({ role, user_id: id }))
          .filter(row => filters.every(([key, values]) => values.includes(row[key])));
        return Promise.resolve({ data: rows, error: queryError }).then(resolve);
      }
      return Promise.resolve({ data: [], count: 0, error: null }).then(resolve);
    },
  };
  return q;
}
const client = {
  from: query,
  rpc: async (name, args) => {
    calls.push({ name, args });
    return { data: name === 'can_manage_staff_roles' ? owner : null, error: null };
  },
};
const server = { createClient: async () => configured ? client : null, getUser: async () => signedIn ? { id } : null };
const missing = new Proxy({}, { get: (_, name) => name === '__esModule' ? true : fail(String(name)) });
function load(file, extra = {}, globals = {}) {
  const source = fs.readFileSync(file, 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  const mocks = {
    './supabase/server': server,
    '@/lib/supabase/server': server,
    '@/lib/supabase/config': { isSupabaseConfigured: true },
    'next/navigation': { notFound: () => { throw new Error('NOT_FOUND'); }, redirect: () => { throw new Error('REDIRECT'); } },
    'next/cache': { revalidatePath: () => {} },
    'next/link': { __esModule: true, default: ({ children, href }) => jsx('a', { href, children }) },
    ...extra,
  };
  const localRequire = (name) => {
    if (name in mocks) return mocks[name];
    if (name === 'react/jsx-runtime' || name.startsWith('node:')) return require(name);
    if (name.startsWith('@/components/')) return new Proxy({}, { get: () => () => null });
    return missing;
  };
  vm.runInNewContext(code, { exports, require: localRequire, console, process, ...globals }, { filename: file });
  return exports;
}
const permissions = load('src/lib/admin.ts');
let checks = 0;
async function check(name, fn) { await fn(); console.log(`ok ${++checks} - ${name}`); }
const loadApp = file => load(file, { '@/lib/admin': permissions });
await check('server permission helpers distinguish user, mod, admin and dual roles', async () => {
  for (const [assigned, staff, admin] of [[[],false,false],[['mod'],true,false],[['admin'],true,true],[['mod','admin'],true,true],[['unknown'],false,false]]) {
    roles = assigned;
    assert.equal(await permissions.canCurrentUserModerate(),staff);
    assert.equal(await permissions.isCurrentUserAdmin(),admin);
  }
});
await check('missing sessions, failed role reads and missing config fail closed', async () => {
  roles = ['mod'];
  signedIn = false; assert.equal(await permissions.canCurrentUserModerate(),false); signedIn = true;
  queryError = new Error('read failed'); assert.equal(await permissions.canCurrentUserModerate(),false); queryError = null;
  configured = false; assert.equal(await permissions.canCurrentUserModerate(),false); configured = true;
});
await check('mods see three tools, trial mods see two, and admins retain all nine', async () => {
  const page = loadApp('src/app/admin/page.tsx').default;
  roles = ['mod'];
  const html = renderToStaticMarkup(await page());
  for (const route of ['submissions','inbox','quality']) assert.ok(html.includes(`href="/admin/${route}"`));
  for (const route of ['users','notices','status','activity','macros','legacy-releases']) assert.ok(!html.includes(`href="/admin/${route}"`));
  roles = ['trial_mod'];
  const trialHtml = renderToStaticMarkup(await page());
  assert.deepEqual([...trialHtml.matchAll(/href="\/admin\/([^"]+)"/g)].map(match => match[1]), ['submissions', 'quality']);
  roles = ['admin'];
  assert.equal((renderToStaticMarkup(await page()).match(/href="\/admin\//g) ?? []).length,9);
});
await check('users cannot open staff routes, and trial mods also cannot open support or admin tools', async () => {
  for (const name of ['submissions','inbox','quality','users','notices','status','activity','macros','legacy-releases']) {
    const page = loadApp(`src/app/admin/${name}/page.tsx`).default;
    roles = [];
    await assert.rejects(page({ searchParams: Promise.resolve({}) }), /NOT_FOUND/);
    if (['users','notices','status','activity','macros','legacy-releases'].includes(name)) {
      roles = ['mod'];
      await assert.rejects(page({ searchParams: Promise.resolve({}) }), /NOT_FOUND/);
    }
    if (!['submissions', 'quality'].includes(name)) {
      roles = ['trial_mod'];
      await assert.rejects(page({ searchParams: Promise.resolve({}) }), /NOT_FOUND/);
    }
  }
});
await check('direct moderation server actions reject ordinary users before side effects', async () => {
  roles = [];
  calls = [];
  const actions = {
    submissions: ['startProcessing','releaseProcessing','finishProcessing','rejectSubmission','getSubmissionDownloadUrl','listSubmissionBans','banSubmissionEmail','unbanSubmissionEmail'],
    publish: ['publishMacro','prepareMacroBatch','commitMacroBatch','finishMacroBatch','getPublishState','checkPublishProgress'],
    submissionEdit: ['updateSubmission'], submissionInspect: ['inspectSubmission'],
    adminTools: ['recordQualityCheck'],
    supportTickets: ['closeSupportTicket','banSupportTicketUser','unbanSupportTicketUser','deleteSupportTicket'],
  };
  for (const [file, names] of Object.entries(actions)) {
    const module = loadApp(`src/lib/actions/${file}.ts`);
    for (const name of names) {
      const result = await module[name]('test-id', {});
      assert.match(result.error, /permission|authorised/i, `${name} must deny access`);
    }
  }
  assert.equal(calls.length,0);
});
await check('direct admin actions still reject a moderator before accessing services', async () => {
  roles = ['mod']; calls = [];
  const actions = {
    adminUsers: ['lookupAdminUser'],
    health: ['runHealthChecks','getTrafficStats','getOperationsSummary','getSiteStats'],
    legalNotice: ['previewNotice','sendTestNotice','prepareNotice','sendNextBatch','runStatus'],
  };
  for (const [file,names] of Object.entries(actions)) {
    const module = loadApp(`src/lib/actions/${file}.ts`);
    for (const name of names) assert.match((await module[name]({})).error,/permission|authorised/i, name);
  }
  assert.equal(calls.length,0);
});
await check('a mod can reach review RPCs, and revocation blocks the next action', async () => {
  const actions = loadApp('src/lib/actions/submissions.ts');
  roles = ['mod']; calls = [];
  assert.equal((await actions.startProcessing('test-id')).ok,true);
  assert.equal(calls[0].name,'start_processing');
  roles = [];
  assert.equal((await actions.startProcessing('test-id')).ok,false);
  assert.equal(calls.length,1);
});
await check('only the owner can change roles and both UI confirmations are required by the action', async () => {
  const { updateStaffRole } = load('src/lib/actions/adminUsers.ts', {
    '@/lib/staffRoles': load('src/lib/staffRoles.ts'),
  });
  calls = [];
  assert.equal((await updateStaffRole('target', [], 'trial_mod', true, 100)).ok, false);
  owner = true;
  assert.equal((await updateStaffRole('target', [], 'trial_mod', false, 100)).ok, false);
  assert.equal((await updateStaffRole('target', [], 'trial_mod', true, 99)).ok, false);
  assert.equal((await updateStaffRole('target', [], 'unrecognized', true, 100)).ok, false);
  assert.equal(calls.filter(call => call.name === 'set_staff_role').length, 0);
  assert.equal((await updateStaffRole('target', [], 'trial_mod', true, 100)).ok, true);
  assert.equal(calls.at(-1).args.p_role, 'trial_mod');
  owner = false;
});
await check('quality checks reject legacy catalog URLs and send verified metadata to the trial writer', async () => {
  const current = 'https://example.test/current';
  const legacy = 'https://example.test/legacy';
  const writes = [];
  const tools = load('src/lib/actions/adminTools.ts', {
    '@/lib/admin': permissions,
    '@/lib/macros': { getAllLevels: (archived) => [{
      name: 'Test', levelId: 123,
      macros: [{ downloadLink: archived ? legacy : current, recorder: 'Silicate', author: 'Tester' }],
    }] },
    '@/lib/trialMod': {
      recordTrialModQualityCheck: async (actorId, args) => { writes.push({ actorId, args }); return { error: null }; },
      scheduleTrialModLogDelivery: () => {},
    },
  });
  roles = ['trial_mod'];
  assert.equal((await tools.recordQualityCheck(legacy, 'good', '')).ok, false);
  assert.equal(writes.length, 0);
  assert.equal((await tools.recordQualityCheck(current, 'good', '')).ok, true);
  assert.equal(writes[0].args.p_download_url, current);
  assert.equal(writes[0].args.p_level_id, '123');
});
await check('Discord drops old view events, pings ChesszDC for moderation results and retries failures', async () => {
  const messages = [];
  const deleted = [];
  let success = false;
  const job = { id: 'event-id', lease_id: 'lease-id', actor_username: 'test_trial', actor_id: 'trial',
    created_at: '2026-11-26T14:00:00Z', action: 'rejected', target_id: 'submission-id', level_name: 'Test', detail: 'Reason' };
  const viewJob = { ...job, id: 'view-id', action: 'review_queue_viewed' };
  const service = {
    rpc: async () => ({ data: deleted.length === 0 ? [viewJob] : deleted.length === 1 ? [job] : [], error: null }),
    from: () => ({
      delete: () => ({
        eq: (key, value) => ({ eq: (leaseKey, leaseValue) => {
          deleted.push([key, value, leaseKey, leaseValue]);
          return { error: null };
        } }),
      }),
    }),
  };
  const logs = load('src/lib/trialMod.ts', {
    'server-only': {},
    '@supabase/supabase-js': { createClient: () => service },
    '@/lib/supabase/config': { SUPABASE_URL: 'https://example.test' },
  }, {
    process: { env: { SUPABASE_SECRET_KEY: 'mock', TMOD_LOG_WEBHOOK: 'https://discord.com/api/webhooks/123/mock' } },
    URL, AbortSignal,
    fetch: async (url, options) => {
      assert.equal(url.searchParams.get('wait'), 'true');
      messages.push(JSON.parse(options.body));
      return { ok: success };
    },
  });
  assert.equal((await logs.drainTrialModLogs()).failed, true);
  assert.deepEqual(deleted, [['id', 'view-id', 'lease_id', 'lease-id']]);
  assert.equal(messages.length, 1);
  success = true;
  assert.equal((await logs.drainTrialModLogs()).sent, 1);
  assert.deepEqual(deleted[1], ['id', 'event-id', 'lease_id', 'lease-id']);
  for (const message of messages) {
    assert.equal(message.content, '<@1488686761264549939>');
    assert.equal(message.embeds[0].title, 'Trial Mod · Submission denied');
    assert.deepEqual(message.allowed_mentions, { parse: [], users: ['1488686761264549939'] });
    assert.match(message.embeds[0].description, /test_trial.*\n.*Test.*\n.*submission-id.*\nReason/);
  }
});
await check('public upload approvals are short-lived, device-bound and separate from staff access', async () => {
  const authorize = [];
  const sessions = load('src/lib/modSession.ts', {
    '@supabase/supabase-js': { createClient: (_url, key, options) => {
      assert.equal(key, 'publishable');
      assert.equal(options.global.headers.Authorization, 'Bearer signed-user-access');
      return { auth: { getUser: async access => {
        authorize.push(access);
        return { data: { user: { id: 'public-user' } }, error: null };
      } } };
    } },
    '@/lib/supabase/config': {
      isSupabaseConfigured: true, SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'publishable',
    },
  }, { Buffer, process: { env: { SUPABASE_SECRET_KEY: 'test-secret' } } });
  const verifier = 'a'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const code = sessions.createPublicUploadCode('signed-user-access', expiresAt, challenge);
  const request = (value, proof = verifier) => new Request('https://example.test/api/submissions', {
    headers: { authorization: 'Bearer ' + value, 'x-gdmacros-verifier': proof },
  });
  assert.equal((await sessions.authorizePublicUpload(request(code))).user.id, 'public-user');
  assert.equal(await sessions.authorizePublicUpload(request(code, 'b'.repeat(64))), null);
  assert.equal(await sessions.authorizePublicUpload(request('x' + code.slice(1))), null);
  const expired = sessions.createPublicUploadCode('signed-user-access', expiresAt - 7200, challenge);
  assert.equal(await sessions.authorizePublicUpload(request(expired)), null);
  const staffCode = sessions.createPairCode('signed-user-access', expiresAt, challenge);
  assert.equal(await sessions.authorizePublicUpload(request(staffCode)), null);
  assert.equal(await sessions.authorizeMod(request(code)), null);
  assert.equal(await sessions.exchangePairCode(code, verifier), null);
  assert.deepEqual(authorize, ['signed-user-access']);
});

await check('mod uploads use authoritative level and replay data and clean storage after a failed queue write', async () => {
  const effects = [];
  let embeddedLevel = 123;
  let queueFails = false;
  let queued = null;
  let prior = false;
  let collision = false;
  const db = {
    from: table => {
      assert.ok(['profiles', 'submissions', 'published_submissions'].includes(table));
      const filters = new Map();
      const query = {
        select: () => query,
        eq: (column, value) => { filters.set(column, value); return query; },
        order: () => query,
        limit: async () => ({ data: prior ? [{ id: 'legacy-id' }] : [] }),
        maybeSingle: async () => ({ data: table === 'profiles' ? { id } :
          table === 'submissions' && filters.get('id') === queued ? { id: queued } : null }),
      };
      return query;
    },
    rpc: async (method, args) => {
      effects.push(method);
      assert.equal(args.p_level_id, '123');
      assert.equal(args.p_level_name, 'Verified level');
      assert.equal(args.p_level_creator, 'Verified creator');
      assert.equal(args.p_fps, 240);
      assert.equal(args.p_macro_author, 'Player credit');
      if (!queueFails) queued = args.p_id;
      return { data: queueFails ? null : queued, error: queueFails ? { message: 'Test failure' } : null };
    },
  };
  const submit = load('src/app/api/submissions/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/modSession': { authorizePublicUpload: async request =>
      request.headers.get('authorization') === 'Bearer approved' ? { db, user: { id } } : null },
    '@/lib/supabase/server': { createClient: fail('cookie-based fallback'), getUser: fail('cookie-based fallback') },
    '@/lib/supabase/storage-admin': {
      isStorageAdminConfigured: true,
      putSubmissionObject: async () => {
        effects.push('save');
        return collision ? { ok: false, conflict: true } : { ok: true };
      },
      downloadSubmissionObject: async () => {
        effects.push('read legacy file');
        return { ok: true, bytes: Buffer.from('test fixture') };
      },
      deleteSubmissionObject: async () => { effects.push('remove'); return { ok: true }; },
    },
    '@/lib/types': { CURRENT_GAME_VERSION: '2.2091' },
    '@/lib/replay': { checkReplay: () => ({ ok: true }) },
    '@/lib/gdr2': { readGdr2Metadata: () => ({ levelId: embeddedLevel, framerate: 240 }) },
    '@/lib/rateLimit': { rateLimit: () => ({ ok: true }) },
    '@/lib/gdbrowser': { lookupLevel: async levelId => {
      effects.push('lookup');
      assert.equal(levelId, '123');
      return { ok: true, data: { levelId, name: 'Verified level', creator: 'Verified creator' } };
    } },
    '@/lib/submissions': {
      MAX_FILE_BYTES: 2097152, isClean: errors => Object.keys(errors).length === 0,
      validateFile: file => file ? null : 'Choose a replay.',
      validateSubmission: fields => fields.fps === '240' ? {} : { fps: 'Enter the recording FPS.' },
      normaliseSubmission: fields => ({ ...fields, fps: Number(fields.fps) }),
      submissionErrorMessage: () => 'Could not queue replay.',
    },
  }, { File, Uint8Array, Buffer, console: { error() {} } });
  const upload = (authorization = 'Bearer approved', levelId = '123') => {
    const form = new FormData();
    for (const [field, value] of Object.entries({
      levelId, gameVersion: '2.2091', recorder: 'Eclipse', macroAuthor: 'Player credit',
      levelName: 'Untrusted name', levelCreator: 'Untrusted creator',
    })) form.set(field, value);
    form.set('file', new File(['test fixture'], 'replay.gdr2'));
    return submit.POST(new Request('https://example.test/api/submissions', {
      method: 'POST', headers: { authorization }, body: form,
    }));
  };
  assert.equal((await upload('Bearer expired')).status, 401);
  assert.equal((await upload('Bearer approved', 'bad123')).status, 400);
  assert.deepEqual(effects.splice(0), []);
  embeddedLevel = 456;
  const mismatch = await upload();
  assert.equal(mismatch.status, 400);
  assert.match((await mismatch.json()).fields.levelId, /456/);
  assert.deepEqual(effects.splice(0), ['lookup']);
  embeddedLevel = 123;
  const receipt = await upload();
  assert.equal(receipt.status, 201);
  assert.deepEqual(await receipt.json(), { id: queued, status: 'pending' });
  assert.deepEqual(effects.splice(0), ['lookup', 'save', 'create_submission']);
  assert.equal((await upload()).status, 409);
  assert.deepEqual(effects.splice(0), ['lookup']);
  queued = null;
  prior = true;
  assert.equal((await upload()).status, 409);
  assert.deepEqual(effects.splice(0), ['lookup', 'read legacy file']);
  prior = false;
  collision = true;
  assert.equal((await upload()).status, 409);
  assert.deepEqual(effects.splice(0), ['lookup', 'save']);
  collision = false;
  queueFails = true;
  assert.equal((await upload()).status, 400);
  assert.deepEqual(effects, ['lookup', 'save', 'create_submission', 'remove']);
});

await check('staff can find pending or processing entries by name or submission ID', async () => {
  const criteria = [];
  const query = {
    select: () => query,
    order: () => query,
    eq: (field, value) => { criteria.push(['eq', field, value]); return query; },
    ilike: (field, value) => { criteria.push(['ilike', field, value]); return query; },
    then: resolve => resolve({ data: [] }),
  };
  const page = load('src/app/admin/submissions/page.tsx', {
    '@/lib/admin': { getCurrentStaff: async () => ({ role: 'admin' }) },
    '@/lib/supabase/server': { ...server, createClient: async () => ({ from: () => query }) },
    '@/lib/actions/submissions': { listSubmissionBans: async () => null },
  }).default;
  const render = async params => page({ searchParams: Promise.resolve(params) });
  await render({ q: ' NIWA ' });
  assert.deepEqual(criteria.splice(0), [['ilike', 'level_name', '%NIWA%']]);
  const receipt = '12345678-1234-8234-8234-123456789abc';
  await render({ q: receipt });
  assert.deepEqual(criteria.splice(0), [['eq', 'id', receipt]]);
  await render({ status: 'processing', q: 'A_100%' });
  assert.deepEqual(criteria, [['eq', 'status', 'processing'], ['ilike', 'level_name', '%A\\_100\\%%']]);
});

await check('a regular website account can approve a public connection and only its game retrieves it', async () => {
  const { NextRequest, NextResponse } = require('next/server');
  const site = 'https://www.gdmacros.com';
  const user = { id: 'public-user', email: 'person@example.test', email_confirmed_at: '2026-01-01' };
  const now = Date.now();
  let time = now;
  const clock = class extends Date { static now() { return time; } };
  const sessions = load('src/lib/modSession.ts', {
    '@supabase/supabase-js': { createClient: () => ({ auth: { getUser: async access => {
      assert.equal(access, 'user-access');
      return { data: { user }, error: null };
    } } }) },
    '@/lib/supabase/config': {
      isSupabaseConfigured: true, SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'public',
    },
  }, { Buffer, Date: clock, process: { env: { SUPABASE_SECRET_KEY: 'test-secret' } } });

  let signedIn = false;
  let profile = false;
  let storageFails = false;
  let reads = 0;
  let writes = 0;
  const approvals = new Map();
  const storage = {
    readPublicModApproval: async id => { reads++; return approvals.get(id) ?? null; },
    savePublicModApproval: async (id, code) => {
      writes++;
      if (storageFails) return false;
      if (!approvals.has(id)) approvals.set(id, code);
      return true;
    },
  };
  const mocks = {
    '@/lib/modSession': sessions,
    '@/lib/rateLimit': { rateLimit: () => ({ ok: true }) },
    '@/lib/supabase/storage-admin': storage,
    '@/lib/site': { site: { url: site } },
    '@/lib/publicModDevice': { createDeviceApproval: async (id, email, username, challenge) => {
      assert.equal(id, user.id);
      assert.equal(email, user.email);
      assert.equal(username, 'Player');
      return { code: sessions.createPublicUploadCode('user-access', Math.floor(now / 1000) + 3600, challenge),
        connection: sessions.createPublicDeviceToken('device-refresh', challenge), username, seconds: 1800 };
    } },
    '@/lib/supabase/server': { createClient: async () => ({
      auth: {
        getUser: async () => ({ data: { user: signedIn ? user : null }, error: null }),
        getSession: async () => ({
          data: { session: { user, access_token: 'user-access', expires_at: Math.floor(now / 1000) + 3600 } },
        }),
      },
      from: table => {
        assert.equal(table, 'profiles');
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({
          data: profile ? { id: user.id, username: 'Player' } : null, error: null,
        }) }) }) };
      },
    }) },
    'next/server': { NextResponse },
  };
  const connectApi = load('src/app/api/public-mod/connect/route.ts', mocks, { Response });
  const pairing = load('src/app/submit/mod-connect/route.ts', mocks, { Date: clock, URLSearchParams });
  const verifier = 'a'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const game = body => connectApi.POST(new Request(site + '/api/public-mod/connect', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const issued = await game({ challenge, remember: true });
  assert.equal(issued.status, 201);
  const { ticket, expiresIn } = await issued.json();
  assert.equal(expiresIn, 600);
  assert.equal((await game({ ticket, verifier: 'b'.repeat(64) })).status, 403);
  assert.equal(reads, 0);
  assert.equal((await game({ ticket, verifier })).status, 202);

  const url = site + '/submit/mod-connect?ticket=' + ticket;
  const privateCookie = sessions.publicConnectCookie + '=' + ticket;
  const browse = () => pairing.GET(new NextRequest(url));
  const approve = (origin = site, cookie = privateCookie) => pairing.POST(new NextRequest(url, {
    method: 'POST',
    headers: { origin, cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ticket }),
  }));
  const login = await browse();
  assert.match(login.headers.get('location'), /^\/login\?next=/);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/i);
  signedIn = true;
  assert.equal((await browse()).headers.get('location'), '/welcome');
  assert.equal((await approve()).headers.get('location'), '/welcome');

  profile = true;
  const page = await browse();
  const prompt = await page.text();
  assert.match(prompt, /Connect to Geometry Dash/);
  assert.doesNotMatch(prompt, /textarea|clipboard/);
  assert.equal((await approve('https://unrelated.example')).status, 403);
  assert.equal((await approve(site, '')).status, 303);
  assert.equal(writes, 0);
  storageFails = true;
  assert.equal((await approve()).status, 503);
  assert.equal((await game({ ticket, verifier })).status, 202);
  storageFails = false;
  const approved = await approve();
  assert.equal(approved.status, 200);
  assert.match(await approved.text(), /Return to Geometry Dash/);
  assert.match(approved.headers.get('set-cookie'), /Max-Age=0/i);
  const retrieved = await game({ ticket, verifier });
  assert.equal(retrieved.status, 200);
  assert.equal(retrieved.headers.get('cache-control'), 'no-store');
  const { code, connection, username } = await retrieved.json();
  assert.equal(username, 'Player');
  const device = (proof = verifier) => new Request(site + '/api/public-mod/account', {
    headers: { authorization: 'Bearer ' + connection, 'x-gdmacros-verifier': proof },
  });
  assert.equal(sessions.readPublicDeviceToken(device()).refreshToken, 'device-refresh');
  assert.equal(sessions.readPublicDeviceToken(device('c'.repeat(64))), null);
  assert.equal(await sessions.authorizePublicUpload(device()), null);
  assert.equal((await sessions.authorizePublicUpload(new Request(site + '/api/submissions', {
    headers: { authorization: 'Bearer ' + code, 'x-gdmacros-verifier': verifier },
  }))).user.id, user.id);
  assert.equal(await sessions.exchangePairCode(code, verifier), null);

  const another = await (await game({ challenge })).json();
  assert.notEqual(another.ticket, ticket);
  assert.equal((await game({ ticket: another.ticket, verifier })).status, 202);
  time += 601_000;
  assert.equal((await game({ ticket, verifier })).status, 410);
  assert.equal((await browse()).status, 410);
});

await check('a saved public device reconnects and reads only the signed-in user’s submission history', async () => {
  const site = 'https://www.gdmacros.com';
  const user = { id: 'public-user' };
  const makeSession = refresh_token => ({
    user, access_token: 'device-access', refresh_token, expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  const fixtures = {
    profiles: [{ id: user.id, username: 'Player' }],
    submissions: [
      { id: 'pending', submitted_by: user.id, level_id: '123', level_name: 'Own level', recorder: 'Eclipse', status: 'pending' },
      { id: 'other', submitted_by: 'other-user', level_id: '999', level_name: 'Other level', recorder: 'Eclipse', status: 'processing' },
    ],
    published_submissions: [
      { submission_id: 'accepted', user_id: user.id, level_id: '456', level_name: 'Published level', recorder: 'Mega Hack' },
      { submission_id: 'other', user_id: 'other-user', level_id: '999', level_name: 'Other level', recorder: 'Eclipse' },
    ],
  };
  let refreshes = 0;
  let disconnected = false;
  const db = {
    auth: { getUser: async access => {
      assert.equal(access, 'device-access');
      return { data: { user }, error: null };
    } },
    from: table => {
      let rows = fixtures[table];
      const query = {
        select: () => query,
        eq: (field, value) => { rows = rows.filter(row => row[field] === value); return query; },
        order: () => query,
        limit: async count => ({ data: rows.slice(0, count) }),
        maybeSingle: async () => ({ data: rows[0] }),
      };
      return query;
    },
  };
  const services = {
    '@supabase/supabase-js': { createClient: (_url, key, options) => {
      if (key === 'secret') return { auth: { admin: {
        generateLink: async input => {
          assert.deepEqual({ ...input }, { type: 'magiclink', email: 'player@example.test' });
          return { data: { user, properties: { hashed_token: 'hash' } } };
        },
        signOut: async (access, scope) => {
          assert.equal(access, 'device-access');
          assert.equal(scope, 'local');
          disconnected = true;
          return {};
        },
      } } };
      if (options.global) {
        assert.equal(options.global.headers.Authorization, 'Bearer device-access');
        return db;
      }
      return { auth: {
        verifyOtp: async input => {
          assert.equal(input.token_hash, 'hash');
          return { data: { session: makeSession('refresh-1') } };
        },
        refreshSession: async input => {
          refreshes++;
          if (disconnected) return { error: { code: 'session_not_found' } };
          assert.match(input.refresh_token, /^refresh-[12]$/);
          return { data: { session: makeSession('refresh-2') } };
        },
      } };
    } },
    '@/lib/supabase/config': {
      isSupabaseConfigured: true, SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'public',
    },
  };
  const globals = { Buffer, Response, URL, process: { env: { SUPABASE_SECRET_KEY: 'secret' } } };
  const sessions = load('src/lib/modSession.ts', services, globals);
  const devices = load('src/lib/publicModDevice.ts', { ...services, '@/lib/modSession': sessions }, globals);
  const api = load('src/app/api/public-mod/account/route.ts', {
    ...services, '@/lib/modSession': sessions, '@/lib/publicModDevice': devices,
    '@/lib/rateLimit': { rateLimit: () => ({ ok: true }) },
  }, globals);
  const verifier = 'a'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const approval = await devices.createDeviceApproval(user.id, 'player@example.test', 'Player', challenge);
  const request = (token, proof = verifier, query = '') => new Request(site + '/api/public-mod/account' + query, {
    headers: { authorization: 'Bearer ' + token, 'x-gdmacros-verifier': proof },
  });
  assert.equal((await api.POST(request(approval.connection, 'c'.repeat(64)))).status, 401);
  assert.equal(refreshes, 0);
  const renewed = await (await api.POST(request(approval.connection))).json();
  assert.equal(renewed.username, 'Player');
  assert.equal(sessions.readPublicDeviceToken(request(renewed.connection)).refreshToken, 'refresh-2');
  const history = await (await api.GET(request(renewed.code))).json();
  assert.deepEqual(history.submissions.map(row => [row.id, row.status]), [['123', 'pending'], ['456', 'published']]);
  assert.equal((await api.GET(request(renewed.connection))).status, 401);
  assert.equal((await api.POST(request(renewed.connection, verifier, '?action=disconnect'))).status, 200);
  assert.equal((await api.POST(request(renewed.connection))).status, 401);
});

console.log(`${checks} application permission scenarios passed`);
