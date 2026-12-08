import "server-only";

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL, isSupabaseConfigured } from "@/lib/supabase/config";

export const DEVICE_HASH = /^[a-f0-9]{64}$/;
export const modSessionConfigured = isSupabaseConfigured && Boolean(process.env.SUPABASE_SECRET_KEY);
const options = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

type Grant = { access: string; until: number; challenge?: string; remember?: boolean };
type Purpose = "pair" | "session" | "public-upload" | "public-connect" | "public-device";

function key(purpose: string) {
  return createHmac("sha256", process.env.SUPABASE_SECRET_KEY ?? "")
    .update("gdmacros.admin-mod.v1:" + purpose)
    .digest();
}

function seal(grant: Grant, purpose: Purpose) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(purpose), nonce);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(grant), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString("base64url");
}

function open(value: string, purpose: Purpose): Grant | null {
  if (!modSessionConfigured || !/^[a-zA-Z0-9_-]{40,6000}$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(purpose), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")) as Grant;
    return typeof data.access === "string" && Number.isFinite(data.until) && data.until > Date.now() ? data : null;
  } catch {
    return null;
  }
}

export function createPairCode(access: string, expiresAt: number, challenge: string) {
  return seal({ access, challenge, until: Math.min(expiresAt * 1000, Date.now() + 5 * 60_000) }, "pair");
}

export const publicConnectSeconds = 600;
export const publicConnectCookie = "gdm-public-connect";

export function createPublicConnectTicket(challenge: string, remember = false) {
  return seal({ access: challenge, remember, until: Date.now() + publicConnectSeconds * 1000 }, "public-connect");
}

export function readPublicConnectTicket(ticket: string) {
  const grant = open(ticket, "public-connect");
  return grant && DEVICE_HASH.test(grant.access) ? { challenge: grant.access, until: grant.until, remember: grant.remember === true } : null;
}

export function publicConnectPath(ticket: string) {
  return readPublicConnectTicket(ticket) ? "/submit/mod-connect?ticket=" + ticket : null;
}

export function createPublicUploadCode(access: string, expiresAt: number, challenge: string, minutes = 5) {
  return seal({ access, challenge, until: Math.min(expiresAt * 1000, Date.now() + minutes * 60_000) }, "public-upload");
}

export function createPublicDeviceToken(refreshToken: string, challenge: string) {
  return seal({ access: refreshToken, challenge, until: Date.now() + 366 * 24 * 60 * 60_000 }, "public-device");
}

export function readPublicDeviceToken(request: Request) {
  const value = request.headers.get("authorization") ?? "";
  const verifier = request.headers.get("x-gdmacros-verifier") ?? "";
  if (!value.startsWith("Bearer ") || !DEVICE_HASH.test(verifier)) return null;
  const grant = open(value.slice(7), "public-device");
  const challenge = createHash("sha256").update(verifier).digest("hex");
  return grant?.challenge === challenge ? { refreshToken: grant.access, challenge } : null;
}

export async function authorizePublicUpload(request: Request) {
  const value = request.headers.get("authorization") ?? "";
  const verifier = request.headers.get("x-gdmacros-verifier") ?? "";
  if (!value.startsWith("Bearer ") || !DEVICE_HASH.test(verifier)) return null;
  const grant = open(value.slice(7), "public-upload");
  if (!grant || grant.challenge !== createHash("sha256").update(verifier).digest("hex")) return null;
  const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: options,
    global: { headers: { Authorization: "Bearer " + grant.access } },
  });
  const { data: { user }, error } = await db.auth.getUser(grant.access);
  return !error && user ? { db, user } : null;
}

export async function exchangePairCode(code: string, verifier: string) {
  if (!DEVICE_HASH.test(verifier)) return null;
  const grant = open(code, "pair");
  if (!grant || grant.challenge !== createHash("sha256").update(verifier).digest("hex")) return null;
  const staff = await resolveStaff(grant.access);
  if (!staff) return null;
  // This remains bounded by the lifetime of the underlying Supabase access token.
  return { token: seal({ access: grant.access, until: Date.now() + 60 * 60_000 }, "session"), user: staff.id };
}

async function resolveStaff(access: string) {
  const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: options,
    global: { headers: { Authorization: "Bearer " + access } },
  });
  const { data: { user }, error } = await db.auth.getUser(access);
  if (error || !user) return null;
  const { data, error: roleError } = await db.from("user_roles").select("role")
    .eq("user_id", user.id).in("role", ["admin", "mod", "trial_mod"]);
  const role = (["admin", "mod", "trial_mod"] as const).find((candidate) => data?.some((grant) => grant.role === candidate));
  return !roleError && role ? { db, id: user.id, role } : null;
}

export async function authorizeMod(request: Request) {
  const value = request.headers.get("authorization") ?? "";
  const grant = value.startsWith("Bearer ") ? open(value.slice(7), "session") : null;
  return grant ? resolveStaff(grant.access) : null;
}

export async function wasPublished(ids: string[]) {
  const db = createClient(SUPABASE_URL, process.env.SUPABASE_SECRET_KEY!, { auth: options });
  const { data, error } = await db.from("published_submissions").select("submission_id").in("submission_id", ids);
  if (error) throw new Error("Publication history is unavailable.");
  return new Set(data.map((row) => row.submission_id as string));
}
