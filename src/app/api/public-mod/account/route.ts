import { authorizePublicUpload, modSessionConfigured, readPublicDeviceToken } from "@/lib/modSession";
import { deviceApproval, refreshDevice, revokeDevice } from "@/lib/publicModDevice";
import { rateLimit } from "@/lib/rateLimit";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/supabase/config";

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (!modSessionConfigured) return reply({ error: "Account connection is unavailable." }, 503);
  const grant = readPublicDeviceToken(request);
  if (!grant) return reply({ error: "Reconnect your GD Macros account." }, 401);
  if (!rateLimit("mod-device:" + grant.challenge, 12, 60_000).ok) return reply({ error: "Try again in a minute." }, 429);
  const { data, error } = await refreshDevice(grant.refreshToken);
  if (error || !data.session) {
    const revoked = error?.code && ["refresh_token_not_found", "refresh_token_already_used",
      "session_not_found", "user_not_found", "session_expired", "user_banned"].includes(error.code);
    return revoked ? reply({ error: "Reconnect your GD Macros account." }, 401) :
      reply({ error: "Could not check the account. Try again." }, 503);
  }
  if (new URL(request.url).searchParams.get("action") === "disconnect") {
    const result = await revokeDevice(data.session.access_token);
    return result.error ? reply({ error: "Could not sign out. Try again." }, 503) : reply({ signedOut: true });
  }
  const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + data.session.access_token } },
  });
  const profile = await db.from("profiles").select("username").eq("id", data.session.user.id).maybeSingle();
  if (profile.error) return reply({ error: "Could not load your username. Try again." }, 503);
  if (!profile.data) return reply({ error: "Choose a GD Macros username first." }, 403);
  return reply(deviceApproval(data.session, profile.data.username, grant.challenge));
}

export async function GET(request: Request) {
  if (!modSessionConfigured) return reply({ error: "Submission history is unavailable." }, 503);
  const account = await authorizePublicUpload(request);
  if (!account) return reply({ error: "Reconnect your GD Macros account." }, 401);
  if (!rateLimit("mod-history:" + account.user.id, 12, 60_000).ok) {
    return reply({ error: "Try again in a minute." }, 429);
  }
  const [active, published] = await Promise.all([
    account.db.from("submissions").select("id,level_id,level_name,recorder,status,created_at")
      .eq("submitted_by", account.user.id).order("created_at", { ascending: false }).limit(100),
    account.db.from("published_submissions").select("submission_id,level_id,level_name,recorder,published_at")
      .eq("user_id", account.user.id).order("published_at", { ascending: false }).limit(100),
  ]);
  if (active.error || published.error) return reply({ error: "Could not load your submissions." }, 503);
  const live = active.data ?? [];
  const known = new Set(live.map(row => row.id));
  const history = live.map(row => ({ level: row.level_name, id: row.level_id, recorder: row.recorder,
    status: row.status, date: row.created_at }));
  for (const row of published.data ?? []) {
    if (!known.has(row.submission_id)) history.push({ level: row.level_name, id: row.level_id, recorder: row.recorder,
      status: "published", date: row.published_at });
  }
  return reply({ submissions: history, more: live.length >= 100 || (published.data?.length ?? 0) >= 100 });
}
