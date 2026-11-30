"use client";

import { useRef, useState } from "react";
import { commitMacroBatch, finishMacroBatch, prepareMacroBatch } from "@/lib/actions/publish";
import type { AdminRow } from "./ReviewQueue";

type ItemState = "waiting" | "uploading" | "prepared" | "committing" | "production" | "done" | "failed";

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export default function BulkPublishPanel({
  rows,
  onFinished,
  onDismiss,
  onRunningChange,
}: {
  rows: AdminRow[];
  onFinished: () => void;
  onDismiss: () => void;
  onRunningChange: (running: boolean) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [states, setStates] = useState<Record<string, ItemState>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const stopRequested = useRef(false);

  function setItem(id: string, state: ItemState, error?: string) {
    setStates((current) => ({ ...current, [id]: state }));
    if (error) setErrors((current) => ({ ...current, [id]: error }));
  }

  async function run() {
    setConfirming(false);
    setRunning(true);
    onRunningChange(true);
    setErrors({});
    setStates(Object.fromEntries(rows.map((row) => [row.id, "waiting" as ItemState])));
    stopRequested.current = false;

    setStopping(false);
    const ready: string[] = [];
    let active: string[] = [];
    try {
      // Keep the upload requests bounded. Releases for different levels can
      // upload concurrently, while the server orders files for the same level.
      for (let offset = 0; offset < rows.length; offset += 5) {
        if (stopRequested.current) return;
        active = rows.slice(offset, offset + 5).map((row) => row.id);
        active.forEach((id) => setItem(id, "uploading"));
        try {
          const prepared = await prepareMacroBatch(active);
          active.forEach((id, index) => {
            const result = "results" in prepared ? prepared.results?.[index] : undefined;
            if (result?.ok) {
              ready.push(id);
              setItem(id, "prepared");
            } else {
              setItem(id, "failed", result?.error ?? prepared.error ?? "The file could not be prepared.");
            }
          });
        } catch {
          active.forEach((id) => setItem(id, "failed", "The upload request was interrupted. Check Processing."));
        }
      }

      if (stopRequested.current || !ready.length) return;
      active = ready;
      active.forEach((id) => setItem(id, "committing"));
      const committed = await commitMacroBatch(active);
      active = active.filter((id, index) => {
        const result = "results" in committed ? committed.results?.[index] : undefined;
        if (result?.ok) {
          setItem(id, "production");
          return true;
        }
        setItem(id, "failed", result?.error ?? committed.error ?? "The catalog could not be committed.");
        return false;
      });

      for (let attempt = 0; active.length && attempt < 120; attempt++) {
        if (stopRequested.current) return;
        const checked = await finishMacroBatch(active);
        active = active.filter((id, index) => {
          const result = "results" in checked ? checked.results?.[index] : undefined;
          if (result?.finished) {
            setItem(id, "done");
            return false;
          }
          if (result?.ok) return true;
          setItem(id, "failed", result?.error ?? checked.error ?? "Publishing stopped. Resume it from Processing.");
          return false;
        });
        if (active.length && attempt < 119 && !stopRequested.current) await sleep(7_500);
      }
      active.forEach((id) => setItem(id, "failed", "Timed out waiting for production. Resume it from Processing."));
    } catch {
      active.forEach((id) => setItem(id, "failed", "The request was interrupted. Check Processing."));
    } finally {
      setRunning(false);
      onRunningChange(false);
      onFinished();
    }
  }

  const hasResults = Object.keys(states).length > 0;
  const completed = Object.values(states).filter((state) => state === "done").length;
  const failed = Object.values(states).filter((state) => state === "failed").length;

  return (
    <section className="mb-4 rounded-xl border border-accent/30 bg-accent/5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[13.5px] font-bold text-text">Bulk publish {rows.length} selected</p>
          <p className="mt-1 max-w-xl text-[12px] leading-relaxed text-muted">
            Uploads the selected files and publishes them in one catalog update. Keep this page open until production is verified.
          </p>
        </div>
        {!running && !confirming && !hasResults && (
          <button type="button" onClick={() => setConfirming(true)} className="rounded-xl bg-accent px-4 py-2.5 text-[13px] font-bold text-white hover:bg-accent-hover">Publish selected</button>
        )}
        {running && (
          <button type="button" disabled={stopping} onClick={() => { stopRequested.current = true; setStopping(true); }} className="rounded-lg border border-border px-3 py-2 text-[12.5px] font-semibold text-muted hover:text-text">
            {stopping ? "Stopping…" : "Stop after current step"}
          </button>
        )}
        {!running && hasResults && (
          <button type="button" onClick={() => { setStates({}); setErrors({}); onDismiss(); }} className="rounded-lg border border-border px-3 py-2 text-[12.5px] font-semibold text-muted hover:text-text">Close</button>
        )}
      </div>

      {confirming && (
        <div className="mt-4 border-t border-border-soft pt-4">
          <p className="text-[12.5px] leading-relaxed text-text-dim">
            The selected macros will become public together. Once verified in production, they will be announced in one Discord message. Continue?
          </p>
          <div className="mt-3 flex gap-2.5">
            <button type="button" onClick={() => void run()} className="rounded-lg bg-accent px-3.5 py-2 text-[12.5px] font-bold text-white">Yes, publish all</button>
            <button type="button" onClick={() => setConfirming(false)} className="text-[12.5px] text-muted hover:text-text">Cancel</button>
          </div>
        </div>
      )}

      {hasResults && (
        <div className="mt-4 border-t border-border-soft pt-4">
          <div className="mb-3 flex gap-4 text-[11.5px] text-muted"><span>{completed} completed</span><span>{failed} failed</span></div>
          {!running && stopping && completed + failed < rows.length && (
            <p className="mb-3 text-[12px] text-muted">Stopped. Open Processing to resume any submissions already claimed.</p>
          )}
          <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
            {rows.map((row) => (
              <div key={row.id} className="flex items-start justify-between gap-4 rounded-lg bg-surface-2/60 px-3 py-2 text-[12px]">
                <div className="min-w-0">
                  <p translate="no" className="notranslate truncate font-semibold text-text-dim">{row.level_name}</p>
                  {errors[row.id] && <p className="mt-0.5 text-rose">{errors[row.id]}</p>}
                </div>
                <span className={`shrink-0 font-semibold capitalize ${states[row.id] === "done" ? "text-green" : states[row.id] === "failed" ? "text-rose" : "text-accent-soft"}`}>{(states[row.id] ?? "waiting").replace("production", "waiting for production")}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
