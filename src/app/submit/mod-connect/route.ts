import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createPublicUploadCode, modSessionConfigured, publicConnectCookie, readPublicConnectTicket } from "@/lib/modSession";
import { rateLimit } from "@/lib/rateLimit";
import { createDeviceApproval } from "@/lib/publicModDevice";
import { site } from "@/lib/site";
import { createClient } from "@/lib/supabase/server";
import { savePublicModApproval } from "@/lib/supabase/storage-admin";

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

function page(content: string, status = 200) {
  return new NextResponse(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect GD Macros</title>' +
    '<style>body{background:#12131c;color:#eee;font:18px system-ui;margin:10vh auto;padding:24px;max-width:36rem}' +
    'button{background:#6958cb;color:white;border:0;border-radius:8px;font:inherit;padding:12px 20px;cursor:pointer}' +
    'p{line-height:1.55}small{color:#c6c2d7}code{color:#c4b8ff}</style>' +
    '<main><h1>Connect GD Macros</h1>' + content + "</main></html>",
    { status, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}

function redirectTo(path: string) {
  return new NextResponse(null, { status: 303, headers: { ...headers, Location: path } });
}

function remember(response: NextResponse, value: string, maxAge: number) {
  response.cookies.set(publicConnectCookie, value, {
    maxAge, httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/",
  });
  return response;
}

function expired() {
  return page("<p>This connection request expired. Return to Geometry Dash and tap Submit to start again.</p>", 410);
}

export async function GET(request: NextRequest) {
  if (!modSessionConfigured) return page("<p>Account connection is unavailable right now.</p>", 503);
  const value = request.nextUrl.searchParams.get("ticket") ?? "";
  const ticket = readPublicConnectTicket(value);
  if (!ticket) return expired();
  const client = await createClient();
  if (!client) return page("<p>Account connection is unavailable right now.</p>", 503);
  const { data: { user }, error: authError } = await client.auth.getUser();
  const maxAge = Math.max(0, Math.ceil((ticket.until - Date.now()) / 1000));
  const destination = "/submit/mod-connect?ticket=" + value;
  if (!user) {
    if (authError?.status && authError.status >= 500) return page("<p>We couldn't check your sign-in. Reload this page to try again.</p>", 503);
    const params = new URLSearchParams({ next: destination });
    return remember(redirectTo("/login?" + params), value, maxAge);
  }
  const { data: profile, error } = await client.from("profiles").select("username").eq("id", user.id).maybeSingle();
  if (error) return page("<p>We couldn't check your profile. Reload this page to try again.</p>", 503);
  if (!profile) return remember(redirectTo("/welcome"), value, maxAge);
  return remember(page(
    "<p>Connect your GD Macros account to the game so you can send replays for review.</p>" +
    '<form method="post"><input type="hidden" name="ticket" value="' + value +
    '"><button type="submit">Connect to Geometry Dash</button></form>' +
    "<p><small>Only approve if you just opened this page from Geometry Dash. The pair number shown in-game is <code>" +
    ticket.challenge.slice(0, 6).toUpperCase() + "</code>.</small></p>",
  ), value, maxAge);
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const browserSite = request.headers.get("sec-fetch-site");
  if (!origin || (origin !== request.nextUrl.origin && origin !== site.url) ||
      (browserSite && browserSite !== "same-origin")) return page("<p>Open the connection page from Geometry Dash again.</p>", 403);
  if (!modSessionConfigured) return page("<p>Account connection is unavailable right now.</p>", 503);
  const form = await request.formData().catch(() => null);
  const value = form?.get("ticket");
  if (typeof value !== "string") return expired();
  const ticket = readPublicConnectTicket(value);
  if (!ticket) return expired();
  if (request.cookies.get(publicConnectCookie)?.value !== value) {
    return redirectTo("/submit/mod-connect?ticket=" + value);
  }
  const client = await createClient();
  const user = (await client?.auth.getUser())?.data.user;
  if (!client || !user) return redirectTo("/submit/mod-connect?ticket=" + value);
  const { data: profile, error } = await client.from("profiles").select("username").eq("id", user.id).maybeSingle();
  if (error) return page("<p>We couldn't check your profile. Go back and try again.</p>", 503);
  if (!profile) return redirectTo("/welcome");
  const session = (await client.auth.getSession()).data.session;
  if (!session?.expires_at || session.user?.id !== user.id) return page("<p>Sign in again, then reopen the connection page.</p>", 401);
  if (!rateLimit("mod-connect-approve:" + user.id, 12, 60_000).ok) {
    return page("<p>Too many connection attempts. Wait a minute and try again.</p>", 429);
  }
  let code: string;
  try {
    if (ticket.remember) {
      if (!user.email || !user.email_confirmed_at) return page("<p>Confirm your email before connecting Geometry Dash.</p>", 403);
      code = JSON.stringify(await createDeviceApproval(user.id, user.email, profile.username, ticket.challenge));
    } else {
      code = createPublicUploadCode(session.access_token, session.expires_at, ticket.challenge, 30);
    }
  } catch {
    return page("<p>We couldn't start the game session. Go back and try again.</p>", 503);
  }
  const id = createHash("sha256").update(value).digest("hex");
  const saved = await savePublicModApproval(id, code).catch(() => false);
  if (!saved) return page("<p>We couldn't connect to the mod. Go back and try again.</p>", 503);
  return remember(page("<p><strong>Connected.</strong> Return to Geometry Dash to finish uploading your replay.</p>"), "", 0);
}
