import { createHash } from "node:crypto";
import { createPublicConnectTicket, DEVICE_HASH, modSessionConfigured, publicConnectSeconds, readPublicConnectTicket } from "@/lib/modSession";
import { rateLimit } from "@/lib/rateLimit";
import { readPublicModApproval } from "@/lib/supabase/storage-admin";

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (!modSessionConfigured) return reply({ error: "Account connection is unavailable." }, 503);
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return reply({ error: "Invalid connection request." }, 400);
  const ip = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || "local";

  if ("challenge" in body && typeof body.challenge === "string" && DEVICE_HASH.test(body.challenge)) {
    if (!rateLimit("mod-connect-start:" + ip, 12, 60_000).ok) {
      return reply({ error: "Too many connection attempts. Wait a minute and try again." }, 429);
    }
    return reply({ ticket: createPublicConnectTicket(body.challenge, "remember" in body && body.remember === true), expiresIn: publicConnectSeconds }, 201);
  }

  if (!("ticket" in body) || typeof body.ticket !== "string" ||
      !("verifier" in body) || typeof body.verifier !== "string" || !DEVICE_HASH.test(body.verifier)) {
    return reply({ error: "Invalid connection request." }, 400);
  }
  const ticket = readPublicConnectTicket(body.ticket);
  if (!ticket) return reply({ error: "Connection request expired. Start again in Geometry Dash." }, 410);
  if (createHash("sha256").update(body.verifier).digest("hex") !== ticket.challenge) {
    return reply({ error: "This connection belongs to another request." }, 403);
  }
  if (!rateLimit("mod-connect-check:" + ticket.challenge, 16, 60_000).ok ||
      !rateLimit("mod-connect-ip:" + ip, 90, 60_000).ok) {
    return reply({ error: "Waiting for approval." }, 429);
  }

  try {
    const code = await readPublicModApproval(createHash("sha256").update(body.ticket).digest("hex"));
    if (!code) return reply({ pending: true }, 202);
    return ticket.remember ? reply(JSON.parse(code)) : reply({ code });
  } catch {
    return reply({ error: "Could not check the connection. Please try again." }, 503);
  }
}
