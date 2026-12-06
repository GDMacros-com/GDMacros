"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { DownloadIcon } from "@/components/icons";
import geodeButton from "./images/geode-button.png";
import geodeSettings from "./images/geode-settings.png";
import installFromFile from "./images/install-from-file.png";
import modFile from "./images/mod-file.png";
import restartNow from "./images/restart-now.png";

const latestRelease = "https://github.com/GDMacros-com/GDMacros-mod/releases/latest";
const steps = [
  { title: "Click the Geode Button.", image: geodeButton, alt: "The Geode icon is in the bottom row of the Geometry Dash main menu." },
  { title: "Click the Settings Button On The Bottom Left", image: geodeSettings, alt: "Look for the gear icon in the lower-left corner of the Geode mod list." },
  { title: "Click the Install From File Button", image: installFromFile, alt: "Install From File is to the right of Copy Mods List in Geode settings." },
  { title: "Add the GDMacros Mod", image: modFile, alt: "Select the downloaded file named gdmacros.public.geode." },
  { title: "Click the Restart Now Button", image: restartNow, alt: "Restart Now appears at the bottom center of the Geode mod list." },
];

export default function ModDownload() {
  const [showGuide, setShowGuide] = useState(false);
  const guideHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (showGuide) guideHeading.current?.focus();
  }, [showGuide]);

  return (
    <>
      <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-3">
        <a
          href={`${latestRelease}/download/gdmacros.public.geode`}
          onClick={() => setShowGuide(true)}
          className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-accent-hover"
        >
          <DownloadIcon aria-hidden="true" className="h-4 w-4" />
          Download Latest .geode
        </a>
        <a href={latestRelease} className="text-sm font-medium text-accent-soft hover:underline">
          View release on GitHub
        </a>
      </div>

      {showGuide && (
        <section className="mt-9" aria-labelledby="installation-guide">
          <h2
            id="installation-guide"
            ref={guideHeading}
            tabIndex={-1}
            className="scroll-mt-20 text-xl font-bold text-text"
          >
            How to install the mod
          </h2>
          <ol role="list" className="mt-4 space-y-4">
            {steps.map(({ title, image, alt }, index) => (
              <li key={title} className="card p-3 sm:p-4">
                <h3 className="mb-3 flex items-center gap-2.5 text-sm font-semibold text-text sm:text-[15px]">
                  <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent/15 text-accent-soft">
                    {index + 1}
                  </span>
                  {title}
                </h3>
                <Image src={image} alt={alt} className="block h-auto max-w-full rounded-lg" />
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
