import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/admin";
import { createPairCode, DEVICE_HASH, modSessionConfigured } from "@/lib/modSession";
import { createClient } from "@/lib/supabase/server";
import { site } from "@/lib/site";

const copyScript = `document.querySelector("#copy").addEventListener("click", async () => {
  const code = document.querySelector("#approval");
  code.select();
  try {
    await navigator.clipboard.writeText(code.value);
    document.querySelector("#copy-status").textContent = "Copied. Return to Geometry Dash and select Use copied code.";
  } catch {
    document.querySelector("#copy-status").textContent = "The code is selected. Press Ctrl+C to copy it.";
  }
});`;
const copyScriptHash = createHash("sha256").update(copyScript).digest("base64");

function page(content: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect GD Macros Admin</title><style>body{background:#12131c;color:#eee;font:18px system-ui;margin:12vh auto;padding:24px;max-width:38rem}button,textarea{font:inherit;padding:12px}textarea{width:93%}code{color:#b7a3ff}</style><main><h1>Connect GD Macros Admin</h1>${content}</main></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // A form navigation under no-referrer can send Origin: null. Keep
      // the browser origin on this site without sending it to other sites.
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${copyScriptHash}'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(request: NextRequest) {
  if (!modSessionConfigured) return page("<p>Mod sign-in is unavailable.</p>", 503);
  const challenge = request.nextUrl.searchParams.get("device") ?? "";
  if (!DEVICE_HASH.test(challenge)) return page("<p>Open sign-in from the mod to start again.</p>", 400);
  const client = await createClient();
  const user = (await client?.auth.getUser())?.data.user;
  if (!user) {
    const login = new URL("/login", request.nextUrl.origin);
    login.searchParams.set("next", "/admin/mod-pair?device=" + challenge);
    return NextResponse.redirect(login);
  }
  if (!(await getCurrentStaff())) return page("<p>This account does not have a staff role.</p>", 403);
  return page(`<p>Check that <code>${challenge.slice(0, 8).toUpperCase()}</code> matches the code shown in Geometry Dash.</p><form method="post"><input type="hidden" name="device" value="${challenge}"><button type="submit">Approve this mod</button></form>`);
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const browserSite = request.headers.get("sec-fetch-site");
  // The canonical origin stays stable even when Next sees an internal proxy URL.
  if (!origin || (origin !== request.nextUrl.origin && origin !== site.url) ||
      (browserSite && browserSite !== "same-origin")) {
    return page("<p>Open sign-in from the mod to start again.</p>", 403);
  }
  if (!modSessionConfigured || !(await getCurrentStaff())) return page("<p>Sign in as GD Macros staff to continue.</p>", 403);
  const body = await request.formData().catch(() => null);
  const challenge = body?.get("device");
  if (typeof challenge !== "string" || !DEVICE_HASH.test(challenge)) return page("<p>Invalid device code.</p>", 400);
  const client = await createClient();
  // The admin check above validated the browser's session with Auth.
  const session = (await client?.auth.getSession())?.data.session;
  if (!session?.expires_at) return page("<p>Sign in again and reopen the approval page.</p>", 401);
  const code = createPairCode(session.access_token, session.expires_at, challenge);
  return page(`<p>Copy this approval code. In Geometry Dash, select <strong>Use copied code</strong> within five minutes.</p><p><button id="copy" type="button">Copy approval code</button></p><p id="copy-status" role="status"></p><textarea id="approval" aria-label="Approval code" rows="4" readonly>${code}</textarea><script>${copyScript}</script>`);
}
