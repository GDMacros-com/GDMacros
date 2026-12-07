import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { createPublicUploadCode, DEVICE_HASH, modSessionConfigured } from "@/lib/modSession";
import { createClient } from "@/lib/supabase/server";
import { site } from "@/lib/site";

const copy = 'document.querySelector("button").onclick = async () => { const code = document.querySelector("textarea"); code.select(); try { await navigator.clipboard.writeText(code.value); document.querySelector("[role=status]").textContent = "Copied. Return to Geometry Dash and choose Use copied code."; } catch { document.querySelector("[role=status]").textContent = "Copy the selected code and return to Geometry Dash."; } };';
const scriptHash = createHash("sha256").update(copy).digest("base64");

function page(content: string, status = 200) {
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect GD Macros</title><style>body{background:#12131c;color:#eee;font:18px system-ui;margin:10vh auto;padding:24px;max-width:38rem}button,textarea{font:inherit;padding:12px}textarea{width:93%}code{color:#b7a3ff}</style><main><h1>Connect GD Macros</h1>' + content + '</main></html>',
    { status, headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; script-src 'sha256-" + scriptHash + "'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      "X-Content-Type-Options": "nosniff",
    } },
  );
}

export async function GET(request: NextRequest) {
  if (!modSessionConfigured) return page("<p>Mod sign-in is unavailable.</p>", 503);
  const challenge = request.nextUrl.searchParams.get("device") ?? "";
  if (!DEVICE_HASH.test(challenge)) return page("<p>Open sign-in from GD Macros to start again.</p>", 400);
  const client = await createClient();
  const user = (await client?.auth.getUser())?.data.user;
  if (!user) {
    const next = new URLSearchParams({ next: "/submit/mod-pair?device=" + challenge });
    return new Response(null, { status: 307, headers: { Location: "/login?" + next, "Cache-Control": "no-store" } });
  }
  return page("<p>Allow the mod to submit replays for review using your GDMacros account. Check that <code>" +
    challenge.slice(0, 8).toUpperCase() + '</code> matches the code shown in Geometry Dash.</p><form method="post"><input type="hidden" name="device" value="' +
    challenge + '"><button type="submit">Approve uploads</button></form>');
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const browserSite = request.headers.get("sec-fetch-site");
  if (!origin || (origin !== request.nextUrl.origin && origin !== site.url) ||
      (browserSite && browserSite !== "same-origin")) return page("<p>Open sign-in from GD Macros again.</p>", 403);
  if (!modSessionConfigured) return page("<p>Mod sign-in is unavailable.</p>", 503);
  const body = await request.formData().catch(() => null);
  const challenge = body?.get("device");
  if (typeof challenge !== "string" || !DEVICE_HASH.test(challenge)) return page("<p>Invalid device code.</p>", 400);
  const client = await createClient();
  const user = (await client?.auth.getUser())?.data.user;
  const session = user ? (await client?.auth.getSession())?.data.session : null;
  if (!session?.expires_at) return page("<p>Sign in again and reopen the approval page.</p>", 401);
  const code = createPublicUploadCode(session.access_token, session.expires_at, challenge);
  return page('<p>Copy this code, return to Geometry Dash, and choose <strong>Use copied code</strong> within five minutes.</p><p><button type="button">Copy approval code</button></p><p role="status"></p><textarea aria-label="Approval code" rows="4" readonly>' +
    code + "</textarea><script>" + copy + "</script>");
}
