import { advertisingEnvironment, advertisingPreviewOverride, advertisingStorageKey, sponsorUnits } from "@/lib/advertising";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(sponsorUnits).map((format) => ({ format }));
}

export async function GET(_request: Request, { params }: RouteContext<"/about/sponsored/[format]">) {
  const { format } = await params;
  if (format !== "social-bar" && format !== "popunder") return new Response(null, { status: 404 });

  const unit = sponsorUnits[format];
  const basePath = process.env.NEXT_BASE_PATH ?? "";
  // These two formats can install listeners on the entire document. Each has a
  // standalone page so leaving it also discards the provider's listeners.
  const loader = `<script>
(() => {
  const key = ${JSON.stringify(advertisingStorageKey)};
  const available = ${advertisingPreviewOverride || advertisingEnvironment === "preview"}
    || (${!advertisingEnvironment} && location.hostname.endsWith(".vercel.app"));
  function adsAllowed() {
    try { return available && localStorage.getItem(key) === "allowed"; }
    catch { return false; }
  }
  if (!adsAllowed()) {
    document.addEventListener("DOMContentLoaded", () => {
      document.getElementById("consent-required").hidden = false;
    });
    return;
  }
  window.addEventListener("storage", (event) => {
    if ((event.key === key || event.key === null) && !adsAllowed()) location.reload();
  });
  const script = document.createElement("script");
  script.setAttribute("data-cfasync", "false");
  script.src = ${JSON.stringify(unit.script)};
  script.async = false;
  document.${unit.placement}.appendChild(script);
})();
</script>`;

  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${unit.title} | GDMacros</title>
  <style>
    body { margin: 0; color: #f5f5f7; background: #111217; font: 16px/1.55 system-ui, sans-serif; }
    main { max-width: 36rem; margin: 10vh auto 0; padding: 0 1.25rem; }
    h1 { line-height: 1.2; }
    p { color: #c0c0cd; }
    a { color: #bcb6ff; }
    a:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; }
    nav { display: flex; flex-wrap: wrap; gap: 0.75rem 1.5rem; }
  </style>
  ${unit.placement === "head" ? loader : ""}
</head>
<body>
  <main>
    <p>GDMacros</p>
    <h1>${unit.title}</h1>
    <p>${unit.description}</p>
    <p id="consent-required" hidden>Ad preferences must allow ads for this page to load a placement.</p>
    <nav aria-label="GDMacros">
      <a href="${basePath}/">Browse macros</a>
      <a href="${basePath}/about#sponsors">Sponsored offers</a>
      <a href="${basePath}/privacy#advertising">Ad preferences</a>
    </nav>
  </main>
  ${unit.placement === "body" ? loader : ""}
</body>
</html>`, {
    headers: { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex" },
  });
}
