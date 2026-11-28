"use client";

import { useEffect, useRef, useState } from "react";
import { useAdvertisingChoice } from "./AdvertisingPreferences";

const unit = "cdc19a582d320221b559bdc757864fb7";
const desktopWidth = "(min-width: 768px)";

// This unit is configured as a four-column row in Adsterra.
function ActiveNativeBanner() {
  const [fitsDesktop, setFitsDesktop] = useState(() => window.matchMedia(desktopWidth).matches);
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = slotRef.current;
    if (!fitsDesktop || !slot) return;

    const desktop = window.matchMedia(desktopWidth);
    function handleNarrowScreen(event: MediaQueryListEvent) {
      if (!event.matches) setFitsDesktop(false);
    }
    desktop.addEventListener("change", handleNarrowScreen);

    const script = document.createElement("script");
    script.async = true;
    script.fetchPriority = "high";
    script.setAttribute("data-cfasync", "false");
    script.src = `https://bauval.org/21/${unit}`;
    let active = true;
    queueMicrotask(() => {
      if (active) slot.prepend(script);
    });

    return () => {
      active = false;
      script.remove();
      desktop.removeEventListener("change", handleNarrowScreen);
    };
  }, [fitsDesktop]);

  if (!fitsDesktop) return null;

  return (
    <aside aria-label="Advertisements" className="my-6">
      <p className="mb-2 text-center text-[11px] font-medium text-muted">Advertisements</p>
      <div ref={slotRef}>
        <div id={`container-${unit}`} />
      </div>
    </aside>
  );
}

export default function NativeBannerAd() {
  return useAdvertisingChoice() === "allowed" ? <ActiveNativeBanner /> : null;
}
