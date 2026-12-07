import { type NextRequest } from "next/server";
import { lookupLevel } from "@/lib/gdbrowser";
import { rateLimit } from "@/lib/rateLimit";

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id") ?? "";
  if (!/^[1-9][0-9]{0,11}$/.test(id)) return Response.json({ error: "Enter a valid level ID." }, { status: 400 });

  const ip = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!rateLimit("public-mod-level:" + ip, 20, 60_000).ok || !rateLimit("public-mod-level:global", 240, 60_000).ok) {
    return Response.json({ error: "Too many level lookups. Try again in a minute." }, { status: 429 });
  }

  const level = await lookupLevel(id);
  if (!level.ok) return Response.json({
    error: level.reason === "not-found" ? "Level not found." : "Couldn't load the level. Try again.",
  }, { status: level.reason === "not-found" ? 404 : 502 });
  const { name, creator, description } = level.data;
  return Response.json({ id, name, creator, description: description ?? "" }, {
    headers: { "Cache-Control": "public, s-maxage=300" },
  });
}
