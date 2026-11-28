export const advertisingStorageKey = "gdmacros:advertising";
export const advertisingEnvironment = process.env.NEXT_PUBLIC_VERCEL_ENV;
export const advertisingPreviewOverride = process.env.NEXT_PUBLIC_BANNER_AD_PREVIEW === "1";

export function isAdvertisingAvailable(hostname: string) {
  return advertisingPreviewOverride || advertisingEnvironment === "preview"
    || (!advertisingEnvironment && hostname.endsWith(".vercel.app"));
}

export const sponsorUnits = {
  "social-bar": {
    title: "Sponsored messages",
    description: "Adsterra may show sponsored messages over this page.",
    script: "https://bauval.org/14/3d00ebdf72cf7cf183b3f4b93719f821",
    placement: "body",
  },
  popunder: {
    title: "Popunder ads",
    description: "An interaction on this page may open an advertisement in a separate browser tab.",
    script: "https://abscloud.org/1/74474ae927f2c5a8b4f589562f34c798",
    placement: "head",
  },
} as const;

export const sponsorOffer = "https://araplhn.org/4/ea211452db949e2098e956b53d8c8dec";
