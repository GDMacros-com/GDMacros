import "server-only";
import { createClient, type Session } from "@supabase/supabase-js";
import { createPublicDeviceToken, createPublicUploadCode } from "@/lib/modSession";
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/supabase/config";

const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

function userClient() {
  return createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth });
}

function adminClient() {
  return createClient(SUPABASE_URL, process.env.SUPABASE_SECRET_KEY!, { auth });
}

export function deviceApproval(session: Session, username: string, challenge: string) {
  if (!session.expires_at || !session.refresh_token) throw new Error("Missing device session");
  const seconds = Math.max(0, Math.min(1800, session.expires_at - Math.floor(Date.now() / 1000)));
  return {
    code: createPublicUploadCode(session.access_token, session.expires_at, challenge, 30),
    connection: createPublicDeviceToken(session.refresh_token, challenge),
    username,
    seconds,
  };
}

export async function createDeviceApproval(userId: string, email: string, username: string, challenge: string) {
  // The caller already authenticated and approved with a verified browser account.
  // Exchange a server-only magic link to create an independent game session.
  // Sharing the browser's refresh token would sign users out on token rotation.
  const link = await adminClient().auth.admin.generateLink({ type: "magiclink", email });
  if (link.error || link.data.user.id !== userId) throw new Error("Could not start device session");
  const verified = await userClient().auth.verifyOtp({
    token_hash: link.data.properties.hashed_token,
    type: "email",
  });
  const session = verified.data.session;
  if (verified.error || !session || session.user.id !== userId) throw new Error("Could not verify device session");
  return deviceApproval(session, username, challenge);
}

export async function refreshDevice(refreshToken: string) {
  return userClient().auth.refreshSession({ refresh_token: refreshToken });
}

export async function revokeDevice(accessToken: string) {
  return adminClient().auth.admin.signOut(accessToken, "local");
}
