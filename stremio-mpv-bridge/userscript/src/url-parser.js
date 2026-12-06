const SERIES_ID = /^(?:tt\d+|[a-z][\w-]*:\d+)$/i;

export function isRealImdbId(id) {
    return typeof id === "string" && /^tt\d+$/.test(id);
}

export function getRouteText() {
    return `${window.location.pathname || ""}${window.location.hash || ""}`.toLowerCase();
}

export function isPlayerRoute() {
    return /(?:^|[#/])player(?:$|[/?#])/.test(getRouteText());
}

export function isDetailRoute() {
    return getRouteText().includes("/detail/");
}

export function parseCurrentURL() {
    const path = window.location.hash.split("?")[0];
    const route = /^#\/detail\/series\/([^/]+)(?:\/([^/]+))?\/?$/.exec(path);
    if (!route) return null;

    let seriesId;
    let videoId;
    try {
        seriesId = decodeURIComponent(route[1]);
        videoId = route[2] ? decodeURIComponent(route[2]) : null;
    } catch {
        return null;
    }
    if (!SERIES_ID.test(seriesId)) return null;

    const seasonEpisode = /^(tt\d+|[a-z][\w-]*:\d+):(\d+):(\d+)$/i.exec(videoId ?? "");
    const kitsuEpisode = /^(kitsu:\d+):(\d+)$/i.exec(videoId ?? "");
    if (videoId && !seasonEpisode && !kitsuEpisode) return null;

    const streamId = seasonEpisode?.[1] ?? kitsuEpisode?.[1] ?? seriesId;
    const namespace = (id) => (isRealImdbId(id) ? "imdb" : id.split(":")[0]);
    if (namespace(seriesId) === namespace(streamId) && seriesId !== streamId) return null;

    const season = seasonEpisode ? Number(seasonEpisode[2]) : kitsuEpisode ? 1 : null;
    const episode = seasonEpisode ? Number(seasonEpisode[3]) : kitsuEpisode ? Number(kitsuEpisode[2]) : null;
    if (videoId && (!Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(episode) || episode < 1)) {
        return null;
    }

    return {
        type: "series",
        libraryItemId: seriesId,
        seriesId,
        imdbId: isRealImdbId(streamId) ? streamId : null,
        streamId,
        videoId,
        season,
        episode,
        name: null,
    };
}
