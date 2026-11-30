"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCurrentStaff } from "@/lib/admin";
import { sendSubmissionResultBestEffort } from "@/lib/actions/submissionResultEmail";
import { startProcessing } from "@/lib/actions/submissions";
import {
  commitPublishBatch,
  finishPublishBatch,
  preparePublishBatch,
  runPublish,
  type PublishProgress,
} from "@/lib/publish/publisher";
import { scheduleTrialModLogDelivery, trialModStaffClient } from "@/lib/trialMod";

type PublishClient = Parameters<typeof runPublish>[0];

async function withPublisher<T>(run: (supabase: PublishClient) => Promise<T>): Promise<T | { error: string }> {
  const staff = await getCurrentStaff();
  if (!staff) return { error: "You do not have permission to do that." };

  const supabase = staff.role === "trial_mod" ? trialModStaffClient(staff.id) : await createClient();
  if (!supabase) return { error: "Publishing is unavailable right now." };

  try {
    return await run(supabase);
  } finally {
    if (staff.role === "trial_mod") scheduleTrialModLogDelivery(staff.id);
  }
}

export async function publishMacro(id: string): Promise<PublishProgress> {
  const result = await withPublisher((supabase) => runPublish(supabase, id, sendSubmissionResultBestEffort));
  if (!("ok" in result)) return { ...result, ok: false, state: "not_started", stage: "validating" };

  // Only once the submission is actually gone does the queue need refreshing.
  // Revalidating mid-publish would unmount the modal that is driving it, which
  // is the 2D bug this project already paid for once.
  if (result.finished) {
    revalidatePath("/admin");
    revalidatePath("/submissions");
    revalidatePath("/notifications");
  }

  return result;
}

async function runBatchAction(
  ids: string[],
  run: (supabase: PublishClient, ids: string[]) => Promise<PublishProgress[]>,
  maxItems = 1000,
) {
  return withPublisher(async (supabase) => {
    if (!Array.isArray(ids) || !ids.length || ids.length > maxItems || new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
      return { error: "Invalid publishing selection." };
    }
    return { results: await run(supabase, ids) };
  });
}

export async function prepareMacroBatch(ids: string[]) {
  return runBatchAction(ids, (supabase, items) => preparePublishBatch(supabase, items, startProcessing), 5);
}

export async function commitMacroBatch(ids: string[]) {
  return runBatchAction(ids, commitPublishBatch);
}

export async function finishMacroBatch(ids: string[]) {
  return runBatchAction(ids, (supabase, items) => finishPublishBatch(supabase, items, sendSubmissionResultBestEffort));
}

export interface PublishStateView {
  state: "none" | "not_started" | "asset_uploaded" | "catalog_committed" | "live_verified";
  assetName: string | null;
  assetUrl: string | null;
  commitSha: string | null;
  lastError: string | null;
  lastErrorStage: string | null;
  attempts: number;
}

/**
 * Reads the recorded publish state WITHOUT doing any work.
 *
 * This is what the publishing screen calls when it opens. It matters that it is
 * separate from `publishMacro`: opening a modal must never upload a file. The
 * admin decides when publishing starts, and that decision is a button press.
 */
export async function getPublishState(
  id: string,
): Promise<PublishStateView | { error: string }> {
  const staff = await getCurrentStaff();
  if (!staff) return { error: "You do not have permission to do that." };
  const supabase = staff.role === "trial_mod" ? trialModStaffClient(staff.id) : await createClient();
  if (!supabase) return { error: "Publishing is unavailable right now." };

  const { data, error } = await supabase.rpc("get_publish_state", { p_id: id });
  if (error) return { error: "The publishing status could not be read." };

  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        state: PublishStateView["state"];
        asset_name: string | null;
        asset_url: string | null;
        catalog_commit_sha: string | null;
        last_error: string | null;
        last_error_stage: string | null;
        attempts: number;
      }
    | undefined;

  // No row simply means nothing has been attempted yet.
  if (!row) {
    return {
      state: "none",
      assetName: null,
      assetUrl: null,
      commitSha: null,
      lastError: null,
      lastErrorStage: null,
      attempts: 0,
    };
  }

  return {
    state: row.state,
    assetName: row.asset_name,
    assetUrl: row.asset_url,
    commitSha: row.catalog_commit_sha,
    lastError: row.last_error,
    lastErrorStage: row.last_error_stage,
    attempts: row.attempts ?? 0,
  };
}

/**
 * The polling call, used while waiting for production to pick up the commit.
 *
 * Deliberately the same function underneath. Waiting for a deployment can take
 * minutes and a serverless request must not sit and sleep through it, so the
 * admin's browser asks again every few seconds instead. Each call does one
 * cheap check of the live domain, and finalises the moment it matches.
 */
export async function checkPublishProgress(id: string): Promise<PublishProgress> {
  return publishMacro(id);
}
