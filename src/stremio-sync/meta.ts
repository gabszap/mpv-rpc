import axios from "axios";
import { appendSyncLog } from "./sync";

const CINEMETA_BASE_URL = "https://v3-cinemeta.strem.io";

const videoIdCache = new Map<string, { videoIds: string[]; fetchedAt: number }>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type VideoInfo = {
    id: string;
    title: string | null;
    season: number;
    episode: number;
};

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
    const { data } = await axios.get(`${CINEMETA_BASE_URL}/meta/${type}/${imdbId}.json`, {
        timeout: 5_000,
        ...(signal ? { signal } : {}),
    });
    const meta = data?.meta;
    if (meta?.id !== imdbId || meta.type !== type || typeof meta.name !== "string" || !meta.name.trim()) return null;
    if (
        meta.behaviorHints?.isLive === true ||
        (type === "movie" &&
            (videoId !== imdbId ||
                (meta.behaviorHints?.defaultVideoId && meta.behaviorHints.defaultVideoId !== videoId))) ||
        (type === "series" &&
            (!Array.isArray(meta.videos) ||
                !meta.videos.some((video: { id?: unknown } | null) => video?.id === videoId)))
    ) {
        return null;
    }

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

    // Check cache
    const cached = videoIdCache.get(imdbId);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.videoIds;
    }

    try {
        const url = `${CINEMETA_BASE_URL}/meta/series/${imdbId}.json`;
        const response = await axios.get(url, {
            timeout: 10000,
            validateStatus: () => true,
            ...(signal ? { signal } : {}),
        });

        const info = response.data?.meta;
        if (
            response.status !== 200 ||
            !Array.isArray(info?.videos) ||
            (info.id !== undefined && info.id !== imdbId) ||
            (info.type !== undefined && info.type !== "series")
        ) {
            appendSyncLog({
                step: "meta-fetch",
                result: "failed",
                reason: `HTTP ${response.status}`,
                imdbId,
                timestamp: new Date().toISOString(),
            });
            return null;
        }

        const videos: VideoInfo[] = info.videos
            .filter((v: { id?: string } | null) => typeof v?.id === "string" && v.id.startsWith(`${imdbId}:`))
            .map((v: { id: string; title?: string; season?: number; episode?: number }) => ({
                id: v.id,
                title: v.title ?? null,
                season: v.season ?? 0,
                episode: v.episode ?? 0,
            }));

        const videoIds = videos.map((v) => v.id);

        appendSyncLog({
            step: "meta-fetch",
            result: "success",
            imdbId,
            videoCount: videoIds.length,
            timestamp: new Date().toISOString(),
        });

        if (new Set(videoIds).size !== videoIds.length) return null;
        if (videoIds.length > 0) {
            videoIdCache.set(imdbId, { videoIds, fetchedAt: Date.now() });
        }

        return videoIds.length > 0 ? videoIds : null;
    } catch (error) {
        appendSyncLog({
            step: "meta-fetch",
            result: "error",
            reason: error instanceof Error ? error.message : "unknown",
            imdbId,
            timestamp: new Date().toISOString(),
        });
        return null;
    }
}
