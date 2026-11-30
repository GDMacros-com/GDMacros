import "server-only";
import { sendMacroAnnouncement } from "./announcement";

import type { SupabaseClient } from "@supabase/supabase-js";
import { checkReplay } from "@/lib/replay";
import { lookupLevel } from "@/lib/gdbrowser";
import { downloadSubmissionObject } from "@/lib/supabase/storage-admin";
import {
  commitCatalog,
  getCatalogFile,
  getLatestCatalogCommitSha,
  isBranchProtectionRefusal,
  isConcurrencyConflict,
} from "@/lib/github/contents";
import {
  createLevelRelease,
  firstFreeName,
  getReleaseByTag,
  listReleaseAssets,
  sha256Hex,
  uploadMacroAsset,
} from "@/lib/github/releases";
import { githubErrorMessage } from "@/lib/github/client";
import { isPublisherConfigured } from "@/lib/github/config";
import { site } from "@/lib/site";
import { applyPublication, parseCatalog, todayIso, type PublicationInput } from "./catalog";
import { assetCandidates, currentReleaseTagFor } from "./assetName";

/**
 * The automated publisher.
 *
 * ORDER OF IRREVERSIBLE WORK
 * --------------------------
 *   not_started      -> upload the recorder's macro file       (irreversible)
 *   asset_uploaded   -> commit data/macros.json to main        (irreversible)
 *   catalog_committed-> observe production serving that commit (observation)
 *   live_verified    -> finalise: delete submission, notify    (irreversible)
 *
 * Each transition is recorded in `private.submission_publish_state` immediately
 * after the side effect that earns it. The whole function is therefore
 * restartable at any point: it looks at the recorded state and skips whatever
 * has already happened.
 *
 * NOTHING IS FINALISED EARLY. Every failure before `live_verified` leaves the
 * submission in Processing with its file intact and the submitter told nothing.
 * A macro is only ever "accepted" once a visitor could actually download it.
 *
 * WHAT THE BROWSER IS TRUSTED WITH
 * --------------------------------
 * A submission id. That is all. Level identity, macro author, recorder, the
 * asset filename, the repository, the release tag and the catalog payload are
 * all derived here from the database row and from Geometry Dash.
 */

export type PublishState = "not_started" | "asset_uploaded" | "catalog_committed" | "live_verified";

export type PublishStage =
  | "validating"
  | "uploading"
  | "committing"
  | "waiting-for-production"
  | "finalising"
  | "published";

export interface PublishProgress {
  ok: boolean;
  state: PublishState | "finished";
  stage: PublishStage;
  /** Admin-facing. Never shown to a submitter. */
  error?: string;
  assetUrl?: string | null;
  assetName?: string | null;
  commitSha?: string | null;
  /** True once the submission row is gone and the notification is written. */
  finished?: boolean;
  /** Extra context for an admin. Never an error, never shown to a submitter. */
  note?: string;
}

export interface FinishEnvelope {
  storagePath: string | null;
  notificationId: string | null;
}

/**
 * Migration 0011 keeps the RPC's SQL return type as text but puts both cleanup
 * and notification identities in JSON. A legacy database still returns the raw
 * storage path, so deployments can roll forward without an all-at-once switch.
 */
export function parseFinishEnvelope(data: unknown): FinishEnvelope {
  if (typeof data !== "string") return { storagePath: null, notificationId: null };
  try {
    const parsed = JSON.parse(data) as { storage_path?: unknown; notification_id?: unknown };
    return {
      storagePath: typeof parsed.storage_path === "string" ? parsed.storage_path : null,
      notificationId: typeof parsed.notification_id === "string" ? parsed.notification_id : null,
    };
  } catch {
    return { storagePath: data, notificationId: null };
  }
}

interface TrustedSubmission {
  submission_id: string;
  level_name: string;
  level_id: string;
  level_creator: string | null;
  video_url: string | null;
  recorder: string;
  fps: number;
  macro_author: string;
  storage_path: string;
  submitted_by: string;
  state: PublishState;
  release_id: number | null;
  release_tag: string | null;
  asset_id: number | null;
  asset_name: string | null;
  asset_url: string | null;
  asset_sha256: string | null;
  catalog_commit_sha: string | null;
  attempts: number;
}

/** Bounded, so a wedged retry loop cannot hammer GitHub. */
const MAX_CATALOG_ATTEMPTS = 4;

/**
 * Whether the submission row has disappeared.
 *
 * Used to resolve an ambiguous finish. `true` means the row is definitely not
 * there; a query error returns `false`, because "I could not tell" must never
 * be reported as "it is finished".
 *
 * Use the same authorized client as the publisher.
 */
async function submissionIsGone(supabase: Pick<SupabaseClient, "from">, id: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("submissions")
    .select("id")
    .eq("id", id)
    .maybeSingle();

  if (error) return false;
  return data === null;
}

async function noteError(
  supabase: Pick<SupabaseClient, "rpc">,
  id: string,
  stage: string,
  error: string,
): Promise<void> {
  // Best effort. If recording the error fails there is nothing sensible to do
  // about it, and it must never mask the original failure.
  await supabase.rpc("record_publish_error", { p_id: id, p_stage: stage, p_error: error });
}

type PublishClient = Pick<SupabaseClient, "rpc" | "from">;
type Notify = (notificationId: string) => Promise<void>;

interface PreparedPublication {
  submissionId: string;
  state: Exclude<PublishState, "not_started">;
  assetUrl: string | null;
  assetName: string | null;
  commitSha: string | null;
  input: PublicationInput | null;
}

type Preparation = PreparedPublication | PublishProgress;
type UploadResult = { assetUrl: string; assetName: string } | PublishProgress;
type WithRelease = (levelId: string, work: () => Promise<UploadResult>) => Promise<UploadResult>;

async function getProductionCommit(): Promise<string | null> {
  try {
    const res = await fetch(`${site.url}/api/version`, {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { commit?: string | null };
    return typeof body?.commit === "string" ? body.commit : null;
  } catch {
    return null;
  }
}

/** Share the live version and any deployed catalog lookup across one poll. */
function productionCheck() {
  let version: Promise<string | null> | undefined;
  let links: Promise<Set<string> | undefined> | undefined;
  return async (expected: string, assetUrl: string | null): Promise<boolean> => {
    const deployed = await (version ??= getProductionCommit());
    if (!deployed) return false;
    if (deployed === expected) return true;
    if (!assetUrl || !/^[0-9a-f]{40}$/.test(deployed)) return false;

    // Vercel can promote a newer commit before this poll sees the original.
    // Verify the actual download in the deployed snapshot in that case.
    links ??= getCatalogFile(deployed)
      .then(({ text }) => new Set(parseCatalog(text)?.flatMap((level) =>
        (level.macros ?? []).map((macro) => macro.downloadLink),
      )))
      .catch(() => undefined);
    return (await links)?.has(assetUrl) ?? false;
  };
}

async function preparePublication(
  supabase: PublishClient,
  submissionId: string,
  phase: "single" | "upload" | "commit" | "finalise",
  withRelease?: WithRelease,
): Promise<Preparation> {
  if (!isPublisherConfigured) {
    return {
      ok: false,
      state: "not_started",
      stage: "validating",
      error: "GitHub publishing is not configured on this deployment.",
    };
  }

  /* ---------------- claim, and read trusted state ---------------- */

  const { data, error } = await supabase.rpc("begin_publish", { p_id: submissionId });
  if (error) {
    const msg = String(error.message ?? "");
    if (msg.includes("game version")) {
      return { ok: false, state: "not_started", stage: "validating", error: "This submission needs to be uploaded again for Geometry Dash 2.2091." };
    }
    if (msg.includes("not authorised")) {
      return { ok: false, state: "not_started", stage: "validating", error: "You do not have permission to do that." };
    }

    /*
     * begin_publish refuses for two reasons that look identical from here: the
     * submission is not in `processing`, or it does not exist at all.
     *
     * The second is what a lost response looks like on a LATER attempt, after
     * the browser was closed and this process holds no trusted memory of the
     * earlier state. There is no invariant available now that proves it was
     * published rather than rejected or withdrawn while pending, so this
     * deliberately does NOT claim success. It says the row is gone and asks the
     * admin to look, which is both true and actionable.
     */
    if (await submissionIsGone(supabase, submissionId)) {
      return {
        ok: false,
        state: "not_started",
        stage: "validating",
        error:
          "That submission is no longer in the review queue. It may already have been published and closed. Refresh the queue to check before doing anything else.",
      };
    }

    return {
      ok: false,
      state: "not_started",
      stage: "validating",
      error: "That submission is not being processed.",
    };
  }

  const sub = (Array.isArray(data) ? data[0] : data) as TrustedSubmission | undefined;
  if (!sub) {
    return {
      ok: false,
      state: "not_started",
      stage: "validating",
      error: "That submission could not be found.",
    };
  }

  if (sub.state === "catalog_committed" || sub.state === "live_verified") {
    return {
      submissionId,
      state: sub.state,
      assetUrl: sub.asset_url,
      assetName: sub.asset_name,
      commitSha: sub.catalog_commit_sha,
      input: null,
    };
  }

  if (phase === "finalise" || (phase === "commit" && sub.state !== "asset_uploaded")) {
    return {
      ok: false,
      state: sub.state,
      stage: phase === "finalise" ? "waiting-for-production" : "committing",
      error: "This submission has not reached this publishing step. Resume it from Processing.",
    };
  }

  /* ---------------- canonical level identity ---------------- */

  // Both the release title and the catalog use the canonical level identity.
  // Bulk commit reloads it from trusted sources after the upload request.
  let levelName = sub.level_name;
  let levelCreator = sub.level_creator;

  if (phase !== "upload" || sub.state === "not_started") {
    const looked = await lookupLevel(sub.level_id);
    if (looked.ok) {
      levelName = looked.data.name;
      levelCreator = looked.data.creator;
    } else if (looked.reason === "not-found") {
      await noteError(supabase, submissionId, "validating", "level not found upstream");
      return {
        ok: false,
        state: sub.state,
        stage: "validating",
        error: "Geometry Dash no longer has that level id. Nothing was published.",
      };
    }
    // "unavailable" or "timeout" falls through and uses the stored values,
    // which were themselves verified server side when the submission was
    // created. A third party being down should not block a review.
  }

  let { asset_url: assetUrl, asset_name: assetName } = sub;
  if (sub.state === "not_started") {
    const upload = () => uploadPublication(supabase, sub, levelName);
    const result = await (withRelease ? withRelease(sub.level_id, upload) : upload());
    if ("ok" in result) return result;
    ({ assetUrl, assetName } = result);
  }
  if (!assetUrl) {
    return {
      ok: false,
      state: "asset_uploaded",
      stage: "committing",
      error: "The upload is recorded without a download URL. This needs manual attention.",
    };
  }

  return {
    submissionId,
    state: "asset_uploaded",
    assetUrl,
    assetName,
    commitSha: sub.catalog_commit_sha,
    input: {
      levelId: sub.level_id,
      levelName,
      levelCreator,
      videoUrl: sub.video_url,
      macroAuthor: sub.macro_author,
      recorder: sub.recorder,
      fps: sub.fps,
      downloadLink: assetUrl,
      addedAt: todayIso(),
    },
  };
}

async function uploadPublication(
  supabase: PublishClient,
  sub: TrustedSubmission,
  levelName: string,
): Promise<UploadResult> {
  const submissionId = sub.submission_id;
  const state = "not_started";
  try {
    const file = await downloadSubmissionObject(sub.submitted_by, sub.submission_id);
    if (!file.ok) {
      await noteError(supabase, submissionId, "uploading", "storage read failed");
      return {
        ok: false,
        state,
        stage: "uploading",
        error: "The submitted file could not be read from storage. Nothing was published.",
      };
    }

    // Revalidate the bytes themselves. They passed this at submission time,
    // but this is the last moment before they become permanently public.
    const check = checkReplay(file.bytes, sub.recorder);
    if (!check.ok) {
      await noteError(supabase, submissionId, "validating", "macro revalidation failed");
      return {
        ok: false,
        state,
        stage: "validating",
        error: `That file no longer validates as a macro: ${check.error} Nothing was published.`,
      };
    }

    const tag = sub.release_tag ?? currentReleaseTagFor(sub.level_id);

    // Reuse the release recorded earlier if there is one; otherwise find or
    // create it. createLevelRelease absorbs the two-admins-same-new-level
    // race by re-reading the tag.
    let releaseId = sub.release_id;
    if (!releaseId) {
      const existing = await getReleaseByTag(tag);
      const release = existing ?? (await createLevelRelease(tag, levelName, sub.level_id));
      releaseId = release.id;
    }

    const digest = sha256Hex(file.bytes);
    const candidates = assetCandidates({
      macroAuthor: sub.macro_author,
      levelName,
      recorder: sub.recorder,
    });

    /*
     * RESERVE, THEN UPLOAD.
     *
     * The name is written to the database BEFORE the upload, so a crash
     * between the two is recoverable: the retry arrives holding the same
     * reserved name and adopts the asset rather than creating a second one.
     *
     * Recovering by content alone would be wrong. Two different submissions
     * can hold byte-identical files, and the second adopting the first one's
     * asset would make it skip its own catalog entry and finalise having
     * published nothing.
     *
     * The loop exists for the case where the reservation goes stale because
     * another publication took that name in between.
     */
    let uploadedAsset = null as Awaited<ReturnType<typeof uploadMacroAsset>> | null;
    let reserved = sub.asset_name ?? null;

    for (let attempt = 0; attempt < 6; attempt++) {
      if (!reserved) {
        const existing = await listReleaseAssets(releaseId);
        reserved = firstFreeName(candidates, existing);
        if (!reserved) {
          throw new Error("Could not find a free filename for this macro");
        }
      }

      const { error: intentErr } = await supabase.rpc("record_publish_intent", {
        p_id: submissionId,
        p_release_id: releaseId,
        p_release_tag: tag,
        p_asset_name: reserved,
        p_asset_sha256: digest,
      });
      if (intentErr) {
        const tagRejected = intentErr.code === "23514" && intentErr.message.includes("publish_tag_shape");
        await noteError(supabase, submissionId, "uploading", tagRejected
          ? "Database rejected the versioned GitHub release tag."
          : "Could not reserve a GitHub asset filename.");
        return {
          ok: false,
          state,
          stage: "uploading",
          error: tagRejected
            ? "The database rejected the release tag. Apply migration 0027 and retry."
            : "The publisher could not save the filename reservation. Retry is safe.",
        };
      }

      const result = await uploadMacroAsset(releaseId, reserved, file.bytes);
      if ("taken" in result) {
        // Somebody else claimed that exact name. Choose the next free one.
        reserved = null;
        continue;
      }
      uploadedAsset = result;
      break;
    }

    if (!uploadedAsset || "taken" in uploadedAsset) {
      return {
        ok: false,
        state,
        stage: "uploading",
        error: "Could not reserve a filename for this macro. Retry is safe.",
      };
    }

    // Record IMMEDIATELY. Everything above this line is now public and
    // irreversible; a crash before this write is exactly what the reserved
    // name above makes recoverable.
    const { error: recErr } = await supabase.rpc("record_publish_asset", {
      p_id: submissionId,
      p_release_id: releaseId,
      p_release_tag: tag,
      p_asset_id: uploadedAsset.asset.id,
      p_asset_name: uploadedAsset.asset.name,
      p_asset_url: uploadedAsset.asset.browser_download_url,
      p_asset_sha256: digest,
    });
    if (recErr) {
      return {
        ok: false,
        state,
        stage: "uploading",
        error:
          "The file was uploaded to GitHub but recording it failed. Retry: the publisher will find and reuse the existing upload rather than creating a duplicate.",
      };
    }

    return { assetUrl: uploadedAsset.asset.browser_download_url, assetName: uploadedAsset.asset.name };
  } catch (e) {
    const msg = githubErrorMessage(e);
    await noteError(supabase, submissionId, "uploading", msg);
    return { ok: false, state, stage: "uploading", error: `${msg} Nothing was finalised.` };
  }
}

function publicationProgress(publication: PreparedPublication): PublishProgress {
  const { state, assetUrl, assetName, commitSha } = publication;
  return {
    ok: true,
    state,
    stage: state === "asset_uploaded" ? "committing" : "waiting-for-production",
    assetUrl,
    assetName,
    commitSha,
  };
}

async function commitPublications(
  supabase: PublishClient,
  publications: PreparedPublication[],
): Promise<Map<string, Preparation>> {
  const results = new Map<string, Preparation>();
  const pending = publications.filter((item) => item.input !== null);
  for (const item of publications) {
    if (!item.input) results.set(item.submissionId, item);
  }
  if (!pending.length) return results;

  for (let attempt = 1; attempt <= MAX_CATALOG_ATTEMPTS; attempt++) {
    let sha: string | null;
    let applied: PreparedPublication[];
    try {
      const current = await getCatalogFile();
      let catalog = current.text;
      let changed = false;
      applied = [];
      for (const item of pending) {
        const update = applyPublication(catalog, item.input!);
        if (!update.ok) {
          await noteError(supabase, item.submissionId, "committing", update.error);
          results.set(item.submissionId, {
            ok: false,
            state: item.state,
            stage: "committing",
            error: update.error,
          });
          continue;
        }
        applied.push(item);
        if (update.changed) {
          catalog = update.json;
          changed = true;
        }
      }
      if (!applied.length) return results;

      if (changed) {
        const first = applied[0].input!;
        const message = applied.length === 1
          ? `Add ${first.levelName} macro by ${first.macroAuthor}`
          : `Publish ${applied.length} macros`;
        ({ commitSha: sha } = await commitCatalog(catalog, current.sha, message));
      } else {
        // A previous attempt wrote the catalog before recording its SHA.
        sha = await getLatestCatalogCommitSha();
      }
    } catch (e) {
      if (isConcurrencyConflict(e) && attempt < MAX_CATALOG_ATTEMPTS) continue;
      const message = isBranchProtectionRefusal(e)
        ? "GitHub refused the catalog commit. Check the branch rules for the publisher on main."
        : `${githubErrorMessage(e)} The macro file is already uploaded and can be retried safely.`;
      await Promise.all(pending.map(async (item) => {
        if (results.has(item.submissionId)) return;
        await noteError(supabase, item.submissionId, "committing", message);
        results.set(item.submissionId, { ok: false, state: item.state, stage: "committing", error: message });
      }));
      return results;
    }

    await Promise.all(applied.map(async (item) => {
      const commitSha = sha ?? item.commitSha;
      const recorded = commitSha && await supabase.rpc("record_publish_commit", {
        p_id: item.submissionId,
        p_commit_sha: commitSha,
      });
      results.set(item.submissionId, recorded && !recorded.error
        ? { ...item, state: "catalog_committed", commitSha, input: null }
        : {
            ok: false,
            state: item.state,
            stage: "committing",
            error: "The catalog contains the macro but the commit could not be recorded. Retry from Processing.",
          });
    }));
    return results;
  }
  return results;
}

async function verifyProduction(
  supabase: PublishClient,
  publication: PreparedPublication,
  isLive: ReturnType<typeof productionCheck>,
): Promise<Preparation> {
  const { submissionId, assetUrl, commitSha, state } = publication;

  /* ---------------- 3. wait for production ---------------- */

  if (state === "catalog_committed") {
    const expected = commitSha;
    if (!expected) {
      return {
        ok: false,
        state,
        stage: "waiting-for-production",
        error: "No commit was recorded for this publication. This needs manual attention.",
      };
    }

    // ONE check. Vercel takes a couple of minutes, and a serverless request
    // must not sit and sleep through it. The admin UI polls this again.
    const live = await isLive(expected, assetUrl);
    if (!live) {
      return publicationProgress(publication);
    }

    const { error: e4 } = await supabase.rpc("record_publish_live", { p_id: submissionId });
    if (e4) {
      return {
        ok: false,
        state,
        stage: "waiting-for-production",
        error: "Production is serving the catalog but the state could not be recorded. Retry.",
        commitSha: expected,
      };
    }
    return { ...publication, state: "live_verified" };
  }

  return publication;
}

async function cleanUpPublication(
  submissionId: string,
  data: unknown,
  onResultNotification?: Notify,
): Promise<void> {
  const finish = parseFinishEnvelope(data);
  if (finish.storagePath) {
    const { deleteSubmissionObjectByPath } = await import("@/lib/supabase/storage-admin");
    const cleaned = await deleteSubmissionObjectByPath(finish.storagePath);
    if (!cleaned.ok) console.error("[publish] orphaned object after publishing", { id: submissionId });
  }

  if (finish.notificationId && onResultNotification) {
    try {
      await onResultNotification(finish.notificationId);
    } catch {
      // The email stays queued for retry.
    }
  }
}

function finishedPublication(publication: PreparedPublication): PublishProgress {
  return { ...publicationProgress(publication), state: "finished", stage: "published", finished: true };
}

async function finishPublication(
  supabase: PublishClient,
  publication: PreparedPublication,
  onResultNotification?: Notify,
): Promise<PublishProgress> {
  const { submissionId, assetUrl, assetName, commitSha, state } = publication;

  /* ---------------- 4. finalise ---------------- */

  if (state === "live_verified") {
    const { data: finishData, error: finErr } = await supabase.rpc("finish_processing", {
      p_id: submissionId,
    });

    if (finErr) {
      /*
       * AMBIGUOUS FAILURE.
       *
       * finish_processing deletes the submission and writes the notification in
       * one transaction. An error here means one of two very different things:
       *
       *   a) it genuinely did not run, so the row is still there; or
       *   b) it committed and the RESPONSE was lost, so the row is gone.
       *
       * Guessing is not acceptable in either direction. Reporting (b) as a
       * failure sends an admin looking for a problem that does not exist, and
       * reporting (a) as success would abandon a real submission.
       *
       * So: ask. Re-reading the row costs one query and answers it exactly.
       *
       * The inference is sound only because of what THIS invocation already
       * established from the database, not from the browser: begin_publish
       * returned this submission as status = 'processing' with publish state
       * live_verified, moments ago. For a row in that state the lifecycle
       * leaves exactly one way to disappear:
       *
       *   - reject_submission and withdraw_submission both match on
       *     status = 'pending', so neither can touch a processing row;
       *   - release_processing now refuses once publishing has started;
       *   - submissions has no client delete policy at all;
       *   - finish_processing is the only remaining path, and it requires
       *     live_verified, which is exactly the state we read.
       *
       * The one other way a row can vanish is the account being deleted, which
       * cascades. That is vanishingly unlikely mid-publish, and even then the
       * macro really is published: the asset and the catalog commit are already
       * live, which is what "finished" means to the person reading this screen.
       */
      const gone = await submissionIsGone(supabase, submissionId);

      if (!gone) {
        // (a) The row is still there, so nothing was finalised. Safe to retry,
        // and the retry will skip straight back to this step.
        await noteError(supabase, submissionId, "finalising", "finish_processing failed");
        return {
          ok: false,
          state,
          stage: "finalising",
          error:
            "The macro is published and live, but closing the submission failed. Nothing was lost. Press Retry to finish it.",
          assetUrl,
          assetName,
          commitSha,
        };
      }

      await sendMacroAnnouncement(submissionId);

      // (b) The row is gone, so the transaction did commit and only the
      // response was lost. The submitter already has their notification. There
      // is nothing left to do and nothing to retry.
      return {
        ok: true,
        state: "finished",
        stage: "published",
        assetUrl,
        assetName,
        commitSha,
        finished: true,
        // The private object may not have been swept, because the code that
        // does that never ran. It is an invisible orphan in an unlistable
        // bucket, which is this project's accepted trade.
        note: "Already completed. The confirmation was lost in transit, not the work.",
      };
    }

    // Row and notification are already committed. Deleting the private object
    // is best effort: a failure leaves an invisible orphan in an unlistable
    // bucket, which is the trade this project has always preferred over a
    // visible row pointing at a missing file.
    await sendMacroAnnouncement(submissionId);

    await cleanUpPublication(submissionId, finishData, onResultNotification);
    return finishedPublication(publication);
  }

  return { ok: true, state, stage: "waiting-for-production", assetUrl, assetName, commitSha };
}

/** Prepare, commit and check production for a single submission. */
export async function runPublish(
  supabase: PublishClient,
  submissionId: string,
  onResultNotification?: Notify,
): Promise<PublishProgress> {
  const prepared = await preparePublication(supabase, submissionId, "single");
  if (!("submissionId" in prepared)) return prepared;
  const committed = (await commitPublications(supabase, [prepared])).get(submissionId)!;
  if (!("submissionId" in committed)) return committed;
  const live = await verifyProduction(supabase, committed, productionCheck());
  return "submissionId" in live ? finishPublication(supabase, live, onResultNotification) : live;
}

export async function preparePublishBatch(
  supabase: PublishClient,
  ids: string[],
  claim: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>,
): Promise<PublishProgress[]> {
  const uploads = new Map<string, Promise<UploadResult>>();
  const withRelease: WithRelease = (levelId, work) => {
    // Same-level uploads share a release and filename namespace.
    const upload = (uploads.get(levelId) ?? Promise.resolve()).catch(() => undefined).then(work);
    uploads.set(levelId, upload);
    return upload;
  };

  return Promise.all(ids.map(async (id) => {
    try {
      const claimed = await claim(id);
      if (!claimed.ok) return { ...claimed, state: "not_started", stage: "validating" };
      const result = await preparePublication(supabase, id, "upload", withRelease);
      return "submissionId" in result ? publicationProgress(result) : result;
    } catch {
      return {
        ok: false,
        state: "not_started",
        stage: "uploading",
        error: "The request was interrupted. Resume it from Processing.",
      };
    }
  }));
}

export async function commitPublishBatch(
  supabase: PublishClient,
  ids: string[],
): Promise<PublishProgress[]> {
  const items = await Promise.all(ids.map((id) => preparePublication(supabase, id, "commit")));
  const prepared = items.filter((item): item is PreparedPublication => "submissionId" in item);
  const committed = await commitPublications(supabase, prepared);
  return items.map((item) => {
    const result = "submissionId" in item ? committed.get(item.submissionId)! : item;
    return "submissionId" in result ? publicationProgress(result) : result;
  });
}

export async function finishPublishBatch(
  supabase: PublishClient,
  ids: string[],
  onResultNotification?: Notify,
): Promise<PublishProgress[]> {
  const isLive = productionCheck();
  const checked = await Promise.all(ids.map(async (id) => {
    const item = await preparePublication(supabase, id, "finalise");
    return "submissionId" in item ? verifyProduction(supabase, item, isLive) : item;
  }));

  const ready = checked.filter((item): item is PreparedPublication => "submissionId" in item);
  const waiting = checked.some((item) => !("submissionId" in item) && item.ok);
  if (waiting || !ready.length) {
    return checked.map((item) => "submissionId" in item ? publicationProgress(item) : item);
  }

  // Closing the submissions, writing their results and enqueuing the group
  // for Discord happen in one transaction. The cron can retry the whole embed.
  const { data, error } = await supabase.rpc("finish_processing_batch", {
    p_ids: ready.map((item) => item.submissionId),
  });
  if (error) {
    // As with the single-submission finish, a lost response after a commit is
    // recoverable by checking that the previously verified rows disappeared.
    const closed = await Promise.all(ready.map((item) => submissionIsGone(supabase, item.submissionId)));
    if (!closed.every(Boolean)) {
      return checked.map((item) => "submissionId" in item
        ? { ...publicationProgress(item), ok: false, stage: "finalising", error: "Could not close the batch. Resume it from Processing." }
        : item);
    }
  }

  const envelopes = data as Record<string, unknown> | null;
  await Promise.all([
    sendMacroAnnouncement(ready[0].submissionId),
    ...ready.map((item) => cleanUpPublication(item.submissionId, envelopes?.[item.submissionId], onResultNotification)),
  ]);
  return checked.map((item) => "submissionId" in item ? finishedPublication(item) : item);
}
