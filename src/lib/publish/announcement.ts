import "server-only";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_URL } from "@/lib/supabase/config";
import { getCatalogFile } from "@/lib/github/contents";
import { slugify } from "@/lib/macros";
import { site } from "@/lib/site";

type Level = { name: string; levelId: string; slug?: string };
type AnnouncementJob = { submission_id: string; lease_id: string; level_id: string; macro_author: string; batch_id?: string | null };

function plain(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f]/g, " ").slice(0, 250)
    .replace(/([\\`*_{}\[\]()<>~|])/g, "\\$1");
}

function levelUrl(level: Level) {
  return `${site.url}/macro/${encodeURIComponent(level.slug || slugify(level.name))}`;
}

function webhookMessage(title: string, description: string) {
  return {
    content: "<@&1562871482961371257>",
    allowed_mentions: { parse: [], roles: ["1562871482961371257"] },
    embeds: [{ title, color: 0x57f287, description }],
  };
}

export function macroAnnouncement(level: Level, author: string) {
  return webhookMessage("New macro available!",
    `**${plain(level.name)}**\nA new macro has submitted!\n\n**Level ID:** \`${level.levelId.replace(/[^0-9]/g, "")}\`\n**Macro creator:** ${plain(author)}\n\n[**View macro →**](${levelUrl(level)})\n\n*GDMacros • Newly accepted macro*`);
}

function batchAnnouncement(jobs: AnnouncementJob[], levels: Map<string, Level>) {
  const catalogLink = `[View the macro catalog](${site.url}/)`;
  const lines: string[] = [];
  let length = catalogLink.length + 80;
  for (const job of jobs) {
    const level = levels.get(job.level_id);
    const name = level ? `[${plain(level.name)}](${levelUrl(level)})` : `Level ${plain(job.level_id)}`;
    const line = `• ${name} by ${plain(job.macro_author)}`;
    if (length + line.length + 1 > 4096) break;
    lines.push(line);
    length += line.length + 1;
  }
  const remaining = jobs.length - lines.length;
  if (remaining) lines.push(`… and ${remaining} more.`);
  return webhookMessage(`${jobs.length} ${jobs.length === 1 ? "macro" : "macros"} accepted`,
    `${lines.join("\n")}\n\n${catalogLink}`);
}

// Internal server helper. Claims under a lease; failures stay queued for cron.
// Discord has no idempotency key: a lost response after delivery can cause a repeat.
export async function sendMacroAnnouncement(submissionId: string | null = null): Promise<"none" | "sent" | "failed"> {
  const webhook = process.env.NEW_MACRO_WEBHOOK?.trim();
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!webhook || !key || !SUPABASE_URL) return "none";
  try {
    const url = new URL(webhook);
    if (url.protocol !== "https:" || !["discord.com", "canary.discord.com", "ptb.discord.com"].includes(url.hostname)
      || !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[^/]+$/.test(url.pathname)) return "failed";
    url.searchParams.set("wait", "true");
    const db = createClient(SUPABASE_URL, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("claim_macro_announcement", { p_submission_id: submissionId });
    if (error) return "failed";
    const jobs: AnnouncementJob[] = data ?? [];
    const job = jobs[0];
    if (!job) return "none";
    // Read the current catalog, including custom slugs and canonical level names.
    const catalog = JSON.parse((await getCatalogFile()).text) as Level[];
    const levels = new Map(catalog.map((level) => [String(level.levelId), level]));
    const level = levels.get(job.level_id);
    if (!job.batch_id && !level) return "failed";
    const message = job.batch_id ? batchAnnouncement(jobs, levels) : macroAnnouncement(level!, job.macro_author);
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      // Respect Discord's rate limit in addition to the minimum retry delay.
      const retry = Number(response.headers.get("retry-after"));
      if (response.status === 429 && Number.isFinite(retry) && retry > 300) {
        await db.from("macro_announcement_jobs").update({ available_at: new Date(Date.now() + Math.min(retry, 86400) * 1000).toISOString() })
          .eq("lease_id", job.lease_id);
      }
      return "failed";
    }
    const { error: recordError } = await db.from("macro_announcement_jobs").update({ sent_at: new Date().toISOString() })
      .eq("lease_id", job.lease_id);
    return recordError ? "failed" : "sent";
  } catch {
    // Never log fetch errors: they can contain the secret webhook URL.
    return "failed";
  }
}

export async function drainMacroAnnouncements() {
  let sent = 0;
  for (let i = 0; i < 10; i++) {
    const result = await sendMacroAnnouncement();
    if (result !== "sent") return { sent, failed: result === "failed" };
    sent++;
  }
  return { sent, failed: false };
}
