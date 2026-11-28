"use client";

import { useEffect, useRef, useState } from "react";
import { useAdvertisingChoice } from "./AdvertisingPreferences";

const units = {
  catalog: { width: 300, height: 250, key: "40ee6b5689f7e7c0c786ea0a7929d1ba" },
  downloadDesktop: { width: 160, height: 600, key: "79a65f15f45e41f834389f765355f998" },
  downloadCompact: { width: 320, height: 50, key: "f05a13c90851214c3e5504c716269b3a" },
} as const;

type BannerUnit = (typeof units)[keyof typeof units];
type Placement = "catalog" | "download";

function chooseUnit(placement: Placement): BannerUnit | null {
  const width = document.documentElement.clientWidth;
  if (placement === "catalog") return width >= units.catalog.width ? units.catalog : null;
  if (width >= 1152) return units.downloadDesktop;
  return width >= units.downloadCompact.width ? units.downloadCompact : null;
}

function ActiveBanner({ placement }: { placement: Placement }) {
  const [banner] = useState(() => chooseUnit(placement));
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot || !banner) return;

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
  }, [banner]);

  if (!banner) return null;

  return (
    <aside aria-label="Advertisement" className={banner === units.downloadDesktop
      ? "my-7 text-center min-[1152px]:absolute min-[1152px]:top-20 min-[1152px]:left-full min-[1152px]:my-0 min-[1152px]:ml-6"
      : "-mx-4 my-7 text-center sm:mx-0"}>
      <p className="mb-2 text-[11px] font-medium text-muted">Advertisement</p>
      <div ref={slotRef} className="mx-auto" style={{ width: banner.width, minHeight: banner.height }} />
    </aside>
  );
}

export default function BannerAd({ placement }: { placement: Placement }) {
  return useAdvertisingChoice() === "allowed" ? <ActiveBanner placement={placement} /> : null;
}
