import { NextResponse, type NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { createClient, getUser } from "@/lib/supabase/server";
import {
  deleteSubmissionObject,
  downloadSubmissionObject,
  isStorageAdminConfigured,
  putSubmissionObject,
} from "@/lib/supabase/storage-admin";
import { CURRENT_GAME_VERSION } from "@/lib/types";
import { checkReplay, readSilicateHeader } from "@/lib/replay";
import { readGdrMetadata } from "@/lib/gdr";
import { readGdr2Metadata } from "@/lib/gdr2";
import { authorizePublicUpload } from "@/lib/modSession";
import { rateLimit } from "@/lib/rateLimit";
import { lookupLevel } from "@/lib/gdbrowser";
import { canonicalUrl, verifyVideo, videoIdFromUrl } from "@/lib/youtube";
import {
  MAX_FILE_BYTES,
  isClean,
  normaliseSubmission,
  submissionErrorMessage,
  validateFile,
  validateSubmission,
  type FieldErrors,
} from "@/lib/submissions";

/**
 * The only way a macro file gets into Storage.
 *
 * The browser never talks to Supabase Storage: the bucket has no policies for
 * `anon` or `authenticated`, so a direct upload is refused even under your own
 * user id. That is what makes this route the single choke point where the magic
 * bytes, the size and the field limits are actually enforced.
 *
 * Order of operations, and why:
 *
 *   1. authenticate with getUser(), which validates the token rather than
 *      trusting a cookie;
 *   2. require a profile, because a submission is attributed publicly;
 *   3. validate every field and the file itself, server side, because a browser
 *      check is advice rather than enforcement;
 *   3b. RE-FETCH the level from GDBrowser and the video from YouTube, and store
 *      what THEY say. The search UI is not a security boundary: a modified
 *      request could otherwise pair a real level id with any name and creator
 *      it liked. Only the id is taken from the request; the name and creator
 *      are whatever GDBrowser returns for it;
 *   4. generate the submission id here, so the caller cannot choose it;
 *   5. upload the object FIRST;
 *   6. create the row second, as the user, so RLS and the RPC's own checks
 *      apply;
 *   7. if the row fails, delete the object.
 *
 * Upload before insert is deliberate. A failed insert leaves an unreferenced
 * private object: invisible to everyone and cheap to sweep. The reverse order
 * would leave a visible broken submission an admin cannot download. The worse
 * orphan is the row, so the order avoids it.
 */

export const runtime = "nodejs";

function bad(status: number, error: string, fields?: FieldErrors) {
  return NextResponse.json({ error, fields }, { status });
}

function replayId(userId: string, levelId: string, bytes: Uint8Array) {
  const digest = createHash("sha256").update(userId).update("\0").update(levelId).update("\0").update(bytes).digest();
  digest[6] = (digest[6] & 15) | 0x80;
  digest[8] = (digest[8] & 63) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function POST(request: NextRequest) {
  const fromMod = request.headers.has("authorization");
  const mod = fromMod ? await authorizePublicUpload(request) : null;
  if (fromMod && !mod) return bad(401, "Approval expired or could not be verified. Connect your account again.");
  const supabase = mod?.db ?? await createClient();
  if (!supabase) return bad(503, "Submissions are unavailable right now.");

  const user = mod?.user ?? await getUser();
  if (!user) return bad(401, "Sign in to submit a macro.");
  if (fromMod && !rateLimit(`mod-submit:${user.id}`, 10, 60_000).ok) {
    return bad(429, "Too many uploads. Wait a minute before trying again.");
  }

  // A submission is shown publicly under a username, so one is required. The
  // absence of the row is the signal, exactly as on /account.
  const { data: profile } = await supabase
    .from("profiles")
    .select("id")
    .eq("id", user.id)
    .maybeSingle();
  if (!profile) return bad(403, "You need to choose a username before submitting.");

  if (!isStorageAdminConfigured) {
    // Missing server configuration. Say nothing about which variable.
    console.error("[submissions] storage admin is not configured");
    return bad(503, "Submissions are unavailable right now.");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return bad(400, "That upload was not readable. Try again.");
  }

  if (form.get("gameVersion") !== CURRENT_GAME_VERSION) {
    return bad(400, `Confirm Geometry Dash ${CURRENT_GAME_VERSION} before uploading.`);
  }

  const fields = {
    levelName: String(form.get("levelName") ?? ""),
    levelId: String(form.get("levelId") ?? ""),
    levelCreator: String(form.get("levelCreator") ?? ""),
    videoUrl: String(form.get("videoUrl") ?? ""),
    recorder: String(form.get("recorder") ?? ""),
    fps: String(form.get("fps") ?? ""),
    macroAuthor: String(form.get("macroAuthor") ?? ""),
    notes: String(form.get("notes") ?? ""),
  };

  const file = form.get("file");
  const asFile = file instanceof File ? file : null;
  const fileError = validateFile(asFile, fields.recorder);
  if (!fromMod) {
    const errors = validateSubmission(fields);
    if (fileError) errors.file = fileError;
    if (!isClean(errors)) return bad(400, "Some fields need fixing.", errors);
  } else {
    if (fileError) return bad(400, "Some fields need fixing.", { file: fileError });
    if (!/^[1-9][0-9]{0,11}$/.test(fields.levelId.trim())) {
      return bad(400, "Some fields need fixing.", { levelId: "Enter a valid online level ID." });
    }
  }
  if (!asFile) return bad(400, "Choose the macro file.");

  // Read the bytes only after the cheap checks have passed.
  const bytes = new Uint8Array(await asFile.arrayBuffer());

  // The reported size and the actual bytes can disagree, so the real length is
  // what gets checked and what gets stored.
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
    return bad(400, "Some fields need fixing.", {
      file: "The file is too large. The limit is 2 MB.",
    });
  }

  const macro = checkReplay(bytes, fields.recorder);
  if (!macro.ok) {
    return bad(400, "Some fields need fixing.", { file: macro.error });
  }

  /*
   * Re-verify the level. What the browser sent for name and creator is
   * discarded entirely: only the id survives, and GDBrowser decides the rest.
   * Failing closed here is deliberate. A submission whose level cannot be
   * confirmed is worth rejecting, because an admin would have to check it by
   * hand anyway.
   */
  const level = await lookupLevel(fields.levelId.trim());
  if (!level.ok) {
    const message =
      level.reason === "not-found"
        ? "That level ID is invalid."
        : "We couldn't verify that Geometry Dash level right now. Please try again.";
    return bad(level.reason === "not-found" ? 400 : 502, "Some fields need fixing.", {
      levelId: message,
    });
  }

  /*
   * Re-verify the video, when one was given. oEmbed is official and keyless,
   * and it answers 400 for anything that is not a real public video. Only a
   * canonical watch URL is ever stored, built from the id rather than from the
   * string the browser sent.
   */
  if (fromMod) {
    fields.levelName = level.data.name;
    fields.levelCreator = level.data.creator;
    const metadata = fields.recorder === "Silicate" ? null :
      fields.recorder === "zBot" ? readGdrMetadata(bytes) : readGdr2Metadata(bytes);
    if (metadata?.levelId && String(metadata.levelId) !== level.data.levelId) {
      return bad(400, "The replay belongs to a different level.", {
        levelId: `The replay lists level ${metadata.levelId}. Check the level ID or choose another replay.`,
      });
    }
    const rate = fields.recorder === "Silicate" ? readSilicateHeader(bytes)?.tps : metadata?.framerate;
    if (rate && !fields.fps.trim()) fields.fps = String(rate);
    const errors = validateSubmission(fields);
    if (!isClean(errors)) return bad(400, "Some fields need fixing.", errors);
  }

  let videoUrl: string | null = null;
  const rawVideo = fields.videoUrl.trim();
  if (rawVideo) {
    const videoId = videoIdFromUrl(rawVideo);
    if (!videoId) {
      return bad(400, "Some fields need fixing.", {
        videoUrl: "That does not look like a YouTube link.",
      });
    }
    const verified = await verifyVideo(videoId);
    if (!verified.ok) {
      return bad(verified.reason === "not-found" ? 400 : 502, "Some fields need fixing.", {
        videoUrl:
          verified.reason === "not-found"
            ? "That video could not be found on YouTube. Check the link."
            : "We couldn't check that video right now. Please try again.",
      });
    }
    videoUrl = canonicalUrl(videoId);
  }

  // Identical bytes for the same account and level take the same private path.
  // Non-overwriting storage prevents concurrent identical uploads.
  const submissionId = replayId(user.id, level.data.levelId, bytes);
  const [submitted, published, previous] = await Promise.all([
    supabase.from("submissions").select("id").eq("submitted_by", user.id).eq("id", submissionId).maybeSingle(),
    supabase.from("published_submissions").select("submission_id").eq("user_id", user.id)
      .eq("submission_id", submissionId).maybeSingle(),
    supabase.from("submissions").select("id").eq("submitted_by", user.id)
      .eq("level_id", level.data.levelId).eq("file_size", bytes.byteLength)
      .order("created_at", { ascending: false }).limit(20),
  ]);
  if (submitted.error || published.error || previous.error) {
    return bad(503, "Could not check for duplicate submissions. Try again.");
  }
  if (submitted.data || published.data) return bad(409, "You already submitted this replay.");
  // Submissions created before content-based IDs still have random IDs.
  const incoming = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const row of previous.data ?? []) {
    const stored = await downloadSubmissionObject(user.id, row.id);
    if (stored.ok && incoming.equals(stored.bytes)) {
      return bad(409, "You already submitted this replay.");
    }
  }

  const put = await putSubmissionObject(user.id, submissionId, bytes);
  if (!put.ok) {
    if (put.conflict) return bad(409, "This replay is already being submitted. Check My submissions before trying again.");
    console.error("[submissions] upload failed", { submissionId, reason: put.error });
    return bad(502, "The upload did not finish. Please try again.");
  }

  const values = normaliseSubmission(fields);
  const { data: createdId, error: rpcError } = await supabase.rpc("create_submission", {
    p_id: submissionId,
    // From GDBrowser, not from the request.
    p_level_name: level.data.name,
    p_level_id: level.data.levelId,
    p_level_creator: level.data.creator,
    // Canonical, rebuilt from the verified id.
    p_video_url: videoUrl,
    p_recorder: values.recorder,
    p_fps: values.fps,
    p_game_version: CURRENT_GAME_VERSION,
    p_macro_author: values.macroAuthor,
    p_notes: values.notes,
    p_file_size: bytes.byteLength,
  });

  if (rpcError) {
    // Never leave an object with no row pointing at it if it can be helped.
    const cleaned = await deleteSubmissionObject(user.id, submissionId);
    if (!cleaned.ok) {
      // An orphaned private object is invisible and sweepable, so this is
      // logged rather than surfaced. No key, no client, no raw error object.
      console.error("[submissions] orphaned object left behind", { submissionId });
    }
    console.error("[submissions] create_submission failed", { submissionId });
    return bad(400, submissionErrorMessage(rpcError));
  }

  if (createdId !== submissionId) {
    console.error("[submissions] queue returned an unexpected receipt", { submissionId });
    return bad(502, "Could not confirm submission. Check My Submissions before retrying.");
  }

  return NextResponse.json({ id: submissionId, status: "pending" }, { status: 201 });
}
