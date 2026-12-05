import { revalidatePath } from "next/cache";
import { sendSubmissionResultBestEffort } from "@/lib/actions/submissionResultEmail";
import { authorizeMod, exchangePairCode, modSessionConfigured, wasPublished } from "@/lib/modSession";
import {
  commitPublishBatch, finishPublishBatch, parseFinishEnvelope, preparePublishBatch, runPublish,
  type PublishProgress,
} from "@/lib/publish/publisher";
import { LIMITS, MAX_FILE_BYTES, MIN_REJECTION_REASON, submissionErrorMessage } from "@/lib/submissions";
import { deleteSubmissionObjectByPath, downloadSubmissionObject } from "@/lib/supabase/storage-admin";
import { scheduleTrialModLogDelivery, trialModStaffClient, trialModSubmissions } from "@/lib/trialMod";
import { CURRENT_GAME_VERSION } from "@/lib/types";

export const maxDuration = 60;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const recorders = new Set(["Mega Hack", "Eclipse", "Silicate"]);
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const finished: PublishProgress = { ok: true, stage: "published", state: "finished", finished: true };

function json(data: unknown, status = 200) {
  return Response.json(data, { headers, status });
}
function fail(error: string, status = 400) {
  return json({ error }, status);
}
function refreshReviewPages() {
  revalidatePath("/admin", "layout");
  revalidatePath("/submissions");
  revalidatePath("/notifications");
}
async function readCommand(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 24_000) {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  }
}

async function advanceBatch(input: Record<string, unknown>, staff: NonNullable<Awaited<ReturnType<typeof authorizeMod>>>) {
  const ids = input.ids;
  const phase = input.action;
  const max = phase === "prepare" ? 5 : 100;
  if (!Array.isArray(ids) || !ids.length || ids.length > max || new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || !UUID.test(id))) {
    return fail("Invalid publishing selection.");
  }

  const client = staff.db;
  const trial = staff.role === "trial_mod";
  const query = trial ? trialModSubmissions() : client.from("submissions");
  const publisher = trial ? trialModStaffClient(staff.id) : client;
  if (!query || !publisher) return fail("Publishing is unavailable.", 503);

  const { data: rows, error } = await query.select("id,game_version,recorder,status,processing_by").in("id", ids);
  if (error) return fail("Could not read publishing status.", 503);
  const known = new Map(rows.map((row) => [row.id as string, row]));
  const missing = ids.filter((id) => !known.has(id));
  // A retry can arrive after the previous request committed its final result.
  const published = missing.length ? await wasPublished(missing) : new Set<string>();
  const eligible: string[] = [];
  const blocked: string[] = [];
  for (const id of ids) {
    if (published.has(id)) continue;
    const row = known.get(id);
    const yours = row?.status === "processing" && row.processing_by === staff.id;
    const claimable = phase === "prepare" && row?.status === "pending";
    if (row && row.game_version === CURRENT_GAME_VERSION && recorders.has(row.recorder) && (yours || claimable)) {
      eligible.push(id);
    } else {
      blocked.push(id);
    }
  }
  if (blocked.length) {
    return json({ error: "Some submissions are unavailable or another reviewer is publishing them.", blocked }, 409);
  }

  const results = new Map<string, PublishProgress>();
  if (eligible.length) {
    let progress: PublishProgress[];
    if (phase === "prepare") {
      progress = await preparePublishBatch(publisher, eligible, async (id) => {
        if (known.get(id)?.status === "processing") return { ok: true };
        const claimed = await client.rpc("start_processing", { p_id: id });
        return claimed.error ? { ok: false, error: submissionErrorMessage(claimed.error) } : { ok: true };
      });
    } else if (phase === "commit") {
      progress = await commitPublishBatch(publisher, eligible);
    } else {
      progress = await finishPublishBatch(publisher, eligible, sendSubmissionResultBestEffort);
    }
    if (trial) scheduleTrialModLogDelivery(staff.id);
    if (progress.length !== eligible.length) return fail("Publishing returned incomplete progress.", 503);
    if (progress.some((result) => result.finished)) refreshReviewPages();
    eligible.forEach((id, index) => results.set(id, progress[index]));
  }
  return json({ results: ids.map((id) => ({ id, ...(results.get(id) ?? finished) })) });
}

async function handle(request: Request) {
  if (!modSessionConfigured) return fail("Mod access is unavailable.", 503);
  const input = await readCommand(request);
  if (!input) return fail("Invalid request.");
  if (input.action === "ping") return json({ ok: true });
  if (input.action === "pair") {
    if (typeof input.code !== "string" || typeof input.verifier !== "string") return fail("Invalid pairing request.");
    const paired = await exchangePairCode(input.code, input.verifier);
    return paired ? json(paired) : fail("Approval expired or could not be verified. Open sign-in again.", 401);
  }

  const staff = await authorizeMod(request);
  if (!staff) return fail("A GD Macros staff account is required. Sign in again if your session expired.", 401);
  if (input.action === "access") return json({ user: staff.id, role: staff.role });
  const db = staff.db;
  const submissions = () => staff.role === "trial_mod" ? trialModSubmissions() : db.from("submissions");
  if (input.action === "queue") {
    const page = input.page ?? 0;
    if (typeof page !== "number" || !Number.isInteger(page) || page < 0 || page > 1000) return fail("Invalid queue page.");
    const start = page * 50;
    const query = submissions();
    if (!query) return fail("The review queue is unavailable.", 503);
    const { data, error } = await query
      .select("id,level_id,level_name,recorder,fps,game_version,macro_author,created_at")
      .eq("status", "pending").order("created_at").order("id").range(start, start + 49);
    if (error) return fail("Could not read the pending queue.", 503);
    return json({
      user: staff.id,
      rows: data.map((row) => ({ ...row, supported: row.game_version === CURRENT_GAME_VERSION && recorders.has(row.recorder) })),
      more: data.length === 50,
    });
  }

  if (input.action === "remaining") {
    const ids = input.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 101 ||
        ids.some((id) => typeof id !== "string" || !UUID.test(id))) return fail("Invalid review selection.");
    const query = submissions();
    if (!query) return fail("The review queue is unavailable.", 503);
    const { data, error } = await query.select("id")
      .eq("status", "pending").eq("game_version", CURRENT_GAME_VERSION)
      .in("recorder", [...recorders]).not("id", "in", "(" + ids.join(",") + ")").limit(1);
    return error ? fail("Could not check the pending queue.", 503) : json({ remaining: data.length > 0 });
  }

  const id = typeof input.id === "string" && UUID.test(input.id) ? input.id : null;
  if (input.action === "replay" || input.action === "reject") {
    if (!id) return fail("Invalid submission.");
    const query = submissions();
    if (!query) return fail("Submission access is unavailable.", 503);
    const { data: row, error } = await query
      .select("submitted_by,status,game_version,recorder,file_size").eq("id", id).maybeSingle();
    if (error) return fail("Could not check the submission.", 503);
    if (!row || row.status !== "pending") return fail("This submission is no longer pending.", 409);
    if (row.game_version !== CURRENT_GAME_VERSION || !recorders.has(row.recorder)) return fail("Review this submission on the website.", 409);
    if (input.action === "replay") {
      const file = await downloadSubmissionObject(row.submitted_by, id);
      if (!file.ok || file.bytes.byteLength !== row.file_size || file.bytes.byteLength < 1 || file.bytes.byteLength > MAX_FILE_BYTES) {
        return fail("Could not open the uploaded replay.", 503);
      }
      return new Response(new Uint8Array(file.bytes), {
        headers: { ...headers, "Content-Type": "application/octet-stream", "Content-Length": String(file.bytes.byteLength) },
      });
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason.length < MIN_REJECTION_REASON || reason.length > LIMITS.rejectionReason) {
      return fail("Enter a rejection reason between 3 and 500 characters.");
    }
    const outcome = await db.rpc("reject_submission", { p_id: id, p_reason: reason });
    if (outcome.error) return fail(submissionErrorMessage(outcome.error), 409);
    if (staff.role === "trial_mod") scheduleTrialModLogDelivery(staff.id);
    const { storagePath, notificationId } = parseFinishEnvelope(outcome.data);
    if (storagePath && !(await deleteSubmissionObjectByPath(storagePath)).ok) {
      console.error("[admin-mod] could not clean up rejected replay", { id });
    }
    if (notificationId) await sendSubmissionResultBestEffort(notificationId);
    refreshReviewPages();
    return json({ ok: true });
  }

  if (input.action === "prepare" || input.action === "commit" || input.action === "finish") return advanceBatch(input, staff);
  if (input.action !== "publish") return fail("Unknown action.");
  if (!id) return fail("Invalid submission.");
  const query = submissions();
  const publisher = staff.role === "trial_mod" ? trialModStaffClient(staff.id) : db;
  if (!query || !publisher) return fail("Publishing is unavailable.", 503);
  const { data: row, error } = await query
    .select("id,game_version,recorder,status,processing_by").eq("id", id).maybeSingle();
  if (error) return fail("Could not read publishing status.", 503);
  if (!row) {
    return (await wasPublished([id])).has(id)
      ? json({ id, ...finished })
      : fail("This submission is no longer available.", 409);
  }
  if (row.game_version !== CURRENT_GAME_VERSION || !recorders.has(row.recorder)) {
    return fail("Review this submission on the website.", 409);
  }
  if (row.status === "pending") {
    const claimed = await db.rpc("start_processing", { p_id: id });
    if (claimed.error) return fail(submissionErrorMessage(claimed.error), 409);
  } else if (row.status !== "processing" || row.processing_by !== staff.id) {
    return fail("Another reviewer is publishing this submission.", 409);
  }

  const result = await runPublish(publisher, id, sendSubmissionResultBestEffort);
  if (staff.role === "trial_mod") scheduleTrialModLogDelivery(staff.id);
  if (result.finished) refreshReviewPages();
  return json({ id, ok: result.ok, state: result.state, stage: result.stage, error: result.error, finished: Boolean(result.finished) });
}

export async function POST(request: Request) {
  try {
    return await handle(request);
  } catch {
    return fail("GD Macros could not complete this request. Try again.", 503);
  }
}
