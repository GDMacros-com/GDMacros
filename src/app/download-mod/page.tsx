import type { Metadata } from "next";
import AnimatedHeading from "@/components/AnimatedHeading";
import ModDownload from "./ModDownload";

export const metadata: Metadata = {
  title: "Download the GDMacros Mod",
  description: "Download the latest GDMacros mod for Windows, Android, or iOS and follow the Geode installation guide.",
  alternates: { canonical: "/download-mod" },
};

export default function DownloadModPage() {
  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-10 sm:px-6 sm:py-14">
      <AnimatedHeading
        text="Download the GDMacros Mod"
        className="text-[30px] leading-tight font-extrabold tracking-tight text-text sm:text-[36px]"
      />
      <p className="mt-3 text-[15px] leading-relaxed text-muted">
        Choose your platform to download the latest .geode file. You’ll need Geode installed first.
      </p>
      <ModDownload />
    </div>
  );
}
