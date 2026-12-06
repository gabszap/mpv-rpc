// Click handler that resolves streams for the current content and sends them to MPV.

import { checkServer, sendToMPV } from "./bridge-api.js";
import { createConfigModal } from "./config-modal.js";
import { log } from "./logging.js";
import { readActiveStremioProfile, sameStremioProfile } from "./profile-auth.js";
import { settings } from "./settings.js";
import { buildStreamUrl, fetchStreamList, mapWithConcurrency, STREAM_FETCH_CONCURRENCY } from "./stream-fetch.js";
import { extractReleaseGroup, findBestStream } from "./stream-selection.js";
import { notify, showNowPlayingWidget, showToast } from "./toasts.js";
import { parseCurrentURL } from "./url-parser.js";

const CINEMETA_URL = "https://v3-cinemeta.strem.io";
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

        const meta = await resolveRouteMetadata(content, activeProviders, limit, isCurrent);
        if (!isCurrent()) return;
        const playlist = await collectStreams(content, limit, meta, isCurrent);
        if (!isCurrent()) return;

        if (playlist.length === 0) {
            showToast("No streams found", "error");
            return;
        }

        await sendToMPV(playlist, content, isCurrent);
        showToast(`Opening ${playlist.length} item(s) in MPV`, "success");
        showNowPlayingWidget(playlist[0].title || content.name || "Unknown Video");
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

async function fetchSeriesMeta(baseUrl, id, videoId) {
    const response = await gmRequest(`${baseUrl}/meta/series/${id}.json`, 3000);
    if (response.kind !== "response" || response.status !== 200) return null;
    try {
        const { meta } = JSON.parse(response.body);
        if (meta?.id !== id || meta.type !== "series" || !Array.isArray(meta.videos)) return null;
        if (!meta.videos.some((video) => video?.id === videoId)) return null;
        return meta;
    } catch {
        return null;
    }
}

async function resolveRouteMetadata(content, providers, limit, isCurrent) {
    const { seriesId, streamId, imdbId, videoId } = content;
    const readNativeMeta = async () => {
        for (const provider of providers) {
            if (!isCurrent()) return null;
            const meta = await fetchSeriesMeta(provider.url, seriesId, videoId);
            if (meta) return meta;
        }
        return null;
    };
    const [nativeMeta, streamMeta] = await Promise.all([
        seriesId !== streamId || !imdbId ? readNativeMeta() : null,
        imdbId && (seriesId === streamId || limit > 0) ? fetchSeriesMeta(CINEMETA_URL, imdbId, videoId) : null,
    ]);
    // The IMDb series can be an aggregate across multiple anime entries.
    const titleMeta = nativeMeta ?? (seriesId === streamId ? streamMeta : null);
    if (typeof titleMeta?.name === "string" && titleMeta.name.trim()) {
        content.name = titleMeta.name.trim();
        content.nameSource = "metadata-by-id";
    }
    content.mappingVerified = Boolean(nativeMeta && seriesId !== streamId);
    if (nativeMeta) content.catalogVideoIds = nativeMeta.videos.map((video) => video?.id);
    const videos = (nativeMeta ?? streamMeta)?.videos ?? [];
    for (const video of videos) {
        if (video?.id === videoId && typeof video.title === "string") {
            content.episodeTitle = video.title;
        }
    }
    return videos.flatMap((video) => {
        if (typeof video?.id !== "string" || !video.id.startsWith(`${streamId}:`)) return [];
        const position = video.id
            .slice(streamId.length + 1)
            .split(":")
            .map(Number);
        if (position.length === 1 && streamId.startsWith("kitsu:")) position.unshift(1);
        const [season, episode] = position;
        return position.length === 2 &&
            season > 0 &&
            episode > 0 &&
            Number.isSafeInteger(season) &&
            Number.isSafeInteger(episode)
            ? [{ season, episode, title: video.title }]
            : [];
    });
}

async function collectStreams(content, limit, discoveredEpisodes, isCurrent) {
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

    const fetchWithProviders = async (season, ep) => {
        for (const p of settings.providers) {
            if (!isCurrent()) return null;
            if (!p.enabled || !p.url) continue;
            log(`Trying ${p.name || p.id} for S${season}E${ep}...`);
            const providerSeriesId = content.streamId || content.imdbId || content.seriesId;
            if (!providerSeriesId) continue;

            const streams = await fetchStreams(p.url, providerSeriesId, season, ep);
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
                    season: season,
                    episode: ep,
                    type: content.type,
                };
            }
        }
        return null;
    };

    notify(`Fetching S${content.season}E${content.episode}...`);
    const firstItem = await fetchWithProviders(content.season, content.episode);
    if (!firstItem || !isCurrent()) return [];
    addItem(firstItem);

    if (content.type === "series" && limit > 0) {
        if (discoveredEpisodes.length > 0) {
            const sameSeasonEpisodes = discoveredEpisodes.filter((ep) => ep.season === content.season);
            if (sameSeasonEpisodes.length > 0) {
                content.episodesInSeason = sameSeasonEpisodes.length;
            }

            // Filter to episodes after the current one
            const nextEpisodes = discoveredEpisodes
                .filter((ep) => {
                    if (ep.season == null || ep.episode == null) return false;
                    if (ep.season > content.season) return true;
                    if (ep.season === content.season && ep.episode > content.episode) return true;
                    return false;
                })
                .sort((a, b) => {
                    if (a.season !== b.season) return a.season - b.season;
                    return a.episode - b.episode;
                })
                .slice(0, limit);

            // The episodes are independent, so fetch a few at a time instead of one after
            // the other (each request to a slow provider takes around 10 seconds). Results
            // keep the episode order.
            const nextItems = await mapWithConcurrency(nextEpisodes, STREAM_FETCH_CONCURRENCY, async (ep) => {
                notify(`Fetching S${ep.season}E${ep.episode}${ep.title ? ` - ${ep.title}` : ""}...`);
                return fetchWithProviders(ep.season, ep.episode);
            });
            nextEpisodes.forEach((ep, index) => {
                const nextItem = nextItems[index];
                if (nextItem) {
                    addItem(nextItem);
                } else {
                    log(`Episode S${ep.season}E${ep.episode} not found on any provider.`);
                }
            });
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

async function fetchStreams(baseUrl, id, season, episode) {
    const url = buildStreamUrl(baseUrl, id, season, episode);
    return fetchStreamList(url, gmRequest, {
        onRetry: (attempt, attempts) =>
            notify(`Retrying stream fetch for S${season}E${episode} (attempt ${attempt}/${attempts})...`),
        onSlow: () => notify(`Still waiting for S${season}E${episode}: this provider is slow...`),
    });
}
