import "server-only";

import type { LevelInput } from "@/lib/types";
import { ghFetch } from "./client";
import { CATALOG_PATH, DOWNLOADS_REPO, GITHUB_API, GITHUB_ORG, isPublisherConfigured, PRODUCTION_BRANCH, SOURCE_REPO } from "./config";
import { getCatalogFile, getLegacyCatalogFile } from "./contents";
import { getReleaseByTag, listReleaseAssets, type GhAsset } from "./releases";

const downloadsApi = `${GITHUB_API}/repos/${GITHUB_ORG}/${DOWNLOADS_REPO}`;
const sourceApi = `${GITHUB_API}/repos/${GITHUB_ORG}/${SOURCE_REPO}`;
const removalSubject = "Remove macro through admin catalog editor";
const assetTrailer = "Removed-Macro-Asset: ";

function releaseAssetPath(link: string) {
  try {
    const url = new URL(link);
    if (url.origin !== "https://github.com" || url.username || url.password) return null;
    const [, owner, repo, releases, download, encodedTag, encodedName, ...extra] = url.pathname.split("/");
    if (owner?.toLowerCase() !== GITHUB_ORG.toLowerCase() || repo?.toLowerCase() !== DOWNLOADS_REPO.toLowerCase()
      || releases !== "releases" || download !== "download" || !encodedTag || !encodedName || extra.length) return null;
    const tag = decodeURIComponent(encodedTag);
    const name = decodeURIComponent(encodedName);
    // Versioned level releases serve the editable catalog. Legacy and tool releases are separate.
    if (!/^level-\d+\.\d+-\d{1,12}$/.test(tag) || !/^[\w.-]+\.(?:gdr2?|slc)$/.test(name)) return null;
    return { tag, name };
  } catch {
    return null;
  }
}

function referencesAsset(text: string, asset: { tag: string; name: string }) {
  return (JSON.parse(text) as LevelInput[]).some((level) => level.macros?.some((macro) => {
    const link = releaseAssetPath(macro.downloadLink);
    return link?.tag === asset.tag && link.name === asset.name;
  }));
}

export async function resolveRemovedMacroAsset(link: string, updatedCatalog: string) {
  const target = releaseAssetPath(link);
  if (!target) return "unmanaged";
  if (referencesAsset(updatedCatalog, target)) return "shared";

  const release = await getReleaseByTag(target.tag);
  if (!release) return "absent";
  const assets = await listReleaseAssets(release.id);
  return assets.find((asset) => asset.name === target.name)?.id ?? "absent";
}

export function macroRemovalCommitMessage(asset: number | string) {
  return typeof asset === "number" ? `${removalSubject}\n\n${assetTrailer}${asset}` : removalSubject;
}

export async function deleteUnreferencedMacroAsset(assetId: number) {
  const url = `${downloadsApi}/releases/assets/${assetId}`;
  const { data: asset } = await ghFetch<GhAsset | null>({ url, allow404: true, timeoutMs: 8_000 });
  if (!asset) return "absent";
  const target = releaseAssetPath(asset.browser_download_url);
  if (!target) return "unmanaged";

  const [current, legacy] = await Promise.all([getCatalogFile(), getLegacyCatalogFile()]);
  if (referencesAsset(current.text, target) || referencesAsset(legacy.text, target)) return "shared";

  await ghFetch({ method: "DELETE", url, allow404: true, timeoutMs: 8_000 });
  return "deleted";
}

/** The catalog commit records the asset ID before cleanup, so maintenance can retry even if the request dies. */
export async function retryRecentMacroAssetRemovals() {
  const summary = { deleted: 0, failed: 0 };
  if (!isPublisherConfigured) return summary;

  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const params = new URLSearchParams({ path: CATALOG_PATH, sha: PRODUCTION_BRANCH, since, per_page: "100" });
  const assetIds = new Set<number>();
  for (let page = 1; ; page++) {
    params.set("page", String(page));
    const { data } = await ghFetch<{ commit: { message: string } }[]>({
      url: `${sourceApi}/commits?${params}`,
      timeoutMs: 8_000,
    });
    for (const { commit } of data) {
      const [subject, , trailer] = commit.message.trimEnd().split("\n");
      if (subject !== removalSubject || !trailer?.startsWith(assetTrailer)) continue;
      const id = Number(trailer.slice(assetTrailer.length));
      if (Number.isSafeInteger(id) && id > 0) assetIds.add(id);
    }
    if (data.length < 100) break;
  }

  for (const id of assetIds) {
    try {
      if (await deleteUnreferencedMacroAsset(id) === "deleted") summary.deleted++;
    } catch (error) {
      summary.failed++;
      console.error("[macro-assets] GitHub cleanup failed", id, error);
    }
  }
  return summary;
}
