const CINEMETA_URL = "https://v3-cinemeta.strem.io";
const UNAVAILABLE = { status: "unavailable" };
const MISMATCH = { status: "mismatch" };

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stremioMetadataUrl(baseUrl, type, id) {
    if ((type !== "series" && type !== "movie") || !/^[\w.:-]{1,128}$/.test(id ?? "")) return null;
    const url = URL.parse(baseUrl);
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/meta/${type}/${id}.json`;
    url.hash = "";
    return url.href;
}

function parseSeriesVideoPosition(videoId, seriesId) {
    if (typeof videoId !== "string") return null;
    if (seriesId && !videoId.startsWith(`${seriesId}:`)) return null;
    const suffix = seriesId ? videoId.slice(seriesId.length + 1) : videoId;
    const kitsu = seriesId?.startsWith("kitsu:") && /^\d+$/.test(suffix);
    const match = kitsu ? ["", "1", suffix] : (seriesId ? /^(\d+):(\d+)$/ : /:(\d+):(\d+)$/).exec(suffix);
    if (!match) return null;
    const season = Number(match[1]);
    const episode = Number(match[2]);
    return Number.isSafeInteger(season) && Number.isSafeInteger(episode) && episode > 0 ? { season, episode } : null;
}

function getSeriesVideoRoot(videoId) {
    if (typeof videoId !== "string" || videoId.length > 128) return null;
    const root = /^(tt\d+|[a-z][\w-]*:\d+):\d+:\d+$/i.exec(videoId)?.[1] ?? /^(kitsu:\d+):\d+$/i.exec(videoId)?.[1];
    return root && parseSeriesVideoPosition(videoId, root) ? root : null;
}

function readStremioMetadata(payload, { id, type, videoId, allowInferredCatalog = false, aliases = [] }) {
    const meta = payload?.meta;
    if (!isRecord(meta)) return UNAVAILABLE;
    const roots = [id, ...aliases];
    if ((meta.id != null && !roots.includes(meta.id)) || (meta.type != null && meta.type !== type)) return MISMATCH;
    if (meta.id !== id || meta.type !== type) {
        if (!allowInferredCatalog || type !== "series" || !Array.isArray(meta.videos)) return MISMATCH;
        const videos = meta.videos.filter(
            (video) => typeof video?.id === "string" && roots.some((root) => video.id.startsWith(`${root}:`)),
        );
        return videos.length && (!videoId || videos.some((video) => video.id === videoId))
            ? { status: "catalog", meta: { videos } }
            : MISMATCH;
    }
    if (type === "series") {
        if (!Array.isArray(meta.videos) || meta.videos.length === 0) return UNAVAILABLE;
        if (videoId && !meta.videos.some((video) => video?.id === videoId)) return MISMATCH;
    } else if (
        videoId &&
        (videoId !== id || (meta.behaviorHints?.defaultVideoId && meta.behaviorHints.defaultVideoId !== videoId))
    ) {
        return MISMATCH;
    }
    return { status: "verified", meta };
}

function verifyCatalogVideoIds(ids, videoId) {
    if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 10_000 ||
        !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128) ||
        new Set(ids).size !== ids.length ||
        (videoId && !ids.includes(videoId))
    )
        return null;
    return ids;
}

function createStremioMetadataResolver({
    request,
    ttlMs = 10 * 60_000,
    failureTtlMs = 30_000,
    maxEntries = 256,
    now = () => Date.now(),
}) {
    const cache = new Map();
    return {
        clear: () => cache.clear(),
        async read({ baseUrl, id, type, videoId, allowInferredCatalog, aliases = [], signal }) {
            const url = stremioMetadataUrl(baseUrl, type, id);
            if (!url || signal?.aborted) return UNAVAILABLE;
            const key = JSON.stringify([url, Boolean(allowInferredCatalog), aliases]);
            const cached = cache.get(key);
            const fresh = cached?.until > now();
            const identity = { id, type, allowInferredCatalog, aliases };
            if (fresh) {
                const previous = readStremioMetadata(cached.payload, { ...identity, videoId });
                if (!videoId || previous.status !== "mismatch" || now() - cached.checkedAt < failureTtlMs)
                    return previous;
            }

            let payload;
            try {
                payload = await request(url, signal);
            } catch {
                payload = null;
            }
            if (signal?.aborted) return UNAVAILABLE;

            const result = readStremioMetadata(payload, identity);
            const usable = result.status === "verified" || result.status === "catalog";
            const checkedAt = now();
            cache.delete(key);
            cache.set(
                key,
                !usable && fresh
                    ? { ...cached, checkedAt }
                    : { payload, checkedAt, until: checkedAt + (usable ? ttlMs : failureTtlMs) },
            );
            if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
            return videoId && usable ? readStremioMetadata(payload, { ...identity, videoId }) : result;
        },
    };
}

module.exports = {
    CINEMETA_URL,
    createStremioMetadataResolver,
    parseSeriesVideoPosition,
    getSeriesVideoRoot,
    readStremioMetadata,
    stremioMetadataUrl,
    verifyCatalogVideoIds,
};
