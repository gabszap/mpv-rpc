const { alignWatched } = require("./shared/stremio-watched");
const { catalogEpisodes } = require("./shared/playlist-selection");
const {
    CINEMETA_URL,
    getSeriesVideoRoot,
    readStremioMetadata,
    stremioMetadataUrl,
    verifyCatalogVideoIds,
} = require("./shared/stremio-metadata");

const STREMIO_API = "https://api.strem.io/api";
const MAX_ADDON_CATALOGS = 8;

function hasBoundCredentials(profile) {
    return (
        typeof profile?.profileId === "string" &&
        /^[\w.:-]{1,128}$/.test(profile.profileId) &&
        typeof profile.authKey === "string" &&
        profile.authKey.length > 0 &&
        profile.authKey.length <= 2048
    );
}

async function getCinemetaCatalog(target, signal) {
    const url = stremioMetadataUrl(CINEMETA_URL, "series", target.libraryItemId);
    if (!url) return null;
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const { status, meta } = readStremioMetadata(await response.json(), {
        type: "series",
        id: target.libraryItemId,
        videoId: target.videoId,
    });
    if (status !== "verified") return null;
    return verifyCatalogVideoIds(
        meta.videos.map((video) => video?.id),
        target.videoId,
    );
}

function hasSeriesMeta(manifest, id) {
    return (
        Array.isArray(manifest?.resources) &&
        manifest.resources.some((resource) => {
            if (resource !== "meta" && resource?.name !== "meta") return false;
            const { types, idPrefixes: prefixes } = typeof resource === "string" ? manifest : resource;
            return (
                Array.isArray(types) &&
                types.includes("series") &&
                (prefixes == null ||
                    (Array.isArray(prefixes) &&
                        prefixes.some((prefix) => typeof prefix === "string" && id.startsWith(prefix))))
            );
        })
    );
}

function addonMetaUrl(transportUrl, libraryItemId) {
    const manifest = typeof transportUrl === "string" ? URL.parse(transportUrl) : null;
    if (
        manifest?.protocol !== "https:" ||
        manifest.username ||
        manifest.password ||
        !manifest.pathname.endsWith("/manifest.json")
    ) {
        return null;
    }
    manifest.pathname = manifest.pathname.slice(0, -"/manifest.json".length) || "/";
    return stremioMetadataUrl(manifest.href, "series", libraryItemId);
}

// Stremio Core sorts watched positions by explicit season, episode and release time.
// Missing fields sort first. A video ID's numeric suffix does not set this order.
function nativeWatchedOrder(videos, videoId) {
    const ids = verifyCatalogVideoIds(
        videos.map((video) => video?.id),
        videoId,
    );
    if (!ids) return null;
    const ordered = [];
    for (const video of videos) {
        const { id, season, episode, released } = video;
        const hasPosition = season != null || episode != null;
        if (
            hasPosition &&
            [season, episode].some((number) => !Number.isInteger(number) || number < 0 || number > 0xffffffff)
        ) {
            return null;
        }
        const releaseTime = released == null ? -Infinity : Date.parse(released);
        if (released != null && (typeof released !== "string" || !Number.isFinite(releaseTime))) return null;
        ordered.push({ id, season: hasPosition ? season : -1, episode: hasPosition ? episode : -1, releaseTime });
    }
    const compare = (a, b) =>
        a.season - b.season ||
        a.episode - b.episode ||
        (a.releaseTime === b.releaseTime ? 0 : a.releaseTime < b.releaseTime ? -1 : 1);
    ordered.sort(compare);
    if (ordered.some((video, index) => index > 0 && compare(ordered[index - 1], video) === 0)) return null;
    return ordered.map(({ id }) => id);
}

async function readAddonCatalog(url, target, signal) {
    const response = await fetch(url, { signal, redirect: "error" });
    if (response.status === 404 || response.status === 204) return null;
    if (!response.ok) throw new Error("Addon metadata unavailable");
    const payload = await response.json();
    if (payload?.meta == null) return null;
    const result = readStremioMetadata(payload, { id: target.libraryItemId, type: "series", videoId: target.videoId });
    const videoIds = result.status === "verified" ? nativeWatchedOrder(result.meta.videos, target.videoId) : null;
    if (!videoIds) throw new Error("Addon catalog does not match playback");
    return videoIds;
}

async function getAddonCatalog(collection, target, signal) {
    if (!Array.isArray(collection?.addons)) return null;
    const urls = [
        ...new Set(
            collection.addons
                .filter((addon) => hasSeriesMeta(addon?.manifest, target.libraryItemId))
                .map((addon) => addonMetaUrl(addon.transportUrl, target.libraryItemId)),
        ),
    ];
    if (urls.length === 0 || urls.length > MAX_ADDON_CATALOGS || urls.includes(null)) return null;
    const catalogs = (await Promise.all(urls.map((url) => readAddonCatalog(url, target, signal)))).filter(Boolean);
    const [first] = catalogs;
    return first &&
        catalogEpisodes(first, getSeriesVideoRoot(target.videoId)).length > 0 &&
        catalogs.every((ids) => ids.length === first.length && ids.every((id, index) => id === first[index]))
        ? first
        : null;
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

async function readPlaylistHistory(profile, target, isCurrent = () => true) {
    const libraryId = target?.libraryItemId;
    const root = getSeriesVideoRoot(target?.videoId);
    if (!hasBoundCredentials(profile) || typeof libraryId !== "string" || libraryId.length > 128 || !root) return null;
    const isImdbLibrary = /^tt\d+$/.test(libraryId);
    const matchesLibrary = isImdbLibrary
        ? root === libraryId
        : /^[a-z][\w-]*:\d+$/i.test(libraryId) && (root === libraryId || /^tt\d+$/.test(root));
    if (!matchesLibrary) return null;

    const signal = AbortSignal.timeout(3_500);
    const { authKey, profileId } = profile;
    const read = (method, body) =>
        isCurrent() && !signal.aborted ? readStremio(method, { ...body, authKey }, signal) : null;
    try {
        const user = await read("getUser", { type: "GetUser" });
        if (user?._id !== profileId) return null;
        const result = await read("datastoreGet", { collection: "libraryItem", ids: [libraryId], all: false });
        if (!isCurrent() || !Array.isArray(result) || result.length > 1) return null;
        const [item] = result;
        if (
            result.length > 0 &&
            (item?._id !== libraryId ||
                item.type !== "series" ||
                !item.state ||
                Array.isArray(item.state) ||
                typeof item.state !== "object" ||
                (item.removed === true && item.temp !== true))
        )
            return null;
        const watched = item?.state.watched;
        if (watched != null && typeof watched !== "string") return null;
        if (isImdbLibrary && !watched) return { watchedVideoIds: [], videoIds: null };

        const collection = isImdbLibrary
            ? null
            : await read("addonCollectionGet", { type: "AddonCollectionGet", update: false });
        if (!isCurrent()) return null;
        const videoIds = isImdbLibrary
            ? await getCinemetaCatalog(target, signal)
            : await getAddonCatalog(collection, target, signal);
        if (!isCurrent() || !videoIds) return null;
        if (!watched) return { watchedVideoIds: [], videoIds };
        const flags = alignWatched(watched, videoIds);
        return { watchedVideoIds: videoIds.filter((_, index) => flags[index]), videoIds };
    } catch {
        return null;
    }
}

module.exports = { readPlaylistHistory };
