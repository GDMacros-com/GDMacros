"use client";

import { sponsorOffer, sponsorUnits } from "@/lib/advertising";
import { useAdvertisingChoice } from "./AdvertisingPreferences";

const linkClass = "rounded-xl border border-border bg-surface-2 px-3 py-2 text-[13px] font-medium text-text-dim hover:border-accent/50 hover:text-text";

export default function SponsorOptions({ basePath }: { basePath: string }) {
  if (useAdvertisingChoice() !== "allowed") return null;

  return (
    <section id="sponsors" className="card mt-10 p-5">
      <h2 className="text-[17px] font-bold text-text">Sponsored offers</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-text-dim">
        These optional links open in a new tab. The popunder page may open an additional advertisement tab.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <a href={sponsorOffer} target="_blank" rel="sponsored noopener" className={linkClass}>
          View sponsor offer
        </a>
        {Object.entries(sponsorUnits).map(([format, unit]) => (
          <a key={format} href={`${basePath}/about/sponsored/${format}`} target="_blank" rel="noopener" className={linkClass}>
            {unit.title}
          </a>
        ))}
      </div>
    </section>
  );
}
