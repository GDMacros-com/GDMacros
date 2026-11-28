"use client";

import { useEffect, useState } from "react";
import { XIcon } from "./icons";

export default function AdBlockNotice({ onDismiss }: { onDismiss: () => void }) {
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    function checkScriptError(event: Event) {
      const script = event.target;
      if (script instanceof HTMLScriptElement && script.dataset.gdmAdUnit === "true") {
        setUnavailable(true);
      }
    }
    document.addEventListener("error", checkScriptError, true);

    // Test cosmetic filtering with an empty element. Resource filtering is
    // detected from the real ad script, without any extra network requests.
    const probe = document.createElement("div");
    probe.className = "ad-banner ad-slot adsbox adsbygoogle";
    probe.setAttribute("aria-hidden", "true");
    Object.assign(probe.style, { position: "absolute", left: "-9999px", width: "2px", height: "2px" });
    document.body.appendChild(probe);

    const timer = window.setTimeout(() => {
      if (!probe.isConnected || probe.offsetWidth === 0 || probe.offsetHeight === 0
        || window.getComputedStyle(probe).visibility === "hidden") {
        setUnavailable(true);
      }
      probe.remove();
    }, 150);

    return () => {
      window.clearTimeout(timer);
      probe.remove();
      document.removeEventListener("error", checkScriptError, true);
    };
  }, []);

  if (!unavailable) return null;

  return (
    <aside aria-label="Advertising reminder" className="fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-50 ml-auto flex max-w-[380px] items-start gap-3 rounded-xl border border-border bg-surface p-4 text-text shadow-xl sm:right-5 sm:bottom-5">
      <div role="status" className="min-w-0 flex-1">
        <p className="text-sm font-bold">Ads may be blocked</p>
        <p className="mt-1 text-[13px] leading-relaxed text-text-dim">
          If you use an ad blocker, please allow ads for GDMacros and reload this page. Ads help pay for hosting.
        </p>
      </div>
      <button
        type="button"
        aria-label="Dismiss ad blocker reminder"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
        onClick={onDismiss}
      >
        <XIcon className="h-4 w-4" />
      </button>
    </aside>
  );
}
