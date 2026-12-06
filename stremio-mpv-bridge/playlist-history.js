const { alignWatched } = require("./shared/stremio-watched");
const {
    CINEMETA_URL,
    readStremioMetadata,
    stremioMetadataUrl,
    verifyCatalogVideoIds,
} = require("./shared/stremio-metadata");

const STREMIO_API = "https://api.strem.io/api";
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

async function getCatalog(target, signal) {
    const { libraryItemId, videoId } = target;
    const url = stremioMetadataUrl(CINEMETA_URL, "series", libraryItemId);
    if (!url) return null;
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const { status, meta } = readStremioMetadata(await response.json(), {
        type: "series",
        id: libraryItemId,
        videoId,
    });
    if (status !== "verified") return null;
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

module.exports = { readPlaylistHistory };
