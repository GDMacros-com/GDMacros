"use client";

import { useEffect, useRef, useState } from "react";
import { useAdvertisingChoice } from "./AdvertisingPreferences";

const units = {
  homepage: { width: 300, height: 250, key: "40ee6b5689f7e7c0c786ea0a7929d1ba" },
  installDesktop: { width: 160, height: 600, key: "79a65f15f45e41f834389f765355f998" },
  installMobile: { width: 320, height: 50, key: "f05a13c90851214c3e5504c716269b3a" },
} as const;

type BannerUnit = (typeof units)[keyof typeof units];
type Placement = "homepage" | "install";

function chooseUnit(placement: Placement): BannerUnit | null {
  const width = document.documentElement.clientWidth;
  if (placement === "homepage") return width >= units.homepage.width ? units.homepage : null;
  if (width >= 1024) return units.installDesktop;
  return width >= units.installMobile.width ? units.installMobile : null;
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
    <aside aria-label="Advertisement" className={placement === "homepage"
      ? "-mx-4 my-6 text-center sm:mx-0"
      : "-mx-4 my-5 shrink-0 self-center text-center sm:mx-0 lg:order-last lg:ml-8 lg:mt-8 lg:self-start"}>
      <p className="mb-2 text-[11px] font-medium text-muted">Advertisement</p>
      <div ref={slotRef} className="mx-auto" style={{ width: banner.width, minHeight: banner.height }} />
    </aside>
  );
}

export default function BannerAd({ placement = "homepage" }: { placement?: Placement }) {
  return useAdvertisingChoice() === "allowed" ? <ActiveBanner placement={placement} /> : null;
}
