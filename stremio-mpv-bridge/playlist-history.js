const { alignWatched } = require("./shared/stremio-watched");

const STREMIO_API = "https://api.strem.io/api";
const CINEMETA = "https://v3-cinemeta.strem.io";
const VIDEO_ID = /^(tt\d+):\d+:\d+$/;

function hasBoundCredentials(profile) {
    return (
        typeof profile?.profileId === "string" &&
        /^[\w.:-]{1,128}$/.test(profile.profileId) &&
        typeof profile.authKey === "string" &&
        profile.authKey.length > 0 &&
        profile.authKey.length <= 2048
    );
}

function verifyCatalogVideoIds(ids, videoId) {
    if (
        !Array.isArray(ids) ||
        ids.length > 10_000 ||
        !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128) ||
        new Set(ids).size !== ids.length ||
        !ids.includes(videoId)
    )
        return null;
    return ids;
}

async function getCatalog(target, signal) {
    const { libraryItemId, videoId } = target;
    const response = await fetch(`${CINEMETA}/meta/series/${libraryItemId}.json`, { signal });
    if (!response.ok) return null;
    const { meta } = await response.json();
    if (meta?.id !== libraryItemId || meta.type !== "series" || !Array.isArray(meta.videos)) return null;
    return verifyCatalogVideoIds(
        meta.videos.map((video) => video?.id),
        videoId,
    );
}

async function readStremio(method, body, signal) {
    const response = await fetch(`${STREMIO_API}/${method}`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.error ? null : (data?.result ?? null);
}

async function readPlaylistHistory(profile, target) {
    if (
        !hasBoundCredentials(profile) ||
        typeof target?.videoId !== "string" ||
        target.videoId.length > 128 ||
        typeof target.libraryItemId !== "string" ||
        VIDEO_ID.exec(target.videoId)?.[1] !== target.libraryItemId
    )
        return null;

    const signal = AbortSignal.timeout(3_500);
    const { authKey, profileId } = profile;
    try {
        const user = await readStremio("getUser", { type: "GetUser", authKey }, signal);
        if (user?._id !== profileId) return null;
        const result = await readStremio(
            "datastoreGet",
            {
                authKey,
                collection: "libraryItem",
                ids: [target.libraryItemId],
                all: false,
            },
            signal,
        );
        if (!Array.isArray(result) || result.length > 1) return null;
        if (result.length === 0) return { watchedVideoIds: [], videoIds: null };
        const [item] = result;
        if (
            item?._id !== target.libraryItemId ||
            item.type !== "series" ||
            !item.state ||
            Array.isArray(item.state) ||
            typeof item.state !== "object" ||
            (item.removed === true && item.temp !== true)
        )
            return null;
        const { watched } = item.state;
        if (watched == null || watched === "") return { watchedVideoIds: [], videoIds: null };
        if (typeof watched !== "string") return null;
        const videoIds = await getCatalog(target, signal);
        if (!videoIds) return null;
        const flags = alignWatched(watched, videoIds);
        return { watchedVideoIds: videoIds.filter((_, index) => flags[index]), videoIds };
    } catch {
        return null;
    }
}

module.exports = { readPlaylistHistory, verifyCatalogVideoIds };
