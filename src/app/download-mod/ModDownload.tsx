"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { DownloadIcon } from "@/components/icons";
import geodeButton from "./images/geode-button.png";
import geodeSettings from "./images/geode-settings.png";
import installFromFile from "./images/install-from-file.png";
import modFile from "./images/mod-file.png";
import restartNow from "./images/restart-now.png";

const downloads = [
  { platform: "Windows", repository: "GDMMod-Windows", file: "gdmacros.public.geode" },
  { platform: "Android", repository: "GDMMod-Android", file: "gdmacros.public-android.geode" },
  { platform: "iOS", repository: "GDMMod-IOS", file: "gdmacros.public-ios.geode" },
];

const steps = [
  { title: "Open Geode from the Geometry Dash main menu", image: geodeButton, alt: "The Geode icon is in the bottom row of the Geometry Dash main menu." },
  { title: "Open Geode settings", image: geodeSettings, alt: "Look for the gear icon in the lower-left corner of the Geode mod list." },
  { title: "Choose Install from File", image: installFromFile, alt: "Install from File is to the right of Copy Mods List in Geode settings." },
  { title: "Select the .geode file you downloaded", image: modFile, alt: "The file picker shows a downloaded GDMacros package." },
  { title: "Restart Geometry Dash", image: restartNow, alt: "Restart Now appears at the bottom center of the Geode mod list." },
];

export default function ModDownload() {
  const [showGuide, setShowGuide] = useState(false);
  const guideHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (showGuide) guideHeading.current?.focus();
  }, [showGuide]);

  return (
    <>
      <div className="mt-6 grid max-w-xl gap-3 sm:grid-cols-3">
        {downloads.map(({ platform, repository, file }) => {
          const releaseUrl = `https://github.com/GDMacros-com/${repository}/releases/latest`;
          return (
            <div key={platform} className="flex flex-col items-stretch gap-2 text-center">
              <a
                href={`${releaseUrl}/download/${file}`}
                onClick={() => setShowGuide(true)}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-accent-hover"
              >
                <DownloadIcon aria-hidden="true" className="h-4 w-4" />
                Download for {platform}
              </a>
              <a
                href={releaseUrl}
                aria-label={`View ${platform} release on GitHub`}
                className="text-sm font-medium text-accent-soft hover:underline"
              >
                View release
              </a>
            </div>
          );
        })}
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
