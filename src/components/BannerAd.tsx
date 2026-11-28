"use client";

import { useEffect, useRef } from "react";
import { useAdvertisingChoice } from "./AdvertisingPreferences";

const banner = { width: 300, height: 250, key: "40ee6b5689f7e7c0c786ea0a7929d1ba" } as const;

export default function BannerAd() {
  const choice = useAdvertisingChoice();
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = slotRef.current;
    if (choice !== "allowed" || !slot || !window.matchMedia("(min-width: 300px)").matches) return;

    const options = { ...banner, format: "iframe", params: {} };
    const page = window as Window & { atOptions?: typeof options };
    const script = document.createElement("script");
    script.setAttribute("data-cfasync", "false");
    script.src = `https://bauval.org/22/${banner.key}`;
    script.async = false;

    let active = true;
    // Let React finish effect setup before inserting the vendor script.
    queueMicrotask(() => {
      if (!active) return;
      page.atOptions = options;
      slot.appendChild(script);
    });

    return () => {
      active = false;
      slot.replaceChildren();
      if (page.atOptions === options) delete page.atOptions;
    };
  }, [choice]);

  if (choice !== "allowed") return null;

  return (
    <aside aria-label="Advertisement" className="-mx-4 my-6 hidden text-center min-[300px]:block sm:mx-0">
      <p className="mb-2 text-[11px] font-medium text-muted">Advertisement</p>
      <div ref={slotRef} className="mx-auto" style={{ width: banner.width, minHeight: banner.height }} />
    </aside>
  );
}
