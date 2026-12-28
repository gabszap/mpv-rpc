// Click handler that resolves streams for the current content and sends them to MPV.

import { catalogEpisodes, getSeriesEpisodeVideoId, selectFollowingEpisodes } from "../../shared/playlist-selection.js";
import {
    CINEMETA_URL,
    createStremioMetadataResolver,
    parseSeriesVideoPosition,
} from "../../shared/stremio-metadata.js";
import { checkServer, readPlaylistHistory, sendToMPV } from "./bridge-api.js";
import { createConfigModal } from "./config-modal.js";
import { log } from "./logging.js";
import { readActiveStremioProfile, sameStremioProfile } from "./profile-auth.js";
import { readStremioPreferences, settings } from "./settings.js";
import { buildStreamUrl, fetchStreamList, mapWithConcurrency, STREAM_FETCH_CONCURRENCY } from "./stream-fetch.js";
import { extractReleaseGroup, findBestStream } from "./stream-selection.js";
import { notify, showNowPlayingWidget, showResumeDialog, showToast } from "./toasts.js";
import { isRealImdbId, parseCurrentURL } from "./url-parser.js";

const metadata = createStremioMetadataResolver({
    request: async (url) => {
        const response = await gmRequest(url, 3000);
        return response.kind === "response" && response.status === 200 ? JSON.parse(response.body) : null;
    },
});
let playbackRequest = null;

// ==================== MAIN LOGIC ====================
export async function handleMPVClick(e) {
    e.preventDefault();
    e.stopPropagation();

    const activeProviders = settings.providers.filter((p) => p.enabled && p.url);
    if (activeProviders.length === 0) {
        createConfigModal();
        return;
    }

    const route = window.location.hash;
    if (playbackRequest?.route === route && !playbackRequest.navigation.signal.aborted) return;
    playbackRequest?.navigation.abort();
    const btn = document.getElementById("stremio-mpv-btn");
    btn.classList.add("loading");

    const content = parseCurrentURL();
    if (content) Object.assign(content, readStremioPreferences());
    const profile = readActiveStremioProfile();
    const navigation = new AbortController();
    playbackRequest = { route, navigation };
    const cancel = () => navigation.abort();
    window.addEventListener("hashchange", cancel);
    const isCurrent = () =>
        !navigation.signal.aborted &&
        window.location.hash === route &&
        sameStremioProfile(profile, readActiveStremioProfile());

    try {
        if (!content?.episode) {
            showToast("Please select an episode", "error");
            return;
        }
        if (!(await checkServer())) {
            showToast("Server offline! (npm start)", "error");
            return;
        }

        if (!isCurrent()) return;

        const limit =
            settings.playlistMode === "all" ? 50 : settings.playlistMode === "single" ? 0 : settings.extraEpisodes;
        const modeText =
            settings.playlistMode === "all"
                ? "Load All"
                : settings.playlistMode === "single"
                  ? "Single"
                  : `Batch | Extra: ${settings.extraEpisodes}`;
        notify(`Mode: ${modeText}`, "info");

        let meta = await resolveRouteMetadata(content, activeProviders, limit, isCurrent, navigation.signal);
        if (!isCurrent()) return;
        let watched = null;
        const nativeCatalog = !isRealImdbId(content.libraryItemId);
        if (content.playlistHistoryMode === "unwatched" && (nativeCatalog || limit > 0)) {
            const history = nativeCatalog || meta.length ? await readPlaylistHistory(profile, content) : null;
            if (!isCurrent()) return;
            const knownEpisodes = nativeCatalog ? catalogEpisodes(history?.videoIds, content.streamId) : [];
            if (knownEpisodes.length) {
                const titles = new Map(meta.map(({ videoId, title }) => [videoId, title]));
                meta = knownEpisodes.map((episode) => ({ ...episode, title: titles.get(episode.videoId) }));
                content.catalogVideoIds = history.videoIds;
                content.mappingVerified = content.libraryItemId !== content.streamId;
            }
            if (history && (!nativeCatalog || knownEpisodes.length)) {
                watched = new Set(history.watchedVideoIds);
            } else if (limit > 0) {
                notify("Stremio history unavailable. Queuing episodes in order.", "info");
            }
        }
        const playlist = await collectStreams(content, limit, meta, isCurrent, watched);
        if (!isCurrent()) return;

        if (playlist.length === 0) {
            showToast("No streams found", "error");
            return;
        }

        await openStremioPlaylist(playlist, content, isCurrent);
    } catch (error) {
        if (!isCurrent()) return;
        log("Error:", error);
        showToast(error.message, "error");
    } finally {
        window.removeEventListener("hashchange", cancel);
        if (playbackRequest?.navigation === navigation) {
            playbackRequest = null;
            btn.classList.remove("loading");
        }
    }
}

async function openStremioPlaylist(playlist, content, isCurrent, requireProfile = false) {
    const profileBound = await sendToMPV(playlist, content, isCurrent);
    if (!isCurrent()) return;
    if (requireProfile && !profileBound) {
        showToast("MPV opened, but the Stremio profile could not be linked.", "error");
        return;
    }
    showToast(`Opening ${playlist.length} item(s) in MPV`, "success");
    if (profileBound && content.stremioSettings.resume === "ask") showResumeDialog();
    showNowPlayingWidget(playlist[0].title || content.name || "Unknown Video");
}

// The settings checkbox explicitly identifies the episode represented by the
// manual URL. Apply the same profile, metadata, and per-session settings as normal playback.
export async function openStremioDirectLink(url, route) {
    if (window.location.hash !== route) throw new Error("The selected Stremio episode changed. Reopen Settings.");
    const content = parseCurrentURL();
    if (!content?.episode) throw new Error("Select the episode in Stremio before linking a URL.");
    const profile = readActiveStremioProfile();
    if (!profile) throw new Error("Sign in to Stremio before linking a URL to an episode.");
    Object.assign(content, readStremioPreferences());

    const navigation = new AbortController();
    const cancel = () => navigation.abort();
    window.addEventListener("hashchange", cancel);
    const isCurrent = () =>
        !navigation.signal.aborted &&
        window.location.hash === route &&
        sameStremioProfile(profile, readActiveStremioProfile());
    try {
        const providers = settings.providers.filter((provider) => provider.enabled && provider.url);
        await resolveRouteMetadata(content, providers, 0, isCurrent, navigation.signal);
        if (!isCurrent()) throw new Error("The selected episode or Stremio profile changed.");
        if (
            content.nameSource !== "metadata-by-id" ||
            (content.seriesId !== content.streamId && !content.mappingVerified)
        ) {
            throw new Error("Could not verify the selected Stremio episode.");
        }

        const season = String(content.season).padStart(2, "0");
        const episode = String(content.episode).padStart(2, "0");
        const episodeTitle = content.episodeTitle ? ` - ${content.episodeTitle}` : "";
        await openStremioPlaylist(
            [
                {
                    url,
                    title: `${content.name} S${season}E${episode}${episodeTitle}`,
                    streamId: content.streamId,
                    videoId: content.videoId,
                    season: content.season,
                    episode: content.episode,
                },
            ],
            content,
            isCurrent,
            true,
        );
    } finally {
        window.removeEventListener("hashchange", cancel);
    }
}

async function resolveRouteMetadata(content, providers, limit, isCurrent, signal) {
    const { seriesId, streamId, imdbId, videoId } = content;
    const read = (baseUrl, id) => metadata.read({ baseUrl, id, type: "series", videoId, signal });
    const readNativeMeta = async () => {
        for (const provider of providers) {
            if (!isCurrent()) return null;
            const result = await read(provider.url, seriesId);
            if (result.status === "verified") return result;
        }
        return null;
    };
    const [native, stream] = await Promise.all([
        seriesId !== streamId || !imdbId ? readNativeMeta() : null,
        imdbId && (seriesId === streamId || limit > 0) ? read(CINEMETA_URL, imdbId) : null,
    ]);
    if (!isCurrent()) return [];
    const streamMeta = stream?.status === "verified" ? stream.meta : null;
    const fallback = !streamMeta && imdbId && seriesId === streamId ? await readNativeMeta() : null;
    if (!isCurrent()) return [];
    const nativeMeta = native?.meta ?? fallback?.meta;
    // The IMDb series can be an aggregate across multiple anime entries.
    const titleMeta = nativeMeta ?? (seriesId === streamId ? streamMeta : null);
    if (typeof titleMeta?.name === "string" && titleMeta.name.trim()) {
        content.name = titleMeta.name.trim();
        content.nameSource = "metadata-by-id";
        content.metadataOrigin = nativeMeta ? "addon" : "cinemeta";
    }
    content.mappingVerified = Boolean(nativeMeta && seriesId !== streamId);
    if (native?.meta) content.catalogVideoIds = native.meta.videos.map((video) => video?.id);
    const videos = (nativeMeta ?? streamMeta)?.videos ?? [];
    for (const video of videos) {
        const videoTitle = typeof video?.title === "string" ? video.title : video?.name;
        if (video?.id === videoId && typeof videoTitle === "string" && videoTitle.trim()) {
            content.episodeTitle = videoTitle.trim();
        }
    }
    return videos.flatMap((video) => {
        const position = parseSeriesVideoPosition(video?.id, streamId);
        const videoTitle = typeof video?.title === "string" ? video.title : video?.name;
        return position?.season > 0 ? [{ ...position, videoId: video.id, title: videoTitle }] : [];
    });
}

async function collectStreams(content, limit, discoveredEpisodes, isCurrent, watched) {
    const items = [];
    const seenKeys = new Set();

    const addItem = (item) => {
        const key = `${item.season}:${item.episode}`;
        if (seenKeys.has(key)) {
            log(`Skipping duplicate episode ${key}`);
            return false;
        }
        seenKeys.add(key);
        items.push(item);
        return true;
    };

    let inferredGroup = null;

    const fetchWithProviders = async (season, ep, videoId) => {
        for (const p of settings.providers) {
            if (!isCurrent()) return null;
            if (!p.enabled || !p.url) continue;
            log(`Trying ${p.name || p.id} for S${season}E${ep}...`);
            const providerSeriesId = content.streamId || content.imdbId || content.seriesId;
            if (!providerSeriesId) continue;

            const selectedVideoId = videoId ?? getSeriesEpisodeVideoId(providerSeriesId, season, ep);
            const streams = await fetchStreams(p.url, providerSeriesId, season, ep, selectedVideoId);
            const streamItem = findBestStream(streams, season, ep, inferredGroup, content.name);
            if (streamItem) {
                if (!inferredGroup && streamItem.title) {
                    inferredGroup = extractReleaseGroup(streamItem.title);
                }
                log(`Found on ${p.name || p.id}`);
                return {
                    ...streamItem,
                    imdbId: content.imdbId,
                    streamId: providerSeriesId,
                    videoId: selectedVideoId,
                    season: season,
                    episode: ep,
                    type: content.type,
                };
            }
        }
        return null;
    };

    notify(`Fetching S${content.season}E${content.episode}...`);
    const firstItem = await fetchWithProviders(content.season, content.episode, content.videoId);
    if (!firstItem || !isCurrent()) return [];
    addItem(firstItem);

    if (content.type === "series" && limit > 0) {
        if (discoveredEpisodes.length > 0) {
            const sameSeasonEpisodes = discoveredEpisodes.filter((ep) => ep.season === content.season);
            if (sameSeasonEpisodes.length > 0) {
                content.episodesInSeason = sameSeasonEpisodes.length;
            }

            const nextEpisodes = selectFollowingEpisodes(discoveredEpisodes, content, limit, watched);

            // Fetch only as many candidates as are still needed, in catalog order.
            for (let start = 0; start < nextEpisodes.length && items.length <= limit && isCurrent(); ) {
                const batch = nextEpisodes.slice(start, start + limit + 1 - items.length);
                const nextItems = await mapWithConcurrency(batch, STREAM_FETCH_CONCURRENCY, async (ep) => {
                    notify(`Fetching S${ep.season}E${ep.episode}${ep.title ? ` - ${ep.title}` : ""}...`);
                    return fetchWithProviders(ep.season, ep.episode, ep.videoId);
                });
                for (const item of nextItems) {
                    if (item) addItem(item);
                }
                start += batch.length;
            }
        } else {
            // Fallback: sequential episode increment
            log("No series meta available, falling back to sequential episode increment");
            let failures = 0;
            for (let i = 1; i <= limit; i++) {
                if (!isCurrent()) return [];
                const nextEp = content.episode + i;
                notify(`Fetching S${content.season}E${nextEp}...`);
                const nextItem = await fetchWithProviders(content.season, nextEp);
                if (nextItem) {
                    const added = addItem(nextItem);
                    if (added) failures = 0;
                } else {
                    log(`Episode ${nextEp} not found on any provider.`);
                    failures++;
                    if (settings.playlistMode === "all" && failures >= 3) {
                        log("Too many consecutive failures, stopping search.");
                        break;
                    }
                }
            }
        }
    }
    return items;
}

function gmRequest(url, timeoutMs) {
    return new Promise((resolve) => {
        GM_xmlhttpRequest({
            method: "GET",
            url,
            timeout: timeoutMs,
            onload: (r) => {
                if (r.status !== 200) {
                    log(`Stream fetch returned status ${r.status}`);
                }
                resolve({ kind: "response", status: r.status, body: r.responseText });
            },
            onerror: () => {
                log("Stream fetch error");
                resolve({ kind: "error" });
            },
            ontimeout: () => {
                log(`Stream fetch timeout after ${timeoutMs} ms`);
                resolve({ kind: "timeout" });
            },
        });
    });
}

async function fetchStreams(baseUrl, id, season, episode, videoId) {
    const url = buildStreamUrl(baseUrl, id, season, episode, videoId);
    return fetchStreamList(url, gmRequest, {
        onRetry: (attempt, attempts) =>
            notify(`Retrying stream fetch for S${season}E${episode} (attempt ${attempt}/${attempts})...`),
        onSlow: () => notify(`Still waiting for S${season}E${episode}: this provider is slow...`),
    });
}
