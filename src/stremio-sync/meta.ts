import axios from "axios";
import {
    CINEMETA_URL,
    createStremioMetadataResolver,
    readStremioMetadata,
    stremioMetadataUrl,
    verifyCatalogVideoIds,
} from "../../stremio-mpv-bridge/shared/stremio-metadata";
import { appendSyncLog } from "./sync";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const metadata = createStremioMetadataResolver({
    ttlMs: CACHE_TTL_MS,
    request: async (url, signal) => {
        const response = await axios.get(url, {
            timeout: 10_000,
            validateStatus: () => true,
            ...(signal ? { signal } : {}),
        });
        return response.status === 200 ? response.data : null;
    },
});

export type CinemetaLibraryPreview = {
    name: string;
    poster: string;
    posterShape: "poster" | "square" | "landscape";
};

export async function fetchCinemetaLibraryPreview(
    imdbId: string,
    type: "series" | "movie",
    videoId: string,
    signal?: AbortSignal,
): Promise<CinemetaLibraryPreview | null> {
    if (!/^tt\d+$/.test(imdbId)) return null;
    const url = stremioMetadataUrl(CINEMETA_URL, type, imdbId);
    if (!url) return null;
    const { data } = await axios.get(url, {
        timeout: 5_000,
        ...(signal ? { signal } : {}),
    });
    const result = readStremioMetadata(data, { id: imdbId, type, videoId });
    if (result.status !== "verified") return null;
    const { meta } = result;
    if (typeof meta.name !== "string" || !meta.name.trim() || meta.behaviorHints?.isLive === true) return null;
    if (typeof meta.poster !== "string") return null;
    const poster = URL.parse(meta.poster);
    if (poster?.protocol !== "https:" || poster.username || poster.password) return null;
    const posterShape = meta.posterShape === "square" || meta.posterShape === "landscape" ? meta.posterShape : "poster";
    return { name: meta.name.trim(), poster: poster.href, posterShape };
}

/**
 * Fetch video IDs for a series from the Cinemeta addon.
 * Returns an ordered array of video IDs (season → episode order).
 * Returns null if the fetch fails or no videos are found.
 */
export async function fetchVideoIds(imdbId: string, signal?: AbortSignal): Promise<string[] | null> {
    if (!/^tt\d+$/.test(imdbId)) {
        return null;
    }

    const result = await metadata.read({
        baseUrl: CINEMETA_URL,
        type: "series",
        id: imdbId,
        signal,
        allowInferredCatalog: true,
    });
    const videos = "meta" in result ? (result.meta.videos ?? []) : [];
    const videoIds = verifyCatalogVideoIds(
        videos.map((video) => video?.id).filter((id) => typeof id === "string" && id.startsWith(`${imdbId}:`)),
    );
    appendSyncLog({ step: "meta-fetch", result: result.status, imdbId, videoCount: videoIds?.length ?? 0 });
    return videoIds;
}
