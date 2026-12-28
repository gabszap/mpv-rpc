// ==UserScript==
// @name         Stremio MPV Bridge
// @namespace    https://github.com/gabszap/mpv-rpc
// @version      2.0.0
// @icon         https://www.stremio.com/website/stremio-purple-small.png
// @description  Open Stremio Web streams directly in MPV with playlist support
// @homepage     https://github.com/gabszap/mpv-rpc
// @updateURL    https://github.com/gabszap/mpv-rpc/raw/refs/heads/main/stremio-mpv-bridge/stremio-mpv.user.js
// @downloadURL  https://github.com/gabszap/mpv-rpc/raw/refs/heads/main/stremio-mpv-bridge/stremio-mpv.user.js
// @author       gabszap
// @match        https://web.stremio.com/*
// @grant        GM_info
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @connect      localhost
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(() => {
  var __create = Object.create;
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getProtoOf = Object.getPrototypeOf;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __commonJS = (cb, mod) => function __require() {
    try {
      return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
    } catch (e) {
      throw mod = 0, e;
    }
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
    // If the importer is in node compatibility mode or this is not an ESM
    // file that has been converted to a CommonJS file using a Babel-
    // compatible transform (i.e. "__esModule" has not been set), then set
    // "default" to the CommonJS "module.exports" for node compatibility.
    isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
    mod
  ));

  // stremio-mpv-bridge/shared/stremio-metadata.js
  var require_stremio_metadata = __commonJS({
    "stremio-mpv-bridge/shared/stremio-metadata.js"(exports, module) {
      var CINEMETA_URL2 = "https://v3-cinemeta.strem.io";
      var UNAVAILABLE = { status: "unavailable" };
      var MISMATCH = { status: "mismatch" };
      function isRecord(value) {
        return value !== null && typeof value === "object" && !Array.isArray(value);
      }
      function stremioMetadataUrl(baseUrl, type, id) {
        if (type !== "series" && type !== "movie" || !/^[\w.:-]{1,128}$/.test(id ?? "")) return null;
        const url = URL.parse(baseUrl);
        if (!url || url.protocol !== "https:" && url.protocol !== "http:") return null;
        url.pathname = `${url.pathname.replace(/\/+$/, "")}/meta/${type}/${id}.json`;
        url.hash = "";
        return url.href;
      }
      function parseSeriesVideoPosition2(videoId, seriesId) {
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
        return root && parseSeriesVideoPosition2(videoId, root) ? root : null;
      }
      function readStremioMetadata(payload, { id, type, videoId, allowInferredCatalog = false, aliases = [] }) {
        const meta = payload?.meta;
        if (!isRecord(meta)) return UNAVAILABLE;
        const roots = [id, ...aliases];
        if (meta.id != null && !roots.includes(meta.id) || meta.type != null && meta.type !== type) return MISMATCH;
        if (meta.id !== id || meta.type !== type) {
          if (!allowInferredCatalog || type !== "series" || !Array.isArray(meta.videos)) return MISMATCH;
          const videos = meta.videos.filter(
            (video) => typeof video?.id === "string" && roots.some((root) => video.id.startsWith(`${root}:`))
          );
          return videos.length && (!videoId || videos.some((video) => video.id === videoId)) ? { status: "catalog", meta: { videos } } : MISMATCH;
        }
        if (type === "series") {
          if (!Array.isArray(meta.videos) || meta.videos.length === 0) return UNAVAILABLE;
          if (videoId && !meta.videos.some((video) => video?.id === videoId)) return MISMATCH;
        } else if (videoId && (videoId !== id || meta.behaviorHints?.defaultVideoId && meta.behaviorHints.defaultVideoId !== videoId)) {
          return MISMATCH;
        }
        return { status: "verified", meta };
      }
      function verifyCatalogVideoIds2(ids, videoId) {
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1e4 || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128) || new Set(ids).size !== ids.length || videoId && !ids.includes(videoId))
          return null;
        return ids;
      }
      function createStremioMetadataResolver2({
        request,
        ttlMs = 10 * 6e4,
        failureTtlMs = 3e4,
        maxEntries = 256,
        now = () => Date.now()
      }) {
        const cache = /* @__PURE__ */ new Map();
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
              !usable && fresh ? { ...cached, checkedAt } : { payload, checkedAt, until: checkedAt + (usable ? ttlMs : failureTtlMs) }
            );
            if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
            return videoId && usable ? readStremioMetadata(payload, { ...identity, videoId }) : result;
          }
        };
      }
      module.exports = {
        CINEMETA_URL: CINEMETA_URL2,
        createStremioMetadataResolver: createStremioMetadataResolver2,
        parseSeriesVideoPosition: parseSeriesVideoPosition2,
        getSeriesVideoRoot,
        readStremioMetadata,
        stremioMetadataUrl,
        verifyCatalogVideoIds: verifyCatalogVideoIds2
      };
    }
  });

  // stremio-mpv-bridge/shared/stremio-protocol.js
  var require_stremio_protocol = __commonJS({
    "stremio-mpv-bridge/shared/stremio-protocol.js"(exports, module) {
      var STREMIO_PLAYBACK_PROTOCOL2 = 1;
      function sanitizeStremioSettings3(value) {
        const { resume, libraryCreation } = value ?? {};
        return {
          ...resume === "never" || resume === "ask" || resume === "always" ? { resume } : {},
          ...libraryCreation === "off" || libraryCreation === "continue-watching" || libraryCreation === "add-to-library" ? { libraryCreation } : {}
        };
      }
      function diagnosticVersion2(value) {
        return typeof value === "string" && value.length <= 40 && /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(value) ? value : void 0;
      }
      function diagnosticMediaId(value) {
        return typeof value === "string" && /^(?:tt\d+|(?:mal|kitsu|anilist|tvdb|tmdb):\d+)(?::\d+(?::\d+)?)?$/i.test(value) && value.length <= 128 ? value : void 0;
      }
      function diagnosticSessionId2(value) {
        return typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value) ? value : void 0;
      }
      function diagnosticMetadata(context) {
        const nameSource = context?.nameSource;
        const metadataOrigin = context?.metadataOrigin;
        return {
          libraryItemId: diagnosticMediaId(context?.libraryItemId),
          videoId: diagnosticMediaId(context?.videoId),
          nameSource: nameSource === "metadata-by-id" || nameSource === "verified-playback" ? nameSource : "unknown",
          metadataOrigin: nameSource === "metadata-by-id" && (metadataOrigin === "cinemeta" || metadataOrigin === "addon") ? metadataOrigin : void 0
        };
      }
      module.exports = {
        STREMIO_PLAYBACK_PROTOCOL: STREMIO_PLAYBACK_PROTOCOL2,
        diagnosticMediaId,
        diagnosticMetadata,
        diagnosticSessionId: diagnosticSessionId2,
        diagnosticVersion: diagnosticVersion2,
        sanitizeStremioSettings: sanitizeStremioSettings3
      };
    }
  });

  // stremio-mpv-bridge/shared/playlist-selection.js
  var require_playlist_selection = __commonJS({
    "stremio-mpv-bridge/shared/playlist-selection.js"(exports, module) {
      var { parseSeriesVideoPosition: parseSeriesVideoPosition2 } = require_stremio_metadata();
      var HISTORY_LOOKAHEAD = 10;
      function getSeriesEpisodeVideoId2(streamId, season, episode) {
        return streamId.startsWith("kitsu:") && season === 1 ? `${streamId}:${episode}` : `${streamId}:${season}:${episode}`;
      }
      function catalogEpisodes2(videoIds, streamId) {
        const episodes = [];
        const seen = /* @__PURE__ */ new Set();
        for (const videoId of videoIds ?? []) {
          const position = parseSeriesVideoPosition2(videoId, streamId);
          if (!position || position.season < 1) continue;
          const key = `${position.season}:${position.episode}`;
          if (seen.has(key)) return [];
          seen.add(key);
          episodes.push({ ...position, videoId });
        }
        return episodes;
      }
      function selectFollowingEpisodes2(episodes, content, limit, watched) {
        const { season, episode, streamId } = content;
        const following = episodes.filter((candidate) => {
          if (candidate.season == null || candidate.episode == null) return false;
          return candidate.season > season || candidate.season === season && candidate.episode > episode;
        });
        following.sort((a, b) => a.season - b.season || a.episode - b.episode);
        if (!watched) return following.slice(0, limit);
        const seen = /* @__PURE__ */ new Set();
        const unwatched = following.filter((candidate) => {
          const videoId = candidate.videoId ?? getSeriesEpisodeVideoId2(streamId, candidate.season, candidate.episode);
          if (seen.has(videoId) || watched.has(videoId)) return false;
          seen.add(videoId);
          return true;
        });
        return unwatched.slice(0, limit + HISTORY_LOOKAHEAD);
      }
      module.exports = { HISTORY_LOOKAHEAD, catalogEpisodes: catalogEpisodes2, getSeriesEpisodeVideoId: getSeriesEpisodeVideoId2, selectFollowingEpisodes: selectFollowingEpisodes2 };
    }
  });

  // stremio-mpv-bridge/shared/stream-selection.js
  var require_stream_selection = __commonJS({
    "stremio-mpv-bridge/shared/stream-selection.js"(exports, module) {
      function isHttpOrTorrentStream(stream) {
        return (stream.url || stream.externalUrl || "").startsWith("http") || Boolean(stream.infoHash);
      }
      function extractStreamLeafFilename(stream) {
        if (typeof stream?.behaviorHints?.filename === "string" && stream.behaviorHints.filename.trim().length > 0) {
          const parts = stream.behaviorHints.filename.trim().split(/[\\/]/);
          return parts[parts.length - 1].trim();
        }
        const text = [stream?.title, stream?.description].filter((v) => typeof v === "string" && v.trim().length > 0).join("\n");
        if (!text) {
          return "";
        }
        const lines = text.split(/\r?\n|\\n/).map((line) => line.trim()).filter((line) => line.length > 0);
        for (let i = lines.length - 1; i >= 0; i--) {
          const cleanedLine = lines[i].replace(/^📁\s*/u, "").trim();
          if (/\.(?:mkv|mp4|avi|webm|m4v|ts)$/i.test(cleanedLine) || lines[i].includes("📁")) {
            const parts = cleanedLine.split(/[\\/]/);
            return parts[parts.length - 1].trim();
          }
        }
        const firstLineParts = lines[0].split(/[\\/]/);
        return firstLineParts[firstLineParts.length - 1].trim();
      }
      function parseSingleStream(stream) {
        let url = stream.url || stream.externalUrl;
        if (!url && stream.infoHash) {
          url = `magnet:?xt=urn:btih:${stream.infoHash}`;
          if (stream.sources) {
            stream.sources.forEach((s) => {
              url += `&tr=${encodeURIComponent(s)}`;
            });
          }
        }
        const leafFilename = extractStreamLeafFilename(stream);
        let title = stream.behaviorHints?.filename || (leafFilename ? leafFilename : null) || (stream.title ? stream.title.split("\n")[0].split("\\n")[0] : null) || (stream.description ? stream.description.split("\n")[0].split("\\n")[0] : null) || stream.name || "Video";
        if (title.length > 200) {
          title = `${title.substring(0, 200)}...`;
        }
        return { url, title };
      }
      function getQualityAliases(quality) {
        const q = quality.toLowerCase();
        if (q === "4k" || q === "2160p") return ["4k", "2160p"];
        if (q === "2k" || q === "1440p") return ["2k", "1440p"];
        if (q === "fhd" || q === "1080p") return ["fhd", "1080p"];
        if (q === "hd" || q === "720p") return ["hd", "720p"];
        return [q];
      }
      var TECHNICAL_BRACKET_TAGS = /* @__PURE__ */ new Set([
        "1080p",
        "720p",
        "2160p",
        "1440p",
        "480p",
        "4k",
        "2k",
        "fhd",
        "hd",
        "hevc",
        "avc",
        "x264",
        "x265",
        "h264",
        "h265",
        "10bit",
        "8bit",
        "hdr",
        "dv",
        "web-dl",
        "webrip",
        "bluray",
        "bdrip",
        "aac",
        "eac3",
        "ac3",
        "flac",
        "multisub",
        "dual-audio",
        "dual audio",
        "dublado",
        "legendado",
        "tb+",
        "rd+",
        "ad+",
        "pm+",
        "dl"
      ]);
      var ROMAN_SEASON_MAP = {
        ii: 2,
        iii: 3,
        iv: 4,
        v: 5,
        vi: 6
      };
      function extractReleaseGroup2(text) {
        if (typeof text !== "string" || text.trim().length === 0) {
          return null;
        }
        const tagIconMatch = text.match(/(?:🏷️?|🏷)\s*([A-Za-z0-9._-]{2,25})/u);
        if (tagIconMatch) {
          const candidate = tagIconMatch[1].trim().toLowerCase();
          if (candidate && !TECHNICAL_BRACKET_TAGS.has(candidate)) {
            return candidate;
          }
        }
        const lines = text.split(/\r?\n|\\n/).map((line) => line.trim()).filter((line) => line.length > 0);
        const orderedLines = [
          ...lines.filter((line) => line.includes("📁") || /\.(?:mkv|mp4|avi|webm|m4v|ts)$/i.test(line)),
          ...lines
        ];
        for (const rawLine of orderedLines) {
          const lineParts = rawLine.replace(/^📁\s*/u, "").split(/[\\/]/);
          const leafLine = lineParts[lineParts.length - 1].trim();
          const bracketMatches = leafLine.matchAll(/\[([^[\]]{2,30})\]/g);
          for (const match of bracketMatches) {
            const candidate = match[1].trim().toLowerCase();
            if (!candidate || TECHNICAL_BRACKET_TAGS.has(candidate) || /^[0-9a-f]{8}$/i.test(candidate)) {
              continue;
            }
            if (/^\d{3,4}p$/i.test(candidate) || /season/i.test(candidate) || /audio/i.test(candidate)) {
              continue;
            }
            return candidate;
          }
          const withoutExtension = leafLine.replace(/\.(?:mkv|mp4|avi|webm|m4v|ts)$/i, "");
          const suffixMatch = withoutExtension.match(/(?:^|[\s._])-([A-Za-z0-9]{2,20})$/);
          if (suffixMatch) {
            const candidate = suffixMatch[1].trim().toLowerCase();
            if (!TECHNICAL_BRACKET_TAGS.has(candidate) && !/^\d+$/i.test(candidate)) {
              return candidate;
            }
          }
        }
        return null;
      }
      function inferSeasonFromTitlePrefix(titlePrefix) {
        if (!titlePrefix) {
          return null;
        }
        const cleaned = titlePrefix.replace(/^\[[^[\]]+\]\s*/g, "").replace(/[._]+/g, " ").trim();
        if (/\b(?:bridon\s+arc|yingdu\s+pian)\b/i.test(cleaned)) {
          return 3;
        }
        const explicitSeasonMatch = cleaned.match(/\bseason\s*0*(\d{1,2})\b/i) || cleaned.match(/\b(\d{1,2})(?:nd|rd|th)\s+season\b/i) || cleaned.match(/\bs0*(\d{1,2})\b/i);
        if (explicitSeasonMatch) {
          return Number.parseInt(explicitSeasonMatch[1], 10);
        }
        const romanMatch = cleaned.match(/\b(ii|iii|iv|v|vi)\s*$/i);
        if (romanMatch) {
          return ROMAN_SEASON_MAP[romanMatch[1].toLowerCase()] ?? null;
        }
        return null;
      }
      function evaluateStreamEpisodeMatch(stream, targetSeason, targetEpisode, seriesName = null) {
        if (!Number.isInteger(targetSeason) || targetSeason < 1 || !Number.isInteger(targetEpisode) || targetEpisode < 1) {
          return "neutral";
        }
        const leafFilename = extractStreamLeafFilename(stream);
        const candidateText = leafFilename || [stream?.behaviorHints?.filename, stream?.title, stream?.description, stream?.name].filter((v) => typeof v === "string" && v.trim().length > 0).join("\n");
        if (!candidateText) {
          return "neutral";
        }
        const explicitPairs = [];
        for (const match of candidateText.matchAll(/\bS0*(\d{1,2})[\s._-]*E0*(\d{1,3})\b/gi)) {
          const prefixBeforeMatch = candidateText.slice(0, match.index ?? 0);
          const prefixSeason = inferSeasonFromTitlePrefix(prefixBeforeMatch);
          let effectiveSeason = Number.parseInt(match[1], 10);
          if (effectiveSeason === 1 && prefixSeason !== null && prefixSeason !== 1) {
            effectiveSeason = prefixSeason;
          } else if (effectiveSeason === 1 && targetSeason === 1 && typeof seriesName === "string" && seriesName.trim()) {
            const normSeries = seriesName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            const normPrefix = prefixBeforeMatch.replace(/^\[[^[\]]+\]\s*/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            if (normSeries && normPrefix.startsWith(`${normSeries} `) && normPrefix.length > normSeries.length + 2) {
              const extraWords = normPrefix.slice(normSeries.length).trim();
              if (/\b(?:arc|pian|part|cour|chapter|hen)\b/i.test(extraWords)) {
                effectiveSeason = -1;
              }
            }
          }
          explicitPairs.push({
            season: effectiveSeason,
            episode: Number.parseInt(match[2], 10)
          });
        }
        for (const match of candidateText.matchAll(/(?<!\d)0*(\d{1,2})x0*(\d{1,3})(?!\d)/gi)) {
          explicitPairs.push({
            season: Number.parseInt(match[1], 10),
            episode: Number.parseInt(match[2], 10)
          });
        }
        if (explicitPairs.length > 0) {
          const hasExactMatch = explicitPairs.some(
            (pair) => pair.season === targetSeason && pair.episode === targetEpisode
          );
          return hasExactMatch ? "exact" : "mismatch";
        }
        if (leafFilename) {
          const normalizedLeaf = leafFilename.replace(/\.(?:mkv|mp4|avi|webm|m4v|ts)$/i, "").replace(/^\[[^[\]]+\]\s*/g, "").replace(/_/g, " ");
          const dashEpMatch = normalizedLeaf.match(/^(.*?)\s*-\s*0*(\d{1,3})(?:v\d+)?(?:\s|\(|\[|$)/i);
          if (dashEpMatch) {
            const titlePart = dashEpMatch[1].trim();
            const parsedEp = Number.parseInt(dashEpMatch[2], 10);
            if (parsedEp !== targetEpisode) {
              return "mismatch";
            }
            const inferredSeason = inferSeasonFromTitlePrefix(titlePart);
            if (inferredSeason !== null) {
              return inferredSeason === targetSeason ? "exact" : "mismatch";
            }
            if (targetSeason === 1) {
              return "exact";
            }
            if (typeof seriesName === "string" && seriesName.trim()) {
              const normSeries = seriesName.toLowerCase().replace(/['’`´]+/g, "").replace(/[^a-z0-9]+/g, " ").trim();
              const normTitlePart = titlePart.toLowerCase().replace(/['’`´]+/g, "").replace(/[^a-z0-9]+/g, " ").trim();
              if (normSeries && normTitlePart === normSeries) {
                return "mismatch";
              }
            }
            return "exact";
          }
        }
        const hasSeasonRange = /\b(?:season\s*|s)0*\d{1,2}\s*-\s*(?:season\s*|s)?0*\d{1,2}\b/i.test(candidateText);
        if (!hasSeasonRange) {
          const explicitSeasons = [];
          for (const match of candidateText.matchAll(/\b(?:season\s+|s0*)(\d{1,2})\b/gi)) {
            explicitSeasons.push(Number.parseInt(match[1], 10));
          }
          if (explicitSeasons.length > 0 && !explicitSeasons.includes(targetSeason)) {
            return "mismatch";
          }
        }
        return "neutral";
      }
      function findBestStream2(streams, config, targetSeason = null, targetEpisode = null) {
        if (!streams || streams.length === 0) {
          return null;
        }
        const isPlayable = typeof config?.isPlayable === "function" ? config.isPlayable : isHttpOrTorrentStream;
        const log2 = typeof config?.log === "function" ? config.log : () => {
        };
        const validStreams = streams.filter(isPlayable);
        if (validStreams.length === 0) {
          return null;
        }
        const seriesName = typeof config?.seriesName === "string" ? config.seriesName : null;
        const episodeMatchByStream = /* @__PURE__ */ new Map();
        for (const s of validStreams) {
          episodeMatchByStream.set(s, evaluateStreamEpisodeMatch(s, targetSeason, targetEpisode, seriesName));
        }
        const candidateStreams = validStreams.filter((s) => episodeMatchByStream.get(s) !== "mismatch");
        if (candidateStreams.length === 0) {
          return null;
        }
        const preferredGroups = (config?.preferredGroup || "").split(",").map((g) => g.trim().toLowerCase()).filter((g) => g.length > 0);
        const inferredGroup = preferredGroups.length === 0 && typeof config?.inferredGroup === "string" ? config.inferredGroup.trim().toLowerCase() : "";
        const selectedQualities = (config?.preferredQuality || "").split(",").map((q) => q.trim().toLowerCase()).filter((q) => q.length > 0);
        const hasEpisodeMatchSignal = candidateStreams.some((s) => episodeMatchByStream.get(s) === "exact");
        if (preferredGroups.length > 0 || inferredGroup.length > 0 || selectedQualities.length > 0 || hasEpisodeMatchSignal) {
          let bestStream = candidateStreams[0];
          let bestScore = -1;
          for (const s of candidateStreams) {
            const t = [s.behaviorHints?.filename, s.title, s.description, s.name, s.id].filter((v) => typeof v === "string").join(" ").toLowerCase();
            const normalizedTitle = t.replace(/[[\]]/g, "");
            let score = 0;
            if (episodeMatchByStream.get(s) === "exact") {
              score += 3;
            }
            if (preferredGroups.length > 0) {
              if (preferredGroups.some((g) => normalizedTitle.includes(g.replace(/[[\]]/g, "")))) {
                score += 4;
              }
            } else if (inferredGroup.length > 0) {
              const streamGroup = extractReleaseGroup2(
                s.behaviorHints?.filename || s.title || s.description || s.name || ""
              );
              if (streamGroup === inferredGroup || normalizedTitle.includes(inferredGroup.replace(/[[\]]/g, ""))) {
                score += 2;
              }
            }
            if (selectedQualities.length > 0) {
              const matched = selectedQualities.some((q) => {
                const aliases = getQualityAliases(q);
                return aliases.some((alias) => t.includes(alias));
              });
              if (matched) {
                score += 1;
              }
            }
            if (score > bestScore) {
              bestScore = score;
              bestStream = s;
            }
          }
          if (bestStream) {
            log2(`Found preferred stream matching criteria (Score: ${bestScore > -1 ? bestScore : 0})`);
            return parseSingleStream(bestStream);
          }
        }
        return parseSingleStream(candidateStreams[0]);
      }
      module.exports = {
        extractStreamLeafFilename,
        parseSingleStream,
        getQualityAliases,
        TECHNICAL_BRACKET_TAGS,
        ROMAN_SEASON_MAP,
        extractReleaseGroup: extractReleaseGroup2,
        inferSeasonFromTitlePrefix,
        evaluateStreamEpisodeMatch,
        findBestStream: findBestStream2,
        isHttpOrTorrentStream
      };
    }
  });

  // stremio-mpv-bridge/userscript/src/bridge-api.js
  var import_stremio_metadata = __toESM(require_stremio_metadata());
  var import_stremio_protocol2 = __toESM(require_stremio_protocol());

  // stremio-mpv-bridge/userscript/src/constants.js
  var CONFIG = {
    SERVER_URL: "http://localhost:9632"
  };

  // stremio-mpv-bridge/userscript/src/logging.js
  function log(...args) {
    if (GM_getValue("debug", false)) {
      console.log("%c[Stremio-MPV]", "color: #8b5cf6; font-weight: bold;", ...args);
    }
  }
  function info(...args) {
    console.log("%c[Stremio-MPV]", "color: #22c55e; font-weight: bold;", ...args);
  }

  // stremio-mpv-bridge/userscript/src/profile-auth.js
  function readActiveStremioProfile() {
    try {
      const profile = JSON.parse(localStorage.getItem("profile") || "null");
      const authKey = profile?.auth?.key;
      const profileId = profile?.auth?.user?._id;
      if (typeof authKey !== "string" || !authKey.trim() || authKey.trim() === (typeof profile.masterKey === "string" ? profile.masterKey.trim() : null) || typeof profileId !== "string" || !/^[\w.:-]{1,128}$/.test(profileId)) {
        return null;
      }
      return { authKey: authKey.trim(), profileId };
    } catch {
      return null;
    }
  }
  function sameStremioProfile(first, second) {
    return first?.authKey === second?.authKey && first?.profileId === second?.profileId;
  }
  async function fingerprintStremioProfile(profile) {
    if (!profile) return null;
    const bytes = new TextEncoder().encode(JSON.stringify([profile.profileId, profile.authKey]));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // stremio-mpv-bridge/userscript/src/settings.js
  var import_stremio_protocol = __toESM(require_stremio_protocol());

  // stremio-mpv-bridge/userscript/src/icon-mode.js
  function inferIconMode(legacy) {
    if (!legacy || typeof legacy !== "object") {
      return "default";
    }
    const showMpvIcon = legacy.showMpvIcon;
    const showConfigIcon = legacy.showConfigIcon;
    const compactMode = legacy.compactMode;
    if (showMpvIcon === false && showConfigIcon === true && compactMode === true) {
      return "compact";
    }
    if (showMpvIcon === false && showConfigIcon === true) {
      return "config-only";
    }
    if (compactMode === true) {
      return "compact";
    }
    if (showMpvIcon === false && showConfigIcon === false) {
      return "disabled";
    }
    return "default";
  }
  function applyIconMode(iconMode) {
    const mode = iconMode || "default";
    switch (mode) {
      case "config-only":
        return {
          containerVisible: true,
          mpvButtonVisible: false,
          configButtonVisible: true,
          configButtonEnlarged: true,
          configButtonSize: "large",
          containerPosition: "bottom-right"
        };
      case "compact":
        return {
          containerVisible: true,
          mpvButtonVisible: false,
          configButtonVisible: true,
          configButtonEnlarged: false,
          configButtonSize: "small",
          containerPosition: "top-right"
        };
      case "disabled":
        return {
          containerVisible: false,
          mpvButtonVisible: false,
          configButtonVisible: false,
          configButtonEnlarged: false,
          configButtonSize: "small",
          containerPosition: "bottom-right"
        };
      default:
        return {
          containerVisible: true,
          mpvButtonVisible: true,
          configButtonVisible: true,
          configButtonEnlarged: false,
          configButtonSize: "small",
          containerPosition: "bottom-right"
        };
    }
  }

  // stremio-mpv-bridge/userscript/src/settings.js
  var DEFAULT_ACTIVE = [
    { id: "torrentio", name: "Torrentio", url: "", enabled: true },
    { id: "custom", name: "Custom", url: "", enabled: true }
  ];
  var CURRENT_CONFIG_VERSION = 2;
  function migrateLocalConfigToV2() {
    const storedVersion = GM_getValue("configVersion", null);
    if (storedVersion === CURRENT_CONFIG_VERSION) {
      return;
    }
    const legacy = {
      autoFetch: GM_getValue("autoFetchEnabled", void 0),
      extraEpisodes: GM_getValue("extraEpisodes", void 0),
      showMpvIcon: GM_getValue("showMpvIcon", void 0),
      showConfigIcon: GM_getValue("showConfigIcon", void 0),
      compactMode: GM_getValue("compactMode", void 0)
    };
    const hasLegacyValue = Object.values(legacy).some((v) => v !== void 0);
    if (hasLegacyValue) {
      const autoFetch = legacy.autoFetch !== false;
      const extraEpisodes = typeof legacy.extraEpisodes === "number" ? legacy.extraEpisodes : 2;
      const iconMode = inferIconMode(legacy);
      GM_setValue("autofetch", autoFetch);
      GM_setValue("extraEpisodes", extraEpisodes);
      GM_setValue("iconMode", iconMode);
    }
    GM_setValue("configVersion", CURRENT_CONFIG_VERSION);
  }
  migrateLocalConfigToV2();
  function loadProviders() {
    const storedProviders = GM_getValue("providers", []);
    if (storedProviders.length > 0) {
      const providers = storedProviders.filter((p) => p.id !== "torbox");
      if (providers.length !== storedProviders.length) {
        GM_setValue("providers", providers);
      }
      return providers;
    }
    return [...DEFAULT_ACTIVE];
  }
  var settings = {
    // Default to 2 episodes (unified with bridge + RPC); user can override 1..25
    extraEpisodes: GM_getValue("extraEpisodes", 2),
    playlistMode: GM_getValue("playlistMode", "batch"),
    mpvShortcut: GM_getValue("mpvShortcut", "v"),
    preferredGroup: GM_getValue("preferredGroup", ""),
    preferredQuality: GM_getValue("preferredQuality", ""),
    mpvArgsStr: GM_getValue("mpvArgsStr", ""),
    providers: loadProviders()
  };
  function readAutoFetchMode() {
    if (GM_getValue("autofetch", GM_getValue("autoFetchEnabled", true)) === false) return "off";
    return GM_getValue("playlistHistoryMode", "sequential") === "unwatched" ? "unwatched" : "sequential";
  }
  function readStremioPreferences() {
    return {
      stremioSettings: {
        resume: "never",
        libraryCreation: "off",
        ...(0, import_stremio_protocol.sanitizeStremioSettings)(GM_getValue("stremioSettings", {}))
      },
      playlistHistoryMode: readAutoFetchMode() === "unwatched" ? "unwatched" : "sequential"
    };
  }
  var VALID_ICON_MODES = ["default", "config-only", "compact", "disabled"];
  function buildCurrentBridgeConfig() {
    const storedIconMode = GM_getValue("iconMode", "default");
    const iconMode = VALID_ICON_MODES.includes(storedIconMode) ? storedIconMode : "default";
    return {
      configVersion: CURRENT_CONFIG_VERSION,
      autoFetch: { enabled: readAutoFetchMode() !== "off" },
      extraEpisodes: settings.extraEpisodes,
      providers: settings.providers,
      playlistMode: settings.playlistMode,
      mpvShortcut: settings.mpvShortcut,
      preferredGroup: settings.preferredGroup,
      preferredQuality: settings.preferredQuality,
      mpvArgsStr: settings.mpvArgsStr,
      debug: Boolean(GM_getValue("debug", false)),
      iconMode
    };
  }

  // stremio-mpv-bridge/userscript/src/url-parser.js
  var SERIES_ID = /^(?:tt\d+|[a-z][\w-]*:\d+)$/i;
  function isRealImdbId(id) {
    return typeof id === "string" && /^tt\d+$/.test(id);
  }
  function getRouteText() {
    return `${window.location.pathname || ""}${window.location.hash || ""}`.toLowerCase();
  }
  function isPlayerRoute() {
    return /(?:^|[#/])player(?:$|[/?#])/.test(getRouteText());
  }
  function isDetailRoute() {
    return getRouteText().includes("/detail/");
  }
  function parseCurrentURL() {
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
    const namespace = (id) => isRealImdbId(id) ? "imdb" : id.split(":")[0];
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
      name: null
    };
  }

  // stremio-mpv-bridge/userscript/src/bridge-api.js
  var bridgeState = { pendingConfig: null, syncedConfigJson: null };
  var PROFILE_MONITOR_KEY = "mpv-rpc-profile-monitor";
  var pendingProfileCheck = null;
  var checkProfileAgain = false;
  var lastHealthDiagnostic = "";
  function getUserscriptVersion() {
    return (0, import_stremio_protocol2.diagnosticVersion)(typeof GM_info === "undefined" ? void 0 : GM_info.script?.version);
  }
  function postBridgeJson(route, data, timeout = 3e3) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: `${CONFIG.SERVER_URL}${route}`,
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify(data),
        timeout,
        onload: (response) => {
          try {
            if (response.status !== 200) throw new Error("Bridge request failed");
            resolve(JSON.parse(response.responseText));
          } catch (error) {
            reject(error);
          }
        },
        onerror: () => reject(new Error("Bridge connection failed")),
        ontimeout: () => reject(new Error("Bridge request timed out"))
      });
    });
  }
  async function clearLegacyPlaybackContext() {
    const { cleared } = await postBridgeJson("/playback/clear-legacy-context", { clearLegacyContext: true });
    if (!Array.isArray(cleared)) throw new Error("Invalid bridge cleanup response");
    return cleared.length > 0;
  }
  async function readPlaylistHistory(profile, { libraryItemId, videoId }) {
    if (!profile || !libraryItemId || !videoId) return null;
    try {
      const { watchedVideoIds, catalogVideoIds } = await postBridgeJson(
        "/playlist/history",
        {
          profile,
          target: { libraryItemId, videoId }
        },
        4e3
      );
      if (!Array.isArray(watchedVideoIds) || !watchedVideoIds.every((id) => typeof id === "string")) return null;
      const videoIds = (0, import_stremio_metadata.verifyCatalogVideoIds)(catalogVideoIds, videoId);
      if (!isRealImdbId(libraryItemId) && !videoIds) return null;
      return { watchedVideoIds, videoIds };
    } catch {
      return null;
    }
  }
  async function checkPlaybackProfile() {
    try {
      const monitorId = GM_getValue(PROFILE_MONITOR_KEY, null);
      if (!monitorId) return;
      const fingerprint = await fingerprintStremioProfile(readActiveStremioProfile());
      const { sessionId } = await postBridgeJson("/playback/profile", { monitorId, fingerprint });
      if (sessionId) {
        const currentFingerprint = await fingerprintStremioProfile(readActiveStremioProfile());
        await postBridgeJson("/playback/revoke-auth", { sessionId, monitorId, fingerprint: currentFingerprint });
      }
    } catch {
      log("[Bridge] Could not check the playback profile");
    }
  }
  function revokeChangedStremioProfile() {
    checkProfileAgain = true;
    pendingProfileCheck ?? (pendingProfileCheck = (async () => {
      try {
        do {
          checkProfileAgain = false;
          await checkPlaybackProfile();
        } while (checkProfileAgain);
      } finally {
        pendingProfileCheck = null;
      }
    })());
    return pendingProfileCheck;
  }
  function postBridgeConfig(config) {
    return new Promise((resolve, reject) => {
      try {
        GM_xmlhttpRequest({
          method: "POST",
          url: "http://localhost:9632/config",
          headers: { "Content-Type": "application/json" },
          data: JSON.stringify(config),
          onload: (r) => {
            if (r.status >= 200 && r.status < 300) {
              bridgeState.syncedConfigJson = JSON.stringify(config);
              resolve();
              return;
            }
            const responseBody = (r.responseText || "").trim();
            const detail = responseBody ? `: ${responseBody}` : "";
            reject(new Error(`Config sync failed (HTTP ${r.status})${detail}`));
          },
          onerror: () => reject(new Error("Config sync failed: connection failed")),
          ontimeout: () => reject(new Error("Config sync failed: request timed out"))
        });
      } catch (e) {
        reject(e);
      }
    });
  }
  async function flushPendingBridgeConfig() {
    const configToFlush = bridgeState.pendingConfig;
    if (!configToFlush) {
      return true;
    }
    try {
      await postBridgeConfig(configToFlush);
    } catch (_) {
      return false;
    }
    if (bridgeState.pendingConfig === configToFlush) {
      bridgeState.pendingConfig = null;
    }
    return true;
  }
  async function syncBridgeConfig() {
    if (bridgeState.pendingConfig) {
      return flushPendingBridgeConfig();
    }
    const current = buildCurrentBridgeConfig();
    const serialized = JSON.stringify(current);
    if (bridgeState.syncedConfigJson === serialized) {
      return true;
    }
    try {
      await postBridgeConfig(current);
      return true;
    } catch (error) {
      log("[Bridge] Background config sync failed:", error.message);
      return false;
    }
  }
  function getNonEmptyString(value) {
    if (typeof value !== "string") {
      return null;
    }
    const trimmedValue = value.trim();
    return trimmedValue.length > 0 ? trimmedValue : null;
  }
  function buildBridgeStremioMeta(content) {
    if (!content || typeof content !== "object") {
      return null;
    }
    const meta = {};
    const stringFields = ["seriesId", "libraryItemId", "videoId", "episodeTitle", "type"];
    const numberFields = ["season", "episode", "episodesInSeason"];
    for (const field of stringFields) {
      const value = getNonEmptyString(content[field]);
      if (value) {
        meta[field] = value;
      }
    }
    const imdbId = getNonEmptyString(content.imdbId);
    if (imdbId && isRealImdbId(imdbId)) {
      meta.imdbId = imdbId;
    } else if (content.imdbId === null) {
      meta.imdbId = null;
    }
    for (const field of numberFields) {
      const value = content[field];
      if (Number.isSafeInteger(value) && value >= (field === "season" ? 0 : 1)) {
        meta[field] = value;
      }
    }
    if (content.nameSource === "metadata-by-id" && getNonEmptyString(content.name)) {
      meta.name = content.name.trim();
      meta.nameSource = content.nameSource;
      if (content.metadataOrigin === "cinemeta" || content.metadataOrigin === "addon") {
        meta.metadataOrigin = content.metadataOrigin;
      }
    }
    if (content.mappingVerified === true) meta.mappingVerified = true;
    if (Array.isArray(content.catalogVideoIds)) meta.catalogVideoIds = content.catalogVideoIds;
    const hasIdentity = Boolean(meta.seriesId || meta.libraryItemId || meta.videoId || meta.imdbId);
    return hasIdentity ? meta : null;
  }
  async function checkServer() {
    return new Promise(
      (r) => GM_xmlhttpRequest({
        method: "GET",
        url: `${CONFIG.SERVER_URL}/health`,
        timeout: 5e3,
        onload: (res) => {
          if (res.status !== 200) {
            lastHealthDiagnostic = "";
            r(false);
            return;
          }
          try {
            const health = JSON.parse(res.responseText);
            const diagnostic = JSON.stringify({
              userscriptVersion: getUserscriptVersion(),
              bridgeVersion: (0, import_stremio_protocol2.diagnosticVersion)(health?.bridgeVersion),
              playbackProtocol: Number.isSafeInteger(health?.playbackProtocol) ? health.playbackProtocol : void 0
            });
            if (lastHealthDiagnostic !== diagnostic) {
              lastHealthDiagnostic = diagnostic;
              log("[Bridge] Versions", diagnostic);
            }
          } catch {
          }
          r(true);
        },
        onerror: () => r(false),
        ontimeout: () => r(false)
      })
    );
  }
  function sendToMPV(playlist, title, isCurrent) {
    if (bridgeState.pendingConfig) {
      return flushPendingBridgeConfig().then((flushed) => {
        if (!flushed) {
          log("[Bridge] Pending config sync failed; aborting /play");
          return Promise.reject(new Error("Pending config sync failed"));
        }
        return sendToMPVInner(playlist, title, isCurrent);
      });
    }
    return syncBridgeConfig().then(() => sendToMPVInner(playlist, title, isCurrent));
  }
  async function sendToMPVInner(playlist, title, isCurrent) {
    if (!isCurrent()) throw new Error("Stremio route or profile changed");
    const profile = readActiveStremioProfile();
    let monitorId = GM_getValue(PROFILE_MONITOR_KEY, null);
    if (profile && !monitorId) {
      monitorId = crypto.randomUUID();
      GM_setValue(PROFILE_MONITOR_KEY, monitorId);
    }
    return new Promise((resolve, reject) => {
      const realImdbId = isRealImdbId(title.imdbId) ? title.imdbId : null;
      log(`Bridge: Opening item ${title.libraryItemId || title.seriesId} (IMDb: ${realImdbId || "none"})`);
      GM_xmlhttpRequest({
        method: "POST",
        url: `${CONFIG.SERVER_URL}/play`,
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify({
          playlist,
          contentTitle: title.videoId || title.streamId || realImdbId || title.seriesId,
          args: settings.mpvArgsStr,
          stremioAuth: profile?.authKey,
          stremioProfileId: profile?.profileId ?? null,
          stremioProfileMonitor: monitorId,
          stremioContext: buildBridgeStremioMeta(title),
          playlistHistoryMode: title.playlistHistoryMode,
          stremioSettings: title.stremioSettings,
          playbackProtocol: import_stremio_protocol2.STREMIO_PLAYBACK_PROTOCOL,
          userscriptVersion: getUserscriptVersion()
        }),
        onload: (r) => {
          if (r.status !== 200) {
            reject(
              new Error(
                r.status === 409 ? "Update the bridge and userscript to compatible versions." : "Server error"
              )
            );
            return;
          }
          let profileBound = false;
          try {
            const response = JSON.parse(r.responseText);
            const diagnosticId = (0, import_stremio_protocol2.diagnosticSessionId)(response?.diagnosticId);
            if (diagnosticId) log("[Bridge] Playback diagnostic ID", diagnosticId);
            profileBound = response?.profileBound === true;
          } catch {
          }
          void revokeChangedStremioProfile();
          resolve(profileBound);
        },
        onerror: () => reject(new Error("Connection failed"))
      });
    });
  }

  // stremio-mpv-bridge/userscript/src/toasts.js
  function notify(msg, type = "info") {
    info(msg);
    showToast(msg, type);
  }
  var toastCounter = 0;
  var MAX_TOASTS = 5;
  var TOAST_DURATION = 3e3;
  function getNotificationStack() {
    let container = document.getElementById("stremio-mpv-notifications");
    if (!container) {
      container = document.createElement("div");
      container.id = "stremio-mpv-notifications";
      container.style.cssText = `
            position: fixed;
            bottom: 24px;
            right: clamp(16px, 4vw, 30px);
            max-width: calc(100vw - 32px);
            display: flex;
            flex-direction: column;
            align-items: flex-end;
            gap: 8px;
            z-index: 999999;
            overflow: visible;
            pointer-events: none;
        `;
      document.body.appendChild(container);
    }
    return container;
  }
  function showToast(message, type = "info") {
    const container = getNotificationStack();
    const color = type === "error" ? "#ef4444" : type === "success" ? "#22c55e" : "#3b82f6";
    const toasts = container.querySelectorAll(".stremio-mpv-toast");
    if (toasts.length >= MAX_TOASTS) {
      clearTimeout(toasts[0]._dismissTimer);
      toasts[0].remove();
    }
    const id = `stremio-mpv-toast-${++toastCounter}`;
    const toast = document.createElement("div");
    toast.id = id;
    toast.className = "stremio-mpv-toast";
    toast.style.cssText = `
        background: ${color};
        color: white;
        padding: 10px 20px;
        border-radius: 8px;
        max-width: 100%;
        box-sizing: border-box;
        overflow-wrap: anywhere;
        font-size: 14px;
        font-family: 'Roboto', sans-serif;
        box-shadow: 0 4px 15px rgba(0,0,0,0.3);
        pointer-events: auto;
        cursor: pointer;
        animation: mpv-toast-in 0.25s ease-out;
        transition: opacity 0.2s ease, transform 0.2s ease;
    `;
    toast.textContent = message;
    toast.addEventListener("click", () => dismissToast(toast));
    if (!document.getElementById("mpv-toast-styles")) {
      const style = document.createElement("style");
      style.id = "mpv-toast-styles";
      style.textContent = `
            @keyframes mpv-toast-in {
                from { opacity: 0; transform: translateX(12px); }
                to   { opacity: 1; transform: translateX(0); }
            }
            @keyframes mpv-toast-out {
                from { opacity: 1; transform: scale(1); }
                to   { opacity: 0; transform: scale(0.95); }
            }
        `;
      document.head.appendChild(style);
    }
    container.appendChild(toast);
    const timer = setTimeout(() => dismissToast(toast), TOAST_DURATION);
    toast._dismissTimer = timer;
  }
  function dismissToast(toast) {
    if (toast._dismissed) return;
    toast._dismissed = true;
    clearTimeout(toast._dismissTimer);
    toast.style.animation = "mpv-toast-out 0.2s ease forwards";
    toast.addEventListener("animationend", () => removeNotification(toast), { once: true });
  }
  function removeNotification(notification) {
    const stack = notification.parentElement;
    notification.remove();
    if (stack && !stack.childElementCount) stack.remove();
  }
  function showResumeDialog() {
    if (document.getElementById("stremio-mpv-resume-dialog")) return;
    const dialog = document.createElement("dialog");
    dialog.id = "stremio-mpv-resume-dialog";
    dialog.setAttribute("aria-labelledby", "stremio-mpv-resume-title");
    dialog.setAttribute("aria-describedby", "stremio-mpv-resume-message");
    dialog.innerHTML = `
        <style>
            #stremio-mpv-resume-dialog {
                position: fixed; inset: 0; margin: auto;
                width: min(420px, calc(100vw - 32px)); height: max-content;
                max-width: none; max-height: calc(100vh - 32px);
                box-sizing: border-box; overflow: auto; padding: 24px;
                background: #181621; color: #eee; color-scheme: dark;
                border: 1px solid rgba(139, 92, 246, 0.4); border-radius: 16px;
                box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
                font-family: 'Roboto', sans-serif;
            }
            #stremio-mpv-resume-dialog::backdrop { background: rgba(0, 0, 0, 0.55); }
            #stremio-mpv-resume-title { margin: 0 0 12px; font-size: 20px; color: #eee; }
            #stremio-mpv-resume-message { margin: 0; font-size: 14px; line-height: 1.5; color: #ccc; }
            #stremio-mpv-resume-dialog form { display: flex; justify-content: flex-end; margin: 18px 0 0; }
            #stremio-mpv-resume-dialog button {
                padding: 10px 18px; border: 0; border-radius: 8px;
                background: #8b5cf6; color: #fff; cursor: pointer;
                font-family: inherit; font-size: 14px; font-weight: 600;
            }
            #stremio-mpv-resume-dialog button:hover { background: #7c3aed; }
            #stremio-mpv-resume-dialog button:focus-visible { outline: 2px solid #c4b5fd; outline-offset: 3px; }
        </style>
        <h2 id="stremio-mpv-resume-title">Resume from Stremio</h2>
        <p id="stremio-mpv-resume-message">If a saved position is available, choose <strong>1, 2 or 3</strong> in the MPV-RPC terminal and press Enter. The console gives you 30 seconds to decide.</p>
        <form method="dialog"><button type="submit" autofocus>Got it</button></form>
    `;
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  }
  function showStatusWidget(id, label, title, iconPath, duration) {
    document.getElementById(id)?.remove();
    const widget = document.createElement("div");
    widget.id = id;
    widget.innerHTML = `
        <div style="display: flex; align-items: center; gap: 12px;">
            <div style="width: 40px; height: 40px; flex-shrink: 0; background: rgba(139, 92, 246, 0.2); border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #a78bfa;">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="${iconPath}"/></svg>
            </div>
            <div style="display: flex; flex-direction: column; min-width: 0; overflow: hidden;">
                <span style="font-size: 11px; text-transform: uppercase; color: #a78bfa; font-weight: bold; letter-spacing: 1px; margin-bottom: 2px;">${label}</span>
                <span class="mpv-notification-title" style="font-size: 14px; color: white; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 250px;"></span>
            </div>
        </div>
    `;
    const text = widget.querySelector(".mpv-notification-title");
    text.textContent = title;
    text.title = title;
    widget.style.cssText = `
        max-width: 100%; box-sizing: border-box; pointer-events: auto;
        background: rgba(15, 15, 20, 0.95);
        backdrop-filter: blur(25px); -webkit-backdrop-filter: blur(25px);
        border: 1px solid rgba(139, 92, 246, 0.4);
        border-radius: 16px; padding: 16px 20px;
        box-shadow: 0 20px 40px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.05) inset;
        transition: transform 0.25s ease-out, opacity 0.25s ease;
        transform: translateX(12px); opacity: 0;
        font-family: 'Roboto', sans-serif;
    `;
    getNotificationStack().appendChild(widget);
    void widget.offsetWidth;
    widget.style.transform = "translateX(0)";
    widget.style.opacity = "1";
    setTimeout(() => {
      widget.style.transform = "translateX(12px)";
      widget.style.opacity = "0";
      setTimeout(() => removeNotification(widget), 250);
    }, duration);
  }
  function showNowPlayingWidget(title) {
    showStatusWidget("mpv-now-playing", "Now Playing", title, "M8 5v14l11-7z", 6e3);
  }
  function showBridgeConnectedToast() {
    showStatusWidget(
      "mpv-bridge-connected",
      "MPV Bridge",
      "Bridge Connected",
      "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
      4e3
    );
  }

  // stremio-mpv-bridge/userscript/src/bridge-polling.js
  var bridgePollInterval = null;
  var profilePollInterval = null;
  var wasBridgeOnline = false;
  var lastProfile = null;
  function checkLocalProfile() {
    const profile = readActiveStremioProfile();
    if (sameStremioProfile(profile, lastProfile)) return;
    lastProfile = profile;
    void revokeChangedStremioProfile();
  }
  function onProfileStorageChanged(event) {
    if (event.key === "profile" || event.key === null) checkLocalProfile();
  }
  async function pollBridge() {
    void revokeChangedStremioProfile();
    const poll = bridgePollInterval;
    const isOnline = await checkServer();
    if (bridgePollInterval !== poll) return;
    log(`[BridgePoll] Tick: isOnline=${isOnline}, wasBridgeOnline=${wasBridgeOnline}`);
    if (isOnline && !wasBridgeOnline) {
      showBridgeConnectedToast();
      void syncBridgeConfig();
    } else if (!isOnline) {
      bridgeState.syncedConfigJson = null;
    }
    wasBridgeOnline = isOnline;
  }
  function startBridgePolling() {
    if (bridgePollInterval !== null) return;
    lastProfile = readActiveStremioProfile();
    window.addEventListener("storage", onProfileStorageChanged);
    window.addEventListener("focus", checkLocalProfile);
    profilePollInterval = setInterval(checkLocalProfile, 1e3);
    bridgePollInterval = setInterval(pollBridge, 1e4);
    void revokeChangedStremioProfile();
    const poll = bridgePollInterval;
    checkServer().then((isOnline) => {
      if (bridgePollInterval === poll) wasBridgeOnline = isOnline;
    });
  }
  function stopBridgePolling() {
    window.removeEventListener("storage", onProfileStorageChanged);
    window.removeEventListener("focus", checkLocalProfile);
    clearInterval(profilePollInterval);
    clearInterval(bridgePollInterval);
    profilePollInterval = null;
    bridgePollInterval = null;
    lastProfile = null;
    wasBridgeOnline = false;
  }

  // stremio-mpv-bridge/userscript/src/config-modal.js
  var import_stremio_protocol3 = __toESM(require_stremio_protocol());

  // stremio-mpv-bridge/userscript/src/confirm-modal.js
  function showConfirmModal(title, message, onConfirm, confirmText = "Yes", cancelText = "Cancel") {
    if (document.getElementById("stremio-mpv-confirm")) return;
    const overlay = document.createElement("div");
    overlay.id = "stremio-mpv-confirm";
    overlay.innerHTML = `
        <style>
            #stremio-mpv-confirm {
                position: fixed; inset: 0; z-index: 100005;
                background: rgba(0, 0, 0, 0.4);
                backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
                display: flex; align-items: center; justify-content: center;
                font-family: 'Roboto', sans-serif;
                opacity: 0; transition: opacity 0.2s ease;
                color-scheme: dark;
            }
            .mpv-confirm-content {
                background: rgba(15, 15, 15, 0.85);
                color: #eee;
                padding: 24px;
                border-radius: 20px;
                width: 320px; max-width: 90vw;
                border: 1px solid rgba(139, 92, 246, 0.3);
                box-shadow: 0 25px 50px rgba(0,0,0,0.6), 0 0 40px rgba(239, 68, 68, 0.15);
                display: flex; flex-direction: column; align-items: center; text-align: center;
                transform: scale(0.9); transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
            }
            #stremio-mpv-confirm.active { opacity: 1; }
            #stremio-mpv-confirm.active .mpv-confirm-content { transform: scale(1); }

            .mpv-confirm-icon { font-size: 32px; margin-bottom: 12px; }
            .mpv-confirm-title { font-size: 18px; font-weight: bold; margin-bottom: 8px; color: #fff; }
            .mpv-confirm-message { font-size: 14px; opacity: 0.8; margin-bottom: 24px; line-height: 1.4; }
            .mpv-confirm-actions { display: flex; gap: 12px; width: 100%; }

            .mpv-confirm-btn {
                flex: 1; padding: 10px; border-radius: 8px; cursor: pointer;
                border: none; font-weight: 600; font-size: 14px; transition: all 0.2s ease;
            }
            .mpv-confirm-cancel {
                background: rgba(255, 255, 255, 0.05); color: #aaa; border: 1px solid rgba(255,255,255,0.1);
            }
            .mpv-confirm-cancel:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
            .mpv-confirm-cancel:focus { outline: none; border-color: #8b5cf6; box-shadow: 0 0 0 2px rgba(139, 92, 246, 0.3); }

            .mpv-confirm-yes {
                background: #ef4444; color: white; box-shadow: 0 4px 12px rgba(239, 68, 68, 0.3);
            }
            .mpv-confirm-yes:hover {
                background: #dc2626; transform: translateY(-1px); box-shadow: 0 6px 15px rgba(239, 68, 68, 0.4);
            }
            .mpv-confirm-yes:focus { outline: none; box-shadow: 0 0 0 2px #fff, 0 0 0 4px #ef4444; }
        </style>
        <div class="mpv-confirm-content">
            <div class="mpv-confirm-icon">⚠️</div>
            <div class="mpv-confirm-title">${title}</div>
            <div class="mpv-confirm-message">${message}</div>
            <div class="mpv-confirm-actions">
                <button class="mpv-confirm-btn mpv-confirm-cancel">${cancelText}</button>
                <button class="mpv-confirm-btn mpv-confirm-yes">${confirmText}</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    const cancelBtn = overlay.querySelector(".mpv-confirm-cancel");
    const yesBtn = overlay.querySelector(".mpv-confirm-yes");
    requestAnimationFrame(() => {
      overlay.classList.add("active");
      cancelBtn.focus();
    });
    const close = () => {
      overlay.classList.remove("active");
      document.removeEventListener("keydown", handleEscape);
      setTimeout(() => overlay.remove(), 200);
    };
    const handleEscape = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("keydown", handleEscape);
    cancelBtn.addEventListener("click", close);
    yesBtn.addEventListener("click", () => {
      onConfirm();
      close();
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
  }

  // stremio-mpv-bridge/userscript/src/playback.js
  var import_playlist_selection = __toESM(require_playlist_selection());
  var import_stremio_metadata2 = __toESM(require_stremio_metadata());

  // stremio-mpv-bridge/userscript/src/stream-fetch.js
  var STREAM_FETCH_TIMEOUT_MS = 3e4;
  var STREAM_FETCH_MAX_RETRIES = 2;
  var STREAM_FETCH_RETRY_DELAY_MS = 1e3;
  var STREAM_FETCH_SLOW_AFTER_MS = 5e3;
  var STREAM_FETCH_CONCURRENCY = 3;
  function buildStreamUrl(baseUrl, id, season, episode, videoId) {
    if (videoId) return `${baseUrl}/stream/series/${videoId}.json`;
    if (id.startsWith("kitsu:")) {
      return `${baseUrl}/stream/series/${id}:${episode}.json`;
    }
    return `${baseUrl}/stream/series/${id}:${season}:${episode}.json`;
  }
  var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function fetchStreamList(url, request, options = {}) {
    const {
      maxRetries = STREAM_FETCH_MAX_RETRIES,
      retryDelayMs = STREAM_FETCH_RETRY_DELAY_MS,
      slowAfterMs = STREAM_FETCH_SLOW_AFTER_MS,
      onSlow,
      onRetry
    } = options;
    const attempts = maxRetries + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) {
        if (onRetry) onRetry(attempt, attempts);
        await sleep(retryDelayMs);
      }
      const slowTimer = onSlow ? setTimeout(onSlow, slowAfterMs) : null;
      let result;
      try {
        result = await request(url, STREAM_FETCH_TIMEOUT_MS);
      } catch {
        result = { kind: "error" };
      } finally {
        if (slowTimer) clearTimeout(slowTimer);
      }
      if (result.kind === "response" && result.status === 200) {
        try {
          const data = JSON.parse(result.body);
          return data.streams || [];
        } catch {
          return [];
        }
      }
    }
    return [];
  }
  async function mapWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await worker(items[index], index);
      }
    });
    await Promise.all(runners);
    return results;
  }

  // stremio-mpv-bridge/userscript/src/stream-selection.js
  var import_stream_selection = __toESM(require_stream_selection());
  function findBestStream(streams, targetSeason = null, targetEpisode = null, fallbackGroup = null, seriesName = null) {
    return (0, import_stream_selection.findBestStream)(
      streams,
      {
        preferredGroup: settings.preferredGroup,
        preferredQuality: settings.preferredQuality,
        inferredGroup: fallbackGroup,
        seriesName,
        log
      },
      targetSeason,
      targetEpisode
    );
  }

  // stremio-mpv-bridge/userscript/src/playback.js
  var metadata = (0, import_stremio_metadata2.createStremioMetadataResolver)({
    request: async (url) => {
      const response = await gmRequest(url, 3e3);
      return response.kind === "response" && response.status === 200 ? JSON.parse(response.body) : null;
    }
  });
  var playbackRequest = null;
  async function handleMPVClick(e) {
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
    const isCurrent = () => !navigation.signal.aborted && window.location.hash === route && sameStremioProfile(profile, readActiveStremioProfile());
    try {
      if (!content?.episode) {
        showToast("Please select an episode", "error");
        return;
      }
      if (!await checkServer()) {
        showToast("Server offline! (npm start)", "error");
        return;
      }
      if (!isCurrent()) return;
      const limit = settings.playlistMode === "all" ? 50 : settings.playlistMode === "single" ? 0 : settings.extraEpisodes;
      const modeText = settings.playlistMode === "all" ? "Load All" : settings.playlistMode === "single" ? "Single" : `Batch | Extra: ${settings.extraEpisodes}`;
      notify(`Mode: ${modeText}`, "info");
      let meta = await resolveRouteMetadata(content, activeProviders, limit, isCurrent, navigation.signal);
      if (!isCurrent()) return;
      let watched = null;
      const nativeCatalog = !isRealImdbId(content.libraryItemId);
      if (content.playlistHistoryMode === "unwatched" && (nativeCatalog || limit > 0)) {
        const history = nativeCatalog || meta.length ? await readPlaylistHistory(profile, content) : null;
        if (!isCurrent()) return;
        const knownEpisodes = nativeCatalog ? (0, import_playlist_selection.catalogEpisodes)(history?.videoIds, content.streamId) : [];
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
  async function openStremioDirectLink(url, route) {
    if (window.location.hash !== route) throw new Error("The selected Stremio episode changed. Reopen Settings.");
    const content = parseCurrentURL();
    if (!content?.episode) throw new Error("Select the episode in Stremio before linking a URL.");
    const profile = readActiveStremioProfile();
    if (!profile) throw new Error("Sign in to Stremio before linking a URL to an episode.");
    Object.assign(content, readStremioPreferences());
    const navigation = new AbortController();
    const cancel = () => navigation.abort();
    window.addEventListener("hashchange", cancel);
    const isCurrent = () => !navigation.signal.aborted && window.location.hash === route && sameStremioProfile(profile, readActiveStremioProfile());
    try {
      const providers = settings.providers.filter((provider) => provider.enabled && provider.url);
      await resolveRouteMetadata(content, providers, 0, isCurrent, navigation.signal);
      if (!isCurrent()) throw new Error("The selected episode or Stremio profile changed.");
      if (content.nameSource !== "metadata-by-id" || content.seriesId !== content.streamId && !content.mappingVerified) {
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
            episode: content.episode
          }
        ],
        content,
        isCurrent,
        true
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
      imdbId && (seriesId === streamId || limit > 0) ? read(import_stremio_metadata2.CINEMETA_URL, imdbId) : null
    ]);
    if (!isCurrent()) return [];
    const streamMeta = stream?.status === "verified" ? stream.meta : null;
    const fallback = !streamMeta && imdbId && seriesId === streamId ? await readNativeMeta() : null;
    if (!isCurrent()) return [];
    const nativeMeta = native?.meta ?? fallback?.meta;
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
      const position = (0, import_stremio_metadata2.parseSeriesVideoPosition)(video?.id, streamId);
      const videoTitle = typeof video?.title === "string" ? video.title : video?.name;
      return position?.season > 0 ? [{ ...position, videoId: video.id, title: videoTitle }] : [];
    });
  }
  async function collectStreams(content, limit, discoveredEpisodes, isCurrent, watched) {
    const items = [];
    const seenKeys = /* @__PURE__ */ new Set();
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
        const selectedVideoId = videoId ?? (0, import_playlist_selection.getSeriesEpisodeVideoId)(providerSeriesId, season, ep);
        const streams = await fetchStreams(p.url, providerSeriesId, season, ep, selectedVideoId);
        const streamItem = findBestStream(streams, season, ep, inferredGroup, content.name);
        if (streamItem) {
          if (!inferredGroup && streamItem.title) {
            inferredGroup = (0, import_stream_selection.extractReleaseGroup)(streamItem.title);
          }
          log(`Found on ${p.name || p.id}`);
          return {
            ...streamItem,
            imdbId: content.imdbId,
            streamId: providerSeriesId,
            videoId: selectedVideoId,
            season,
            episode: ep,
            type: content.type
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
        const nextEpisodes = (0, import_playlist_selection.selectFollowingEpisodes)(discoveredEpisodes, content, limit, watched);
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
        }
      });
    });
  }
  async function fetchStreams(baseUrl, id, season, episode, videoId) {
    const url = buildStreamUrl(baseUrl, id, season, episode, videoId);
    return fetchStreamList(url, gmRequest, {
      onRetry: (attempt, attempts) => notify(`Retrying stream fetch for S${season}E${episode} (attempt ${attempt}/${attempts})...`),
      onSlow: () => notify(`Still waiting for S${season}E${episode}: this provider is slow...`)
    });
  }

  // stremio-mpv-bridge/userscript/src/floating-ui.js
  var MPV_ICON = `<svg viewBox="0 0 64 64" width="48" height="48" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="o" x1="13" y1="0" x2="53" y2="40" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f9f9f9"/><stop offset="1" stop-color="#b9b9b9"/></linearGradient><linearGradient id="m" x1="44" y1="43" x2="18" y2="-2" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#451b4c"/><stop offset="1" stop-color="#6c3c76"/></linearGradient><linearGradient id="i" x1="25" y1="5" x2="49" y2="30" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2f0e35"/><stop offset="1" stop-color="#732e7d"/></linearGradient><linearGradient id="c" x1="24" y1="12" x2="42" y2="30" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f1f0f1"/><stop offset="1" stop-color="#ada7af"/></linearGradient><linearGradient id="p" x1="29" y1="18" x2="33" y2="23" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#66386f"/><stop offset="1" stop-color="#461d4d"/></linearGradient></defs><circle cx="32" cy="32" r="30" fill="url(#o)"/><circle cx="33" cy="31" r="28" fill="url(#m)"/><circle cx="35" cy="29" r="21" fill="url(#i)"/><circle cx="32" cy="32" r="14" fill="url(#c)"/><path d="M28 25v12l10-6z" fill="url(#p)"/></svg>`;
  var GEAR_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" style="fill: currentColor;"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.488.488 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0 .59-.22L2.74 8.87c-.04.17 0 .42.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>`;
  function getVisibleChild(wrapper) {
    if (!wrapper?.firstElementChild) {
      return wrapper;
    }
    for (const child of wrapper.children) {
      const rect = child.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return child;
      }
    }
    return wrapper;
  }
  function findFullscreenButton() {
    const matches = Array.from(
      document.querySelectorAll(
        '[title*="fullscreen" i], [title*="tela cheia" i], [title*="pantalla" i], [title*="plein" i], [title*="vollbild" i]'
      )
    );
    for (const match of matches) {
      const child = getVisibleChild(match);
      const rect = child.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return child;
      }
    }
    const navButtonsContainer = document.querySelector('[class*="buttons-container-"]');
    if (navButtonsContainer) {
      const scopedTitleElements = Array.from(navButtonsContainer.querySelectorAll("[title]"));
      for (const element of scopedTitleElements) {
        const title = element.getAttribute("title")?.toLowerCase() || "";
        if (title.includes("fullscreen") || title.includes("tela cheia") || title.includes("pantalla") || title.includes("plein") || title.includes("vollbild")) {
          const child = getVisibleChild(element);
          const rect = child.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            return child;
          }
        }
      }
      const visibleChildren = Array.from(navButtonsContainer.children).filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      if (visibleChildren.length > 0) {
        return getVisibleChild(visibleChildren[0]);
      }
      return navButtonsContainer;
    }
    const docFullscreen = Array.from(document.querySelectorAll("[title]")).find((element) => {
      const title = element.getAttribute("title")?.toLowerCase() || "";
      if (title.includes("fullscreen") || title.includes("tela cheia") || title.includes("pantalla") || title.includes("plein") || title.includes("vollbild")) {
        const child = getVisibleChild(element);
        const rect = child.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }
      return false;
    });
    return docFullscreen ? getVisibleChild(docFullscreen) : null;
  }
  function clampToViewport(value, minimum, maximum) {
    return Math.min(Math.max(value, minimum), maximum);
  }
  function getCompactConfigButtonPosition() {
    const fullscreenButton = findFullscreenButton();
    if (!fullscreenButton) {
      return null;
    }
    const rect = fullscreenButton.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    const buttonSize = 32;
    const gap = 8;
    const viewportPadding = 8;
    const centeredTop = rect.top + (rect.height - buttonSize) / 2;
    const leftOfFullscreen = rect.left - buttonSize - gap;
    const rightOfFullscreen = rect.right + gap;
    let left = leftOfFullscreen;
    let top = centeredTop;
    if (leftOfFullscreen < viewportPadding && rightOfFullscreen + buttonSize <= window.innerWidth - viewportPadding) {
      left = rightOfFullscreen;
    } else if (leftOfFullscreen < viewportPadding) {
      left = rect.left + (rect.width - buttonSize) / 2;
      top = rect.bottom + gap;
    }
    return {
      left: clampToViewport(left, viewportPadding, window.innerWidth - buttonSize - viewportPadding),
      top: clampToViewport(top, viewportPadding, window.innerHeight - buttonSize - viewportPadding)
    };
  }
  function positionFloatingContainer(container, state, precomputedCompactPosition) {
    container.style.left = "auto";
    container.style.right = "20px";
    container.style.bottom = "100px";
    container.style.top = "auto";
    container.style.zIndex = "99999";
    container.style.alignItems = "flex-end";
    container.style.flexDirection = "column";
    if (state.containerPosition !== "top-right") {
      return;
    }
    const compactPosition = precomputedCompactPosition ?? getCompactConfigButtonPosition();
    container.style.bottom = "auto";
    container.style.zIndex = "999999";
    if (!compactPosition) {
      container.style.top = "16px";
      container.style.right = "70px";
      return;
    }
    container.style.top = `${compactPosition.top}px`;
    container.style.left = `${compactPosition.left}px`;
    container.style.right = "auto";
    container.style.alignItems = "flex-start";
  }
  var updateButtonFrame = null;
  var compactPositionFrame = null;
  function scheduleUpdateButtonInfo() {
    if (updateButtonFrame !== null) {
      return;
    }
    updateButtonFrame = requestAnimationFrame(() => {
      updateButtonFrame = null;
      updateButtonInfo();
    });
  }
  var COMPACT_RETRY_MAX = 5;
  var COMPACT_RETRY_DELAY = 250;
  var compactRetryCount = 0;
  function positionCompactConfigButton(isRetry = false) {
    const container = document.getElementById("stremio-mpv-floating");
    if (!container || isPlayerRoute() || GM_getValue("iconMode", "default") !== "compact") {
      return;
    }
    if (!isRetry) {
      compactRetryCount = 0;
    }
    const compactPosition = getCompactConfigButtonPosition();
    positionFloatingContainer(container, applyIconMode("compact"), compactPosition);
    if (compactPosition === null && compactRetryCount < COMPACT_RETRY_MAX) {
      compactRetryCount++;
      setTimeout(() => {
        schedulePositionCompactConfigButton(true);
      }, COMPACT_RETRY_DELAY);
    } else if (compactPosition !== null) {
      compactRetryCount = 0;
    }
  }
  function schedulePositionCompactConfigButton(isRetry = false) {
    if (compactPositionFrame !== null) {
      return;
    }
    compactPositionFrame = requestAnimationFrame(() => {
      compactPositionFrame = null;
      positionCompactConfigButton(isRetry);
    });
  }
  function createFloatingButton() {
    if (document.getElementById("stremio-mpv-floating")) return;
    const container = document.createElement("div");
    container.id = "stremio-mpv-floating";
    container.innerHTML = `
        <style>
            #stremio-mpv-floating {
                position: fixed; bottom: 100px; right: 20px; z-index: 99999;
                display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
            }
            .s-btn {
                border: none; border-radius: 50%; width: 56px; height: 56px;
                cursor: pointer; display: flex; align-items: center; justify-content: center;
                color: white; transition: all 0.3s ease; background: transparent;
            }
            #stremio-mpv-btn { width: 48px; height: 48px; }
            #stremio-mpv-btn:hover { transform: scale(1.1); filter: drop-shadow(0 4px 10px rgba(139, 92, 246, 0.5)); }
            #stremio-mpv-config { background: rgba(0,0,0,0.8); width: 32px; height: 32px; opacity: 0.6; }
            #stremio-mpv-config:hover { opacity: 1; transform: rotate(45deg); }
            #stremio-mpv-info {
                background: rgba(0,0,0,0.8); color: #22c55e; padding: 4px 8px;
                border-radius: 4px; font-size: 10px; margin-bottom: 4px;
            }
            .loading { opacity: 0.7; animation: pulse 1s infinite; pointer-events: none; }
            @keyframes pulse { 0%,100%{transform:scale(1)} 50%{transform:scale(1.05)} }
        </style>
        <div id="stremio-mpv-info" style="display:none"></div>
        <button id="stremio-mpv-config" title="Settings" class="s-btn">${GEAR_ICON}</button>
        <button id="stremio-mpv-btn" title="Open in MPV" class="s-btn">${MPV_ICON}</button>
    `;
    document.body.appendChild(container);
    container.querySelector("#stremio-mpv-btn").addEventListener("click", handleMPVClick);
    container.querySelector("#stremio-mpv-config").addEventListener("click", createConfigModal);
    updateButtonInfo();
  }
  function updateButtonInfo() {
    const container = document.getElementById("stremio-mpv-floating");
    if (!container) return;
    if (isPlayerRoute()) {
      container.style.display = "none";
      return;
    }
    const route = getRouteText();
    const isDetail = route.includes("/detail/");
    const isAddons = route.includes("/addons");
    let state;
    if (isDetail) {
      const iconMode = GM_getValue("iconMode", "default");
      state = applyIconMode(iconMode);
    } else if (isAddons) {
      state = {
        containerVisible: true,
        mpvButtonVisible: false,
        configButtonVisible: true,
        configButtonEnlarged: true,
        configButtonSize: "large",
        containerPosition: "bottom-right"
      };
    } else {
      state = {
        containerVisible: false,
        mpvButtonVisible: false,
        configButtonVisible: false,
        configButtonEnlarged: false,
        configButtonSize: "small",
        containerPosition: "bottom-right"
      };
    }
    container.style.display = state.containerVisible ? "flex" : "none";
    positionFloatingContainer(container, state);
    const playBtn = document.getElementById("stremio-mpv-btn");
    if (playBtn) playBtn.style.display = state.mpvButtonVisible ? "flex" : "none";
    const configBtn = document.getElementById("stremio-mpv-config");
    if (configBtn) {
      const svg = configBtn.querySelector("svg");
      configBtn.style.display = state.configButtonVisible ? "flex" : "none";
      configBtn.style.order = state.containerPosition === "top-right" ? "0" : "";
      if (state.configButtonSize === "large") {
        configBtn.style.width = "48px";
        configBtn.style.height = "48px";
        configBtn.style.opacity = "1";
        if (svg) {
          svg.setAttribute("width", "24");
          svg.setAttribute("height", "24");
        }
      } else {
        configBtn.style.width = "32px";
        configBtn.style.height = "32px";
        configBtn.style.opacity = "0.6";
        if (svg) {
          svg.setAttribute("width", "14");
          svg.setAttribute("height", "14");
        }
      }
    }
    const info2 = document.getElementById("stremio-mpv-info");
    if (info2) {
      if (state.containerPosition === "top-right") {
        info2.textContent = "";
        info2.style.display = "none";
        return;
      }
      info2.style.order = state.containerPosition === "top-right" ? "1" : "";
      if (isDetail) {
        const content = parseCurrentURL();
        if (content?.episode) {
          info2.textContent = `S${content.season}E${content.episode}`;
          info2.style.display = "block";
        } else {
          info2.style.display = "none";
        }
      } else {
        info2.style.display = "none";
      }
    }
  }

  // stremio-mpv-bridge/userscript/src/providers.js
  var AVAILABLE_PROVIDERS = {
    providers: [
      { id: "torrentio", name: "Torrentio" },
      { id: "comet", name: "Comet" },
      { id: "mediafusion", name: "MediaFusion" },
      { id: "sootio", name: "Sootio" },
      { id: "aiostreams", name: "AIOStreams" }
    ],
    debrid: [
      { id: "torbox", name: "Torbox" },
      { id: "stremthru-store", name: "StremThru Store" },
      { id: "intell-debridsearch", name: "Intell Debrid Search" },
      { id: "real-debrid", name: "Real Debrid" }
    ]
  };
  function getProviderDefaults(id) {
    if (id === "stremthru-store") {
      return {
        url: "",
        tooltip: "Supported StremThru Store providers:\n- dev 'muniftanjim': https://stremthru.13377001.xyz/stremio/store/\n- elfhosted: https://stremthru.elfhosted.com/stremio/store/\n- midnight: https://stremthrufortheweebs.midnightignite.me/stremio/store/",
        placeholder: "Paste StremThru Store manifest.json link here"
      };
    }
    if (id === "intell-debridsearch") {
      return {
        url: "",
        tooltip: "Intell Debrid Search (store-like addon):\nhttps://intell-debridsearch.nepiraw.com/",
        placeholder: "Paste Intell Debrid Search manifest.json link here"
      };
    }
    return {
      url: "",
      tooltip: "",
      placeholder: "Paste manifest.json link here"
    };
  }
  var providerNameCache = /* @__PURE__ */ new Map();
  var CACHE_TTL = 5 * 60 * 1e3;
  function getKnownProvider(id) {
    const allProviders = [...AVAILABLE_PROVIDERS.providers, ...AVAILABLE_PROVIDERS.debrid];
    return allProviders.find((p) => p.id === id) || null;
  }
  function extractNameFromUrl(url) {
    if (!url) return null;
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, "");
      const name = hostname.split(".")[0];
      return name.charAt(0).toUpperCase() + name.slice(1);
    } catch {
      return null;
    }
  }
  function cleanManifestName(name) {
    if (!name) return null;
    const nestedMatch = name.match(/\(([^()]+)\)(?:\s*$|(?=\)))/g);
    if (nestedMatch && nestedMatch.length > 0) {
      const lastMatch = nestedMatch[nestedMatch.length - 1];
      const innerName = lastMatch.replace(/^\(|\)$/g, "").trim();
      if (innerName.length > 2) {
        return innerName.split(" ").map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
      }
    }
    return name.trim();
  }
  async function fetchManifestName(url) {
    return new Promise((resolve) => {
      if (!url) {
        resolve(null);
        return;
      }
      let manifestUrl = url;
      if (!manifestUrl.endsWith("/manifest.json")) {
        manifestUrl = `${manifestUrl.replace(/\/$/, "")}/manifest.json`;
      }
      log(`Fetching manifest from: ${manifestUrl}`);
      GM_xmlhttpRequest({
        method: "GET",
        url: manifestUrl,
        timeout: 5e3,
        headers: { Accept: "application/json" },
        onload: (response) => {
          try {
            if (response.status === 200) {
              const manifest = JSON.parse(response.responseText);
              if (manifest.name) {
                const cleanedName = cleanManifestName(manifest.name);
                log(`Manifest name: "${manifest.name}" -> cleaned: "${cleanedName}"`);
                resolve(cleanedName);
                return;
              }
            }
            resolve(null);
          } catch (e) {
            log("Failed to parse manifest:", e.message);
            resolve(null);
          }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null)
      });
    });
  }
  async function resolveProviderName(provider) {
    const known = getKnownProvider(provider.id);
    if (known) return known.name;
    if (!provider.id.startsWith("custom") && provider.name) return provider.name;
    if (provider.url && providerNameCache.has(provider.url)) {
      const cached = providerNameCache.get(provider.url);
      if (Date.now() - cached.timestamp < CACHE_TTL) return cached.displayName;
    }
    if (provider.url && provider.id.startsWith("custom")) {
      const manifestName = await fetchManifestName(provider.url);
      if (manifestName) {
        const displayName = `Custom (${manifestName})`;
        providerNameCache.set(provider.url, { name: manifestName, displayName, timestamp: Date.now() });
        return displayName;
      }
      const domainName = extractNameFromUrl(provider.url);
      if (domainName) {
        const displayName = `Custom (${domainName})`;
        providerNameCache.set(provider.url, { name: domainName, displayName, timestamp: Date.now() });
        return displayName;
      }
    }
    return provider.name || provider.id;
  }
  async function updateProviderLabels(modal) {
    const providerItems = modal.querySelectorAll(".mpv-provider-item");
    for (const item of providerItems) {
      const providerId = item.dataset.id;
      const providerUrl = item.dataset.url;
      const label = item.querySelector(".mpv-provider-label");
      const loadingSpan = item.querySelector(".mpv-loading-name");
      if (providerId.startsWith("custom") && providerUrl && label) {
        if (loadingSpan) loadingSpan.textContent = "(loading...)";
        const provider = settings.providers.find((p) => p.id === providerId);
        if (provider) {
          const resolvedName = await resolveProviderName(provider);
          label.textContent = resolvedName;
          if (loadingSpan) loadingSpan.remove();
        }
      }
    }
  }
  async function updateSingleProviderLabel(modal, providerId, url) {
    const item = modal.querySelector(`.mpv-provider-item[data-id="${providerId}"]`);
    if (!item) return;
    const label = item.querySelector(".mpv-provider-label");
    if (!label) return;
    item.dataset.url = url;
    if (providerId.startsWith("custom") && url) {
      const originalText = label.textContent;
      label.innerHTML = `${originalText.split("(")[0].trim()} <span style="font-size: 10px; opacity: 0.6;">(loading...)</span>`;
      const provider = { id: providerId, url, name: originalText };
      const resolvedName = await resolveProviderName(provider);
      label.textContent = resolvedName;
    }
  }

  // stremio-mpv-bridge/userscript/src/config-modal.js
  function optionPills(name, selected, options) {
    return `<div class="mpv-option-pills">
        ${options.map(
      ([value, label]) => `<label class="mpv-pill-btn">
                    <input type="radio" name="${name}" value="${value}" ${selected === value ? "checked" : ""}>
                    ${label}
                </label>`
    ).join("")}
    </div>`;
  }
  function createConfigModal() {
    if (document.getElementById("stremio-mpv-modal")) return;
    const modal = document.createElement("div");
    const directLinkRoute = window.location.hash;
    const directLinkEpisode = parseCurrentURL();
    const { stremioSettings: stremio } = readStremioPreferences();
    modal.id = "stremio-mpv-modal";
    const storedIconMode = GM_getValue("iconMode", "default");
    const selectedIconMode = ["default", "config-only", "compact", "disabled"].includes(storedIconMode) ? storedIconMode : "default";
    const providersHTML = settings.providers.map((p, _index) => {
      const isCustom = p.id.startsWith("custom");
      const loadingIndicator = isCustom && p.url ? '<span class="mpv-loading-name" style="font-size: 10px; opacity: 0.6; margin-left: 4px;"></span>' : "";
      const defaults = getProviderDefaults(p.id);
      const placeholder = defaults.placeholder;
      const tooltipAttr = defaults.tooltip ? `title="${defaults.tooltip.replace(/"/g, "&quot;")}"` : "";
      const helpSpan = defaults.tooltip ? `<span class="mpv-tooltip-help" ${tooltipAttr}>?</span>` : "";
      return `
        <div class="mpv-form-group mpv-provider-item ${p.enabled ? "" : "mpv-provider-disabled"}" data-id="${p.id}" data-url="${p.url || ""}">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
                <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                    <button type="button" class="mpv-drag-handle" title="Drag to reorder" style="background: transparent; border: none; color: #666; cursor: grab; padding: 4px; display: flex; align-items: center; justify-content: center; transition: color 0.2s; font-size: 16px; flex-shrink: 0;">☰</button>
                    <div class="mpv-toggle-track mpv-provider-toggle" data-id="${p.id}" data-enabled="${p.enabled ? "true" : "false"}" role="switch" aria-checked="${p.enabled ? "true" : "false"}" tabindex="0" title="${p.enabled ? "Enabled" : "Disabled"}">
                        <div class="mpv-toggle-thumb"></div>
                    </div>
                    <label class="mpv-label mpv-provider-label" data-id="${p.id}" style="margin: 0; cursor: pointer; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${p.name}${helpSpan}${loadingIndicator}</label>
                </div>
                <div style="display: flex; gap: 4px; flex-shrink: 0;">
                    <button type="button" class="mpv-btn mpv-btn-remove mpv-remove-provider" title="Remove">🗑</button>
                </div>
            </div>
            <input type="text" data-id="${p.id}" class="mpv-input mpv-provider-input"
                   placeholder="${placeholder}" value="${p.url}"
                   style="${!p.enabled ? "opacity: 0.5; pointer-events: none;" : ""}">
        </div>
    `;
    }).join("");
    modal.innerHTML = `
        <style>
            #stremio-mpv-modal,
            #stremio-mpv-modal * {
                box-sizing: border-box;
            }

            #stremio-mpv-modal {
                position: fixed; inset: 0; z-index: 100000;
                background: rgba(0,0,0,0.25);
                backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
                display: flex; align-items: center; justify-content: center;
                font-family: 'Roboto', sans-serif;
                opacity: 0; transition: opacity 0.3s ease;
                color-scheme: dark;
            }
            @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
            .mpv-modal-content {
                background: rgba(15, 15, 15, 0.65); color: #eee;
                padding: 24px; border-radius: 20px;
                width: 450px; max-width: 90vw;
                border: 1px solid rgba(255, 255, 255, 0.1);
                box-shadow: 0 20px 50px rgba(0,0,0,0.6);
                max-height: 90vh; overflow: hidden;
                display: flex; flex-direction: column;
                transform: scale(0.9); transition: transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
            }
            #stremio-mpv-modal.active { opacity: 1; }
            #stremio-mpv-modal.active .mpv-modal-content { transform: scale(1); }

            .mpv-modal-header {
                font-size: 22px; font-weight: bold; margin-bottom: 24px !important;
                display: flex; align-items: center;
                flex-shrink: 0 !important;
                line-height: 1.2 !important;
            }
            .mpv-modal-title {
                background: linear-gradient(45deg, #a78bfa, #8b5cf6);
                -webkit-background-clip: text; -webkit-text-fill-color: transparent;
            }
            #stremio-mpv-modal .mpv-tab-nav {
                display: flex !important;
                align-items: center !important;
                width: 100% !important;
                height: 50px !important;
                max-height: 50px !important;
                flex-shrink: 0 !important;
                box-sizing: border-box !important;
                gap: 8px !important;
                margin: -6px 0 16px !important;
                padding: 5px !important;
                border-radius: 12px !important;
                background: rgba(255, 255, 255, 0.03) !important;
                border: 1px solid rgba(255, 255, 255, 0.08) !important;
            }
            #stremio-mpv-modal .mpv-tab-btn {
                appearance: none !important;
                -webkit-appearance: none !important;
                box-sizing: border-box !important;
                flex: 1 1 0% !important;
                width: 100% !important;
                min-width: 0 !important;
                height: 38px !important;
                max-height: 38px !important;
                border: 1px solid transparent !important;
                border-radius: 8px !important;
                background: transparent !important;
                color: #b8b8c2 !important;
                font-size: 14px !important;
                font-weight: 600 !important;
                padding: 0 8px !important;
                cursor: pointer !important;
                transition: all 0.2s ease !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                line-height: 1 !important;
                margin: 0 !important;
            }
            #stremio-mpv-modal .mpv-tab-btn:first-child,
            #stremio-mpv-modal .mpv-tab-btn:first-of-type {
                margin-left: 0 !important;
            }
            #stremio-mpv-modal .mpv-tab-btn:hover {
                color: #fff !important;
                background: rgba(139, 92, 246, 0.15) !important;
            }
            #stremio-mpv-modal .mpv-tab-btn.mpv-active {
                color: #fff !important;
                background: linear-gradient(135deg, rgba(139, 92, 246, 0.35), rgba(124, 58, 237, 0.2)) !important;
                border-color: rgba(139, 92, 246, 0.45) !important;
                box-shadow: 0 6px 16px rgba(139, 92, 246, 0.25) !important;
            }
            .mpv-modal-body {
                flex: 1;
                width: 100%;
                min-height: 0;
                overflow-y: auto;
                padding-right: 2px;
                scrollbar-gutter: stable;
            }
            .mpv-tab-panel { display: none; width: 100%; animation: tabFade 0.3s cubic-bezier(0.34, 1.56, 0.64, 1) forwards; }
            .mpv-tab-panel.mpv-active { display: block !important; }
            .mpv-option-group { margin-inline: 0; padding: 0; border: 0; min-width: 0; }
            .mpv-option-group legend { padding: 0; }
            .mpv-option-pills { display: flex; flex-wrap: wrap; gap: 8px; }
            .mpv-option-help { padding: 0; margin-bottom: 0; list-style: none; opacity: 1; color: #b8b8c2; }
            .mpv-option-help li + li { margin-top: 4px; }
            .mpv-option-help strong { font-weight: 600; color: #eee; }
            @keyframes tabFade {
                from { opacity: 0; transform: translateY(8px); }
                to { opacity: 1; transform: translateY(0); }
            }
            .mpv-form-group { margin-bottom: 18px; }
            .mpv-label { display: block; margin-bottom: 8px; font-size: 13px; font-weight: 500; color: #a78bfa; text-transform: uppercase; letter-spacing: 0.5px; }
            .mpv-input {
                width: 100%; padding: 12px; background: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 8px;
                color: white; font-size: 14px; transition: all 0.2s ease;
            }
            .mpv-input:focus { outline: none; border-color: #8b5cf6; background: rgba(255, 255, 255, 0.08); box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.2); }
            #stremio-mpv-modal select.mpv-input {
                appearance: auto; color-scheme: dark; cursor: pointer;
            }
            #stremio-mpv-modal select.mpv-input option {
                background-color: #232126; color: #eee;
            }
            .mpv-help { font-size: 12px; opacity: 0.5; margin-top: 6px; line-height: 1.4; }
            .mpv-actions {
                display: flex; justify-content: flex-end; gap: 12px; margin-top: 18px;
                padding-top: 16px; border-top: 1px solid rgba(255,255,255,0.08);
                flex-shrink: 0;
            }
            .mpv-btn {
                padding: 10px 20px; border-radius: 8px; cursor: pointer;
                border: none; font-weight: 600; font-size: 14px; transition: all 0.2s ease;
            }
            .mpv-btn-cancel { background: transparent; color: #aaa; }
            .mpv-btn-cancel:hover { color: white; background: rgba(255,255,255,0.05); }
            .mpv-btn-save { background: #8b5cf6; color: white; box-shadow: 0 4px 12px rgba(139, 92, 246, 0.3); }
            .mpv-btn-save:hover { background: #7c3aed; transform: translateY(-1px); box-shadow: 0 6px 15px rgba(139, 92, 246, 0.4); }

            .mpv-checkbox-group {
                display: flex; align-items: center; gap: 12px;
                background: rgba(255, 255, 255, 0.03); padding: 12px; border-radius: 10px;
                border: 1px solid rgba(255, 255, 255, 0.05);
            }
            #stremio-mpv-modal .mpv-option-pills input {
                position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; margin: 0; cursor: pointer;
            }
            .mpv-checkbox {
                width: 18px; height: 18px; min-width: 18px; min-height: 18px;
                cursor: pointer; accent-color: #8b5cf6;
                appearance: auto; -webkit-appearance: checkbox;
                margin: 0; filter: invert(0.8) hue-rotate(180deg) brightness(0.7);
            }
            .mpv-direct-association {
                margin-top: 8px; color: #ccc; font-size: 13px; cursor: pointer;
            }
            .mpv-provider-item {
                position: relative;
                padding: 8px;
                margin-bottom: 10px !important;
                border-radius: 10px;
                transition: background 0.18s ease, box-shadow 0.18s ease, opacity 0.2s ease;
            }
            .mpv-drag-handle { touch-action: none; user-select: none; }
            .mpv-drag-handle:hover { color: #fff !important; }
            .mpv-drag-handle:active, .mpv-provider-item.dragging .mpv-drag-handle { cursor: grabbing !important; color: #c4b5fd !important; }
            .mpv-provider-item.dragging {
                z-index: 10;
                opacity: 1;
                background: rgba(24, 20, 34, 0.96);
                box-shadow: inset 0 0 0 1px rgba(139, 92, 246, 0.6), 0 10px 24px rgba(0, 0, 0, 0.45);
                will-change: transform;
            }
            .mpv-provider-item.mpv-provider-disabled { opacity: 0.55; }
            .mpv-provider-item.mpv-provider-disabled .mpv-provider-label { color: #888; }
            .mpv-toggle-track {
                width: 36px; height: 20px; min-width: 36px;
                background: rgba(255,255,255,0.1);
                border-radius: 10px;
                position: relative;
                cursor: pointer;
                transition: background 0.25s ease, box-shadow 0.25s ease;
                outline: none;
                flex-shrink: 0;
            }
            .mpv-toggle-track:focus-visible { box-shadow: 0 0 0 2px rgba(139, 92, 246, 0.5); }
            .mpv-toggle-track[data-enabled="true"] { background: #8b5cf6; }
            .mpv-option-pills .mpv-pill-btn:has(input:focus-visible) { outline: 2px solid #a78bfa; outline-offset: 2px; }
            .mpv-toggle-thumb {
                width: 16px; height: 16px;
                background: white;
                border-radius: 50%;
                position: absolute; top: 2px; left: 2px;
                transition: transform 0.25s cubic-bezier(0.34, 1.56, 0.64, 1);
                box-shadow: 0 1px 3px rgba(0,0,0,0.3);
            }
            .mpv-toggle-track[data-enabled="true"] .mpv-toggle-thumb { transform: translateX(16px); }
            .mpv-btn-add { background: transparent; border: 1px dashed rgba(139, 92, 246, 0.5); color: #a78bfa; padding: 8px 16px; width: 100%; margin-bottom: 8px; position: relative; border-radius: 8px; font-weight: 600; cursor: pointer; transition: all 0.2s; }
            .mpv-btn-add:hover { border-color: #8b5cf6; background: rgba(139, 92, 246, 0.1); color: #fff; }
            .mpv-btn-remove { background: transparent; border: 1px solid rgba(239, 68, 68, 0.3); color: #ef4444; width: 28px; height: 28px; font-size: 14px; padding: 0; display: flex; align-items: center; justify-content: center; border-radius: 6px; cursor: pointer; transition: all 0.2s ease; }
            .mpv-btn-remove:hover { background: rgba(239, 68, 68, 0.2); border-color: #ef4444; color: #fff; transform: scale(1.05); }
            .mpv-dropdown { position: relative; display: inline-block; width: 100%; margin-bottom: 8px; }
            .mpv-dropdown-content {
                display: none; position: fixed;
                top: 50%; left: 50%; transform: translate(-50%, -50%) scale(0.95);
                opacity: 0;
                background: rgba(15, 15, 20, 0.95);
                backdrop-filter: blur(25px); -webkit-backdrop-filter: blur(25px);
                border: 1px solid rgba(139, 92, 246, 0.4);
                border-radius: 16px; padding: 20px; z-index: 100002;
                min-width: 320px; max-width: 400px;
                max-height: 80vh; overflow-y: auto;
                box-shadow: 0 25px 80px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.08) inset, 0 0 60px rgba(139, 92, 246, 0.15);
            }
              .mpv-dropdown-content.show { display: block; animation: submenuPop 0.25s cubic-bezier(0.34, 1.56, 0.64, 1) forwards; }
              @keyframes submenuPop { from { opacity: 0; transform: translate(-50%, -50%) scale(0.95); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
            .mpv-dropdown-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 100001; display: none; }
            .mpv-dropdown-overlay.show { display: block; animation: overlayFade 0.2s ease; }
            @keyframes overlayFade { from { opacity: 0; } to { opacity: 1; } }
            .mpv-dropdown-title { font-size: 16px; font-weight: 600; color: #fff; text-align: center; margin-bottom: 12px; }
            .mpv-dropdown-category {
                padding: 10px 16px 6px; font-size: 10px; color: #a78bfa;
                text-transform: uppercase; letter-spacing: 1px; font-weight: 600;
                margin-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 14px;
            }
            .mpv-dropdown-category:first-of-type { margin-top: 0; border-top: none; padding-top: 6px; }
            .mpv-dropdown-item {
                padding: 10px 16px; cursor: pointer; border-radius: 10px; transition: all 0.2s ease;
                display: flex; align-items: center; justify-content: space-between; font-size: 14px; color: #eee;
            }
            .mpv-dropdown-item:hover { background: linear-gradient(90deg, rgba(139, 92, 246, 0.2), rgba(139, 92, 246, 0.05)); color: #fff; padding-left: 20px; }
            .mpv-dropdown-item.disabled { opacity: 0.4; cursor: not-allowed; }
            .mpv-dropdown-item.disabled .mpv-dropdown-item-name { text-decoration: line-through; }
            .mpv-radio {
                appearance: none; -webkit-appearance: none;
                width: 18px; height: 18px; border: 2px solid rgba(139, 92, 246, 0.4);
                border-radius: 50%; outline: none; transition: all 0.2s ease;
                position: relative; cursor: pointer; flex-shrink: 0;
                margin: 0;
                display: flex; align-items: center; justify-content: center;
                box-sizing: border-box;
            }
            .mpv-radio:checked { border-color: #8b5cf6; background: rgba(139, 92, 246, 0.2); }
            .mpv-radio:checked::after {
                content: '';
                width: 8px; height: 8px; border-radius: 50%; background: #8b5cf6;
                box-shadow: 0 0 5px rgba(139, 92, 246, 0.5);
                display: block;
            }
            .mpv-radio-option label { line-height: 1; }
            .mpv-pill-btn {
                background: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.1);
                color: #ccc;
                padding: 8px 14px;
                border-radius: 20px;
                font-size: 13px;
                cursor: pointer;
                transition: all 0.2s ease;
            }
            .mpv-pill-btn:hover {
                background: rgba(255, 255, 255, 0.1);
                color: white;
            }
            .mpv-option-pills .mpv-pill-btn { position: relative; display: inline-flex; align-items: center; min-height: 40px; }
            .mpv-pill-btn.active,
            .mpv-option-pills .mpv-pill-btn:has(input:checked) {
                background: rgba(139, 92, 246, 0.8);
                color: white;
                border-color: #8b5cf6;
                box-shadow: 0 0 10px rgba(139, 92, 246, 0.3);
            }
            #mpv-release-groups-dropdown .mpv-group-option:hover {
                background: rgba(139, 92, 246, 0.2) !important;
            }
            .mpv-tooltip-help {
                display: inline-block !important;
                width: 14px;
                height: 14px;
                border-radius: 50%;
                background: rgba(255, 255, 255, 0.15);
                color: #ccc;
                font-size: 10px;
                font-weight: bold;
                cursor: help;
                margin-left: 6px;
                transition: all 0.2s ease;
                vertical-align: middle;
                line-height: 14px;
                text-align: center;
                text-decoration: none !important;
            }
            .mpv-tooltip-help:hover {
                background: rgba(139, 92, 246, 0.4);
                color: #fff;
            }
            .mpv-library-heading { display: flex; align-items: center; margin-bottom: 8px; gap: 4px; }
            .mpv-library-heading .mpv-label { margin: 0; }
            #stremio-mpv-modal .mpv-library-help-trigger {
                width: 20px; height: 20px; padding: 0; margin: 0 0 0 4px;
                border: 0; line-height: 20px; cursor: pointer;
            }
            .mpv-library-help-trigger:focus-visible { outline: 2px solid #a78bfa; outline-offset: 2px; }
            .mpv-library-details {
                margin-top: 8px; padding: 12px; border-radius: 8px;
                background: #232126; color: #eee; border: 1px solid rgba(139, 92, 246, 0.4);
                font-size: 12px; line-height: 1.5;
            }
            #stremio-mpv-modal .mpv-library-details[hidden] { display: none; }
            .mpv-library-details div + div { margin-top: 4px; }
        </style>
        <div class="mpv-modal-content">
            <div class="mpv-modal-header">
                <span class="mpv-modal-title">MPV Bridge Settings</span>
                <span style="font-size: 14px; opacity: 0.6; font-weight: normal; margin-left: 8px;">v${GM_info.script.version}</span>
                <span id="mpv-server-status" title="Checking server status..." style="display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: #fbbf24; margin-left: auto; box-shadow: 0 0 8px rgba(251, 191, 36, 0.4); transition: all 0.3s ease; flex-shrink: 0; cursor: help;"></span>
            </div>

            <div class="mpv-tab-nav" role="tablist" aria-label="Settings Tabs">
                <button type="button" class="mpv-tab-btn mpv-active" data-tab="providers" role="tab" aria-selected="true">Providers</button>
                <button type="button" class="mpv-tab-btn" data-tab="playback" role="tab" aria-selected="false">Playback</button>
                <button type="button" class="mpv-tab-btn" data-tab="advanced" role="tab" aria-selected="false">Advanced</button>
            </div>

            <div class="mpv-modal-body">
                <div class="mpv-tab-panel mpv-active" data-tab-panel="providers" role="tabpanel">
                    <div id="mpv-providers-container">
                        ${providersHTML}
                    </div>

                    <div class="mpv-dropdown">
                        <button class="mpv-btn mpv-btn-add" id="mpv-add-provider-btn">+ Add Provider</button>
                        <div class="mpv-dropdown-overlay" id="mpv-dropdown-overlay"></div>
                        <div class="mpv-dropdown-content" id="mpv-provider-dropdown">
                            <div class="mpv-dropdown-title">Select Provider</div>
                            <div class="mpv-dropdown-category">Providers</div>
                            ${AVAILABLE_PROVIDERS.providers.map((p) => `<div class="mpv-dropdown-item" data-id="${p.id}" data-name="${p.name}"><span class="mpv-dropdown-item-name">${p.name}</span></div>`).join("")}
                            <div class="mpv-dropdown-category">Debrid Services</div>
                            ${AVAILABLE_PROVIDERS.debrid.map((p) => {
      if (p.id === "torbox") {
        return `<div class="mpv-dropdown-item disabled" data-id="${p.id}" data-name="${p.name}" style="opacity: 0.4; cursor: not-allowed;"><span class="mpv-dropdown-item-name">${p.name}</span> <span class="mpv-tooltip-help" title="Disabled in May 2026 by Torbox">?</span></div>`;
      }
      const defaults = getProviderDefaults(p.id);
      let tooltipSpan = "";
      if (defaults.tooltip) {
        tooltipSpan = ` <span class="mpv-tooltip-help" title="${defaults.tooltip.replace(/"/g, "&quot;")}">?</span>`;
      }
      return `<div class="mpv-dropdown-item" data-id="${p.id}" data-name="${p.name}"><span class="mpv-dropdown-item-name">${p.name}</span>${tooltipSpan}</div>`;
    }).join("")}
                            <div style="margin-top: 16px; padding: 12px 16px; font-size: 12px; color: #666; text-align: center; border-top: 1px solid rgba(255,255,255,0.08);">
                                Missing your favorite service? <a href="https://github.com/gabszap/mpv-rpc/issues" target="_blank" style="color: #8b7bba; text-decoration: underline; font-size: 13px;">open an issue</a>
                            </div>
                        </div>
                    </div>
                    <button class="mpv-btn mpv-btn-add" id="mpv-add-custom">+ Add Custom</button>
                    <div class="mpv-help" style="margin-bottom: 20px; color: #aaa;">Copy the link from the addon's "Share" button.</div>
                </div>

                <div class="mpv-tab-panel" data-tab-panel="playback" role="tabpanel">
                    <div class="mpv-form-group">
                        <label class="mpv-label">Stream Mode</label>

                        <div class="mpv-radio-option" style="display: flex; align-items: center; gap: 14px; padding: 12px 16px; border-radius: 12px; cursor: pointer; margin-bottom: 8px; background: ${settings.playlistMode === "single" ? "rgba(139, 92, 246, 0.12)" : "rgba(255,255,255,0.03)"}; border: 1px solid ${settings.playlistMode === "single" ? "rgba(139, 92, 246, 0.4)" : "rgba(255,255,255,0.08)"}; transition: all 0.2s ease;">
                            <input type="radio" name="mpv-stream-mode" id="mpv-mode-single" value="single" class="mpv-radio" ${settings.playlistMode === "single" ? "checked" : ""}>
                            <div style="pointer-events: none; flex: 1;">
                                <label for="mpv-mode-single" style="cursor:pointer; font-size: 15px; font-weight: 600; display: block; margin-bottom: 2px;">Single Episode</label>
                                <div class="mpv-help" style="margin-top: 0; font-size: 12px; opacity: 0.6;">Load only the selected episode</div>
                            </div>
                        </div>

                        <div class="mpv-radio-option" style="display: flex; align-items: center; gap: 14px; padding: 12px 16px; border-radius: 12px; cursor: pointer; margin-bottom: 8px; background: ${settings.playlistMode === "batch" ? "rgba(139, 92, 246, 0.12)" : "rgba(255,255,255,0.03)"}; border: 1px solid ${settings.playlistMode === "batch" ? "rgba(139, 92, 246, 0.4)" : "rgba(255,255,255,0.08)"}; transition: all 0.2s ease;">
                            <input type="radio" name="mpv-stream-mode" id="mpv-mode-batch" value="batch" class="mpv-radio" ${settings.playlistMode === "batch" ? "checked" : ""}>
                            <div style="pointer-events: none; flex: 1;">
                                <label for="mpv-mode-batch" style="cursor:pointer; font-size: 15px; font-weight: 600; display: block; margin-bottom: 2px;">Batch Episodes</label>
                                <div class="mpv-help" style="margin-top: 0; font-size: 12px; opacity: 0.6;">Load selected + next episodes</div>
                            </div>
                        </div>

                        <div id="mpv-group-count" style="margin-bottom: 15px; padding-left: 42px; ${settings.playlistMode !== "batch" ? "display:none" : ""}">
                            <label class="mpv-label" style="font-size: 11px; color: #a78bfa; margin-bottom: 4px;">Next episodes to load</label>
                            <input type="number" id="mpv-ep-count" class="mpv-input" value="${settings.extraEpisodes}" min="1" max="25" style="width: 70px; padding: 8px;">
                        </div>

                        <div class="mpv-radio-option" style="display: flex; align-items: center; gap: 14px; padding: 12px 16px; border-radius: 12px; cursor: pointer; background: ${settings.playlistMode === "all" ? "rgba(139, 92, 246, 0.12)" : "rgba(255,255,255,0.03)"}; border: 1px solid ${settings.playlistMode === "all" ? "rgba(139, 92, 246, 0.4)" : "rgba(255,255,255,0.08)"}; transition: all 0.2s ease;">
                            <input type="radio" name="mpv-stream-mode" id="mpv-mode-all" value="all" class="mpv-radio" ${settings.playlistMode === "all" ? "checked" : ""}>
                            <div style="pointer-events: none; flex: 1;">
                                <label for="mpv-mode-all" style="cursor:pointer; font-size: 15px; font-weight: 600; display: block; margin-bottom: 2px;">Load All</label>
                                <div class="mpv-help" style="margin-top: 0; font-size: 12px; opacity: 0.6;">Loads all remaining episodes (may take a while)</div>
                            </div>
                        </div>
                    </div>

                    <fieldset class="mpv-form-group mpv-option-group" aria-describedby="mpv-auto-fetch-help">
                        <legend class="mpv-label">Auto-Fetch Episodes</legend>
                        ${optionPills("mpv-auto-fetch-mode", readAutoFetchMode(), [
      ["off", "Off"],
      ["sequential", "Next in order"],
      ["unwatched", "Next unwatched"]
    ])}
                        <ul class="mpv-help mpv-option-help" id="mpv-auto-fetch-help">
                            <li><strong>Next in order</strong> includes episodes you’ve already watched.</li>
                            <li><strong>Next unwatched</strong> skips episodes marked as watched in your Stremio profile. If history is unavailable, episodes stay in order.</li>
                        </ul>
                    </fieldset>

                    <fieldset class="mpv-form-group mpv-option-group" aria-describedby="mpv-resume-help">
                        <legend class="mpv-label">Resume from Stremio</legend>
                        ${optionPills("mpv-stremio-resume", stremio.resume, [
      ["always", "Always"],
      ["ask", "Ask in RPC console"],
      ["never", "Never"]
    ])}
                        <div class="mpv-help" id="mpv-resume-help">Ask gives you 30 seconds to choose in the terminal running MPV-RPC. Resume requires <code>STREMIO_SYNC=true</code> in the RPC <code>.env</code>.</div>
                    </fieldset>

                    <div class="mpv-form-group">
                        <label class="mpv-label">Preferred Release Group</label>
                        <div style="position: relative;">
                            <input type="text" id="mpv-preferred-group" class="mpv-input" placeholder="e.g. subsplease, judas" value="${settings.preferredGroup}">
                            <div id="mpv-release-groups-dropdown" style="display: none; position: fixed; max-height: 200px; overflow-y: auto; background: #151515; border: 1px solid rgba(139, 92, 246, 0.4); border-radius: 8px; z-index: 100003; box-shadow: 0 4px 15px rgba(0,0,0,0.5);"></div>
                        </div>
                        <div class="mpv-help" style="margin-top: 4px;">Bridge will try to pick streams from this group.</div>
                    </div>

                    <div class="mpv-form-group">
                        <label class="mpv-label">Preferred Quality</label>
                        <div class="mpv-quality-pills" style="display: flex; gap: 8px; flex-wrap: wrap;">
                            ${["4K", "2K", "1080p", "720p", "Unknown"].map((q) => {
      const isActive = settings.preferredQuality.split(",").map((s) => s.trim()).includes(q);
      return `<button type="button" class="mpv-pill-btn ${isActive ? "active" : ""}" data-quality="${q}">${q}</button>`;
    }).join("")}
                        </div>
                        <input type="hidden" id="mpv-preferred-quality" value="${settings.preferredQuality}">
                        <div class="mpv-help" style="margin-top: 6px;">Bridge will prioritize these resolutions.</div>
                    </div>

                    <div class="mpv-form-group">
                        <label class="mpv-label">Keyboard Shortcut</label>
                        <button type="button" id="mpv-shortcut-btn" class="mpv-input" style="width: 80px; text-align: center; text-transform: uppercase; font-weight: bold; cursor: pointer; border: 1px dashed rgba(139, 92, 246, 0.5);">${settings.mpvShortcut.toUpperCase()}</button>
                        <input type="hidden" id="mpv-shortcut" value="${settings.mpvShortcut}">
                        <div class="mpv-help" style="margin-top: 4px;">Click and press a key</div>
                    </div>


                </div>

                <div class="mpv-tab-panel" data-tab-panel="advanced" role="tabpanel">
                    <div class="mpv-form-group">
                        <div class="mpv-library-heading">
                            <label class="mpv-label" for="mpv-stremio-library">Library Management</label>
                            <button type="button" class="mpv-tooltip-help mpv-library-help-trigger" aria-label="About Library Management" aria-expanded="false" aria-controls="mpv-library-details">?</button>
                        </div>
                        <select id="mpv-stremio-library" class="mpv-input" aria-describedby="mpv-library-help">
                            <option value="off" ${stremio.libraryCreation === "off" ? "selected" : ""}>Do not create</option>
                            <option value="continue-watching" ${stremio.libraryCreation === "continue-watching" ? "selected" : ""}>Create in Continue Watching</option>
                            <option value="add-to-library" ${stremio.libraryCreation === "add-to-library" ? "selected" : ""}>Add to library</option>
                        </select>
                        <div class="mpv-help" id="mpv-library-help">For verified IMDb titles missing from your library when Stremio sync is enabled.</div>
                        <div class="mpv-library-details" id="mpv-library-details" hidden>
                            <div><strong>Do not create</strong> only updates existing entries.</div>
                            <div><strong>Create in Continue Watching</strong> saves progress without adding the title to your library.</div>
                            <div><strong>Add to library</strong> also saves the title to your library.</div>
                        </div>
                    </div>
                    <div class="mpv-form-group">
                        <label class="mpv-label">Debug Mode</label>
                        <div class="mpv-checkbox-group" style="justify-content: space-between;">
                            <span style="font-size: 13px; color: #ccc;">Log detailed info to browser console</span>
                            <div class="mpv-toggle-track mpv-debug-toggle" data-enabled="${GM_getValue("debug", false) ? "true" : "false"}" role="switch" aria-checked="${GM_getValue("debug", false) ? "true" : "false"}" tabindex="0" title="${GM_getValue("debug", false) ? "Enabled" : "Disabled"}">
                                <div class="mpv-toggle-thumb"></div>
                            </div>
                        </div>
                    </div>

                    <div class="mpv-form-group">
                        <label class="mpv-label">Floating Icons</label>
                        <div class="mpv-icon-mode-pills" style="display: flex; gap: 8px; flex-wrap: wrap;">
                            <button type="button" class="mpv-pill-btn ${selectedIconMode === "default" ? "active" : ""}" data-mode="default" style="flex: 1 1 calc(50% - 4px); font-size: 12px; padding: 10px 8px; text-align: center;">Show Both Icons</button>
                            <button type="button" class="mpv-pill-btn ${selectedIconMode === "config-only" ? "active" : ""}" data-mode="config-only" style="flex: 1 1 calc(50% - 4px); font-size: 12px; padding: 10px 8px; text-align: center;">Config Icon Only</button>
                            <button type="button" class="mpv-pill-btn ${selectedIconMode === "compact" ? "active" : ""}" data-mode="compact" style="flex: 1 1 calc(50% - 4px); font-size: 12px; padding: 10px 8px; text-align: center;">Compact Mode</button>
                            <button type="button" class="mpv-pill-btn ${selectedIconMode === "disabled" ? "active" : ""}" data-mode="disabled" style="flex: 1 1 calc(50% - 4px); font-size: 12px; padding: 10px 8px; text-align: center;">Hide All Icons</button>
                        </div>
                        <input type="hidden" id="mpv-icon-mode" value="${selectedIconMode}">
                        <div class="mpv-help" style="margin-top: 6px;">Controls the floating MPV / config buttons. Hide all icons can be reverted from the Violentmonkey/Tampermonkey menu: Open MPV Bridge Settings.</div>
                    </div>

                    <div class="mpv-form-group">
                        <label class="mpv-label">Direct Link</label>
                        <div style="display: flex; gap: 8px;">
                            <input type="text" id="mpv-direct-link" class="mpv-input" placeholder="Paste stream URL here..." style="flex: 1;">
                            <button class="mpv-btn mpv-btn-save" id="mpv-open-link" style="padding: 10px 16px; white-space: nowrap;">▶ Open</button>
                        </div>
                        ${directLinkEpisode?.episode ? `<label class="mpv-checkbox-group mpv-direct-association">
                                <input type="checkbox" class="mpv-checkbox" id="mpv-direct-link-episode">
                                <span>This link is the selected Stremio episode (S${directLinkEpisode.season}E${directLinkEpisode.episode})</span>
                            </label>
                            <div class="mpv-help">Use this episode for Stremio sync, resume and Auto-Fetch.</div>` : '<div class="mpv-help">Select an episode in Stremio to link a direct URL to it.</div>'}
                    </div>

                    <div class="mpv-form-group" style="margin-top: 30px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 20px;">
                        <label class="mpv-label">Custom MPV Arguments</label>
                        <input type="text" id="mpv-custom-args" class="mpv-input" placeholder="e.g. --fs --volume=50" value="${settings.mpvArgsStr}">
                        <div class="mpv-help" style="margin-top: 4px;">Pass extra flags to MPV. See <a href="https://github.com/mpv-player/mpv/blob/master/DOCS/man/options.rst" target="_blank" style="color: #a78bfa;">MPV manual</a></div>
                        <div style="margin-top: 12px;">
                            <span style="font-size: 11px; color: #a78bfa; margin-bottom: 6px; display: block; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">Presets</span>
                            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                                <button type="button" class="mpv-btn mpv-preset-btn" data-preset="--profile=gpu-hq --hwdec=auto --video-sync=display-resample --interpolation --tscale=oversample" style="flex: 1; font-size: 13px; padding: 10px 14px; background: rgba(255,255,255,0.05); color: #eee; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; transition: all 0.2s;">High Quality</button>
                                <button type="button" class="mpv-btn mpv-preset-btn" data-preset="--profile=high-quality --hwdec=auto --deband=yes --prefetch-playlist=yes --cache=yes --demuxer-max-bytes=400MiB --demuxer-max-back-bytes=50MiB --user-agent=&quot;Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0) like Gecko&quot;" style="flex: 1; font-size: 13px; padding: 10px 14px; background: rgba(255,255,255,0.05); color: #eee; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; transition: all 0.2s;">Anime</button>
                                <button type="button" class="mpv-btn mpv-preset-btn" data-preset="--profile=fast --hwdec=auto" style="flex: 1; font-size: 13px; padding: 10px 14px; background: rgba(255,255,255,0.05); color: #eee; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; transition: all 0.2s;">Low End</button>
                            </div>
                        </div>
                    </div>

                    <div class="mpv-form-group">
                        <button type="button" class="mpv-btn mpv-btn-cancel" id="mpv-clear-legacy-context">Clear legacy playback data</button>
                        <div class="mpv-help" style="margin-top: 6px;">Use when an older bridge saved the wrong title. Reopen the episode to rebuild its playback data.</div>
                    </div>

                    <div class="mpv-form-group" style="margin-top: 30px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 20px;">
                        <label class="mpv-label" style="color: #ef4444;">Danger Zone</label>
                        <button class="mpv-btn" id="mpv-reset-defaults" style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3); color: #ef4444; width: 100%; font-weight: 600; padding: 12px; transition: all 0.2s ease;">Reset to Defaults</button>
                        <div class="mpv-help" style="margin-top: 6px; text-align: center;">Reset all settings and providers to their default values</div>
                    </div>
                </div>
            </div>

            <div class="mpv-actions">
                <button class="mpv-btn mpv-btn-cancel" id="mpv-cancel">Cancel</button>
                <button class="mpv-btn mpv-btn-save" id="mpv-save">Save</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add("active"));
    try {
      const groupInput = modal.querySelector("#mpv-preferred-group");
      const groupDropdown = modal.querySelector("#mpv-release-groups-dropdown");
      if (groupInput && groupDropdown) {
        if (groupDropdown.parentElement !== modal) {
          modal.appendChild(groupDropdown);
        }
        const POPULAR_GROUPS = [
          "ASW",
          "Cleo",
          "Commie",
          "EMBER",
          "Erai-raws",
          "Golumpa",
          "HorribleSubs",
          "Judas",
          "Kitten",
          "MTBB",
          "NoobSubs",
          "Seadex",
          "SubsPlease",
          "ToonsHub",
          "VARYG",
          "Yameii",
          "Yousei-raws"
        ];
        const updateDropdown = () => {
          const val = groupInput.value;
          const parts = val.split(",");
          const currentTerm = parts[parts.length - 1].trim().toLowerCase();
          const selectedGroups = parts.slice(0, parts.length - 1).map((p) => p.trim().toLowerCase());
          const availableGroups = POPULAR_GROUPS.filter((g) => !selectedGroups.includes(g.toLowerCase()));
          let matches = availableGroups;
          if (currentTerm) {
            const startsWithMatch = [];
            const includesMatch = [];
            for (const g of availableGroups) {
              const lowerG = g.toLowerCase();
              if (lowerG.startsWith(currentTerm)) {
                startsWithMatch.push(g);
              } else if (lowerG.includes(currentTerm)) {
                includesMatch.push(g);
              }
            }
            matches = [...startsWithMatch, ...includesMatch];
          }
          if (matches.length === 0) {
            groupDropdown.style.display = "none";
            return;
          }
          groupDropdown.innerHTML = matches.map(
            (g) => `<div class="mpv-group-option" style="padding: 8px 12px; cursor: pointer; color: #eee; font-size: 13px; border-bottom: 1px solid rgba(255,255,255,0.05); transition: background 0.2s;">${g}</div>`
          ).join("");
          groupDropdown.style.display = "block";
          const rect = groupInput.getBoundingClientRect();
          groupDropdown.style.left = `${rect.left}px`;
          groupDropdown.style.width = `${rect.width}px`;
          const dropdownHeight = groupDropdown.offsetHeight;
          if (rect.bottom + dropdownHeight + 4 > window.innerHeight) {
            groupDropdown.style.top = `${rect.top - dropdownHeight - 4}px`;
          } else {
            groupDropdown.style.top = `${rect.bottom + 4}px`;
          }
          groupDropdown.querySelectorAll(".mpv-group-option").forEach((opt) => {
            opt.addEventListener("click", (e) => {
              e.stopPropagation();
              parts[parts.length - 1] = (parts.length > 1 ? " " : "") + opt.textContent;
              groupInput.value = `${parts.join(",").trim()}, `;
              groupInput.focus();
              updateDropdown();
            });
          });
        };
        groupInput.addEventListener("input", updateDropdown);
        groupInput.addEventListener("focus", updateDropdown);
        const modalBody = modal.querySelector(".mpv-modal-body");
        if (modalBody) {
          modalBody.addEventListener("scroll", () => {
            if (groupDropdown.style.display === "block") {
              groupDropdown.style.display = "none";
              groupInput.blur();
            }
          });
        }
        document.addEventListener("click", (e) => {
          if (e.target !== groupInput && !groupDropdown.contains(e.target)) {
            groupDropdown.style.display = "none";
          }
        });
      }
    } catch (e) {
      console.warn("Error populating release groups:", e);
    }
    updateProviderLabels(modal);
    const statusDot = modal.querySelector("#mpv-server-status");
    if (statusDot) {
      checkServer().then((isOnline) => {
        if (isOnline) {
          statusDot.style.background = "#10b981";
          statusDot.style.boxShadow = "0 0 8px rgba(16, 185, 129, 0.4)";
          statusDot.title = "Server Online";
        } else {
          statusDot.style.background = "#ef4444";
          statusDot.style.boxShadow = "0 0 8px rgba(239, 68, 68, 0.4)";
          statusDot.title = "Server Offline. Start the bridge: npm run bridge";
        }
      });
    }
    const tabButtons = modal.querySelectorAll(".mpv-tab-btn");
    const tabPanels = modal.querySelectorAll(".mpv-tab-panel");
    const providerDropdown = modal.querySelector("#mpv-provider-dropdown");
    const dropdownOverlay = modal.querySelector("#mpv-dropdown-overlay");
    const libraryHelpTrigger = modal.querySelector(".mpv-library-help-trigger");
    const libraryDetails = modal.querySelector("#mpv-library-details");
    const setLibraryHelpOpen = (open) => {
      libraryDetails.hidden = !open;
      libraryHelpTrigger.setAttribute("aria-expanded", String(open));
    };
    libraryHelpTrigger.addEventListener("click", () => setLibraryHelpOpen(libraryDetails.hidden));
    const switchTab = (tabName) => {
      tabButtons.forEach((button) => {
        const isActive = button.dataset.tab === tabName;
        button.classList.toggle("mpv-active", isActive);
        button.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      tabPanels.forEach((panel) => {
        panel.classList.toggle("mpv-active", panel.dataset.tabPanel === tabName);
      });
      modal.querySelector(".mpv-modal-body").scrollTop = 0;
      setLibraryHelpOpen(false);
      providerDropdown?.classList.remove("show");
      dropdownOverlay?.classList.remove("show");
      const groupDropdown = modal.querySelector("#mpv-release-groups-dropdown");
      if (groupDropdown) groupDropdown.style.display = "none";
    };
    tabButtons.forEach((button, index) => {
      button.addEventListener("click", () => switchTab(button.dataset.tab));
      button.addEventListener("keydown", (e) => {
        let nextIndex = index;
        if (e.key === "ArrowRight") {
          nextIndex = (index + 1) % tabButtons.length;
          e.preventDefault();
        } else if (e.key === "ArrowLeft") {
          nextIndex = (index - 1 + tabButtons.length) % tabButtons.length;
          e.preventDefault();
        }
        if (nextIndex !== index) {
          tabButtons[nextIndex].focus();
          switchTab(tabButtons[nextIndex].dataset.tab);
        }
      });
    });
    const iconModePills = modal.querySelectorAll(".mpv-icon-mode-pills .mpv-pill-btn");
    const iconModeInput = modal.querySelector("#mpv-icon-mode");
    if (iconModePills && iconModeInput) {
      iconModePills.forEach((pill) => {
        pill.addEventListener("click", () => {
          iconModePills.forEach((p) => {
            p.classList.remove("active");
          });
          pill.classList.add("active");
          iconModeInput.value = pill.dataset.mode;
        });
      });
    }
    const countGroup = modal.querySelector("#mpv-group-count");
    const radioButtons = modal.querySelectorAll('input[name="mpv-stream-mode"]');
    const radioOptions = modal.querySelectorAll(".mpv-radio-option");
    const updateRadioStyles = () => {
      radioOptions.forEach((option, _index) => {
        const radio = option.querySelector('input[type="radio"]');
        if (radio.checked) {
          option.style.background = "rgba(139, 92, 246, 0.15)";
          option.style.borderColor = "rgba(139, 92, 246, 0.4)";
        } else {
          option.style.background = "transparent";
          option.style.borderColor = "rgba(255,255,255,0.08)";
        }
      });
      const batchRadio = modal.querySelector("#mpv-mode-batch");
      countGroup.style.display = batchRadio.checked ? "block" : "none";
    };
    radioButtons.forEach((radio) => {
      radio.addEventListener("change", updateRadioStyles);
    });
    radioOptions.forEach((option) => {
      option.addEventListener("click", () => {
        const radio = option.querySelector('input[type="radio"]');
        radio.checked = true;
        updateRadioStyles();
      });
    });
    const pillBtns = modal.querySelectorAll(".mpv-quality-pills .mpv-pill-btn");
    const qualityInput = modal.querySelector("#mpv-preferred-quality");
    pillBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        btn.classList.toggle("active");
        const activeQualities = Array.from(modal.querySelectorAll(".mpv-quality-pills .mpv-pill-btn.active")).map(
          (b) => b.dataset.quality
        );
        qualityInput.value = activeQualities.join(",");
      });
    });
    let finishProviderDrag = () => {
    };
    const closeModal = () => {
      finishProviderDrag(true);
      modal.classList.remove("active");
      setTimeout(() => modal.remove(), 300);
      document.removeEventListener("keydown", handleEsc);
    };
    const initialMpvArgs = settings.mpvArgsStr;
    const hasUnsavedMpvArgsChanges = () => {
      const currentArgsInput = modal.querySelector("#mpv-custom-args");
      return currentArgsInput && currentArgsInput.value.trim() !== initialMpvArgs;
    };
    const attemptClose = () => {
      if (hasUnsavedMpvArgsChanges()) {
        showConfirmModal(
          "Unsaved Changes",
          "You have unsaved changes. Discard them?",
          () => closeModal(),
          "Discard",
          "Stay"
        );
      } else {
        closeModal();
      }
    };
    const handleEsc = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!libraryDetails.hidden) {
          setLibraryHelpOpen(false);
          libraryHelpTrigger.focus();
          return;
        }
        attemptClose();
      }
    };
    document.addEventListener("keydown", handleEsc);
    modal.querySelectorAll(".mpv-preset-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const preset = e.target.dataset.preset;
        const input = modal.querySelector("#mpv-custom-args");
        if (input) {
          input.value = preset;
        }
      });
    });
    modal.querySelector("#mpv-cancel").addEventListener("click", attemptClose);
    modal.querySelector("#mpv-save").addEventListener("click", () => {
      saveConfig();
      closeModal();
    });
    const clearLegacyButton = modal.querySelector("#mpv-clear-legacy-context");
    clearLegacyButton.addEventListener("click", async () => {
      clearLegacyButton.disabled = true;
      try {
        if (await clearLegacyPlaybackContext()) showToast("Legacy playback data cleared", "success");
        else showToast("No legacy playback data found", "info");
      } catch {
        showToast("Could not clear legacy playback data. Check the bridge.", "error");
      } finally {
        clearLegacyButton.disabled = false;
      }
    });
    modal.querySelector("#mpv-reset-defaults")?.addEventListener("click", () => {
      showConfirmModal(
        "Reset Settings",
        "Are you sure you want to reset all settings to their defaults? This cannot be undone.",
        () => {
          GM_setValue("providers", DEFAULT_ACTIVE);
          GM_setValue("playlistMode", "batch");
          GM_setValue("playlistHistoryMode", "sequential");
          GM_setValue("stremioSettings", {});
          GM_setValue("extraEpisodes", 2);
          GM_setValue("mpvShortcut", "v");
          GM_setValue("preferredGroup", "");
          GM_setValue("preferredQuality", "");
          GM_setValue("mpvArgsStr", "");
          GM_setValue("debug", false);
          GM_setValue("configVersion", CURRENT_CONFIG_VERSION);
          GM_setValue("autofetch", true);
          GM_setValue("iconMode", "default");
          updateButtonInfo();
          settings.providers = [...DEFAULT_ACTIVE];
          settings.playlistMode = "batch";
          settings.extraEpisodes = 2;
          settings.mpvShortcut = "v";
          settings.preferredGroup = "";
          settings.preferredQuality = "";
          settings.mpvArgsStr = "";
          showToast("Settings reset to defaults", "success");
          closeModal();
        },
        "Yes, Reset"
      );
    });
    const resetBtn = modal.querySelector("#mpv-reset-defaults");
    if (resetBtn) {
      resetBtn.addEventListener("mouseenter", () => {
        resetBtn.style.background = "rgba(239, 68, 68, 0.25)";
      });
      resetBtn.addEventListener("mouseleave", () => {
        resetBtn.style.background = "rgba(239, 68, 68, 0.15)";
      });
    }
    const openDirectLink = async (forceOpen = false) => {
      const linkInput = modal.querySelector("#mpv-direct-link");
      const url = linkInput?.value?.trim();
      const directLinkGroup = linkInput?.closest(".mpv-form-group");
      const openBtn = modal.querySelector("#mpv-open-link");
      const episodeLink = modal.querySelector("#mpv-direct-link-episode");
      if (openBtn.disabled) return;
      const existingForceBtn = directLinkGroup?.querySelector(".mpv-force-open-btn");
      if (existingForceBtn) existingForceBtn.remove();
      if (!url) {
        showToast("Please paste a URL first", "error");
        return;
      }
      if (!forceOpen && /%[0-9A-Fa-f]{2}/.test(url)) {
        showToast("URL contains encoded characters - may not work correctly", "error");
        const forceBtn = document.createElement("button");
        forceBtn.className = "mpv-btn mpv-force-open-btn";
        forceBtn.textContent = "⚠️ Open Anyway";
        forceBtn.style.cssText = "margin-top: 8px; background: rgba(239, 68, 68, 0.2); border: 1px solid rgba(239, 68, 68, 0.5); color: #ef4444; width: 100%; padding: 8px;";
        forceBtn.addEventListener("click", () => openDirectLink(true));
        directLinkGroup?.appendChild(forceBtn);
        return;
      }
      let title;
      try {
        const urlObj = new URL(url);
        const pathname = urlObj.pathname;
        const filename = pathname.split("/").pop() || "";
        title = filename.replace(/\.[^.]+$/, "").replace(/[._-]/g, " ").trim();
        if (!title || title.length < 3) {
          title = urlObj.hostname;
        }
      } catch {
        title = "Direct Link";
      }
      openBtn.textContent = "⏳";
      openBtn.disabled = true;
      try {
        if (!await checkServer()) {
          showToast("Server offline! Run: npm run bridge", "error");
          return;
        }
        if (episodeLink?.checked) {
          await openStremioDirectLink(url, directLinkRoute);
          episodeLink.checked = false;
        } else {
          await new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
              method: "POST",
              url: `${CONFIG.SERVER_URL}/play`,
              headers: { "Content-Type": "application/json" },
              data: JSON.stringify({
                playlist: [{ url, title }],
                contentTitle: title,
                args: settings.mpvArgsStr
              }),
              onload: (r) => r.status === 200 ? resolve() : reject(new Error("Server error")),
              onerror: () => reject(new Error("Connection failed"))
            });
          });
          showToast("Opening in MPV...", "success");
        }
        linkInput.value = "";
      } catch (err) {
        showToast(`Failed: ${err.message}`, "error");
      } finally {
        openBtn.textContent = "▶ Open";
        openBtn.disabled = false;
      }
    };
    modal.querySelector("#mpv-open-link").addEventListener("click", () => openDirectLink(false));
    const shortcutBtn = modal.querySelector("#mpv-shortcut-btn");
    const shortcutInput = modal.querySelector("#mpv-shortcut");
    let capturingShortcut = false;
    shortcutBtn.addEventListener("click", () => {
      capturingShortcut = true;
      shortcutBtn.textContent = "...";
      shortcutBtn.style.borderColor = "#8b5cf6";
      shortcutBtn.style.animation = "pulse 1s infinite";
    });
    document.addEventListener(
      "keydown",
      (e) => {
        if (!capturingShortcut) return;
        e.preventDefault();
        e.stopPropagation();
        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        shortcutInput.value = key;
        shortcutBtn.textContent = key.toUpperCase();
        shortcutBtn.style.borderColor = "rgba(139, 92, 246, 0.5)";
        shortcutBtn.style.animation = "";
        capturingShortcut = false;
      },
      true
    );
    modal.querySelectorAll(".mpv-provider-toggle").forEach((toggle) => {
      toggle.addEventListener("click", (e) => {
        const track = e.currentTarget;
        const isEnabled = track.dataset.enabled === "true";
        const newEnabled = !isEnabled;
        track.dataset.enabled = newEnabled ? "true" : "false";
        track.setAttribute("aria-checked", newEnabled ? "true" : "false");
        track.title = newEnabled ? "Enabled" : "Disabled";
        const item = track.closest(".mpv-provider-item");
        if (item) item.classList.toggle("mpv-provider-disabled", !newEnabled);
        const input = modal.querySelector(`.mpv-provider-input[data-id="${track.dataset.id}"]`);
        if (input) {
          input.style.opacity = newEnabled ? "1" : "0.5";
          input.style.pointerEvents = newEnabled ? "auto" : "none";
        }
      });
      toggle.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle.click();
        }
      });
    });
    const debugToggle = modal.querySelector(".mpv-debug-toggle");
    if (debugToggle) {
      debugToggle.addEventListener("click", () => {
        const isEnabled = debugToggle.dataset.enabled === "true";
        const newEnabled = !isEnabled;
        debugToggle.dataset.enabled = newEnabled ? "true" : "false";
        debugToggle.setAttribute("aria-checked", newEnabled ? "true" : "false");
        debugToggle.title = newEnabled ? "Enabled" : "Disabled";
        GM_setValue("debug", newEnabled);
      });
      debugToggle.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          debugToggle.click();
        }
      });
    }
    modal.querySelectorAll(".mpv-provider-input").forEach((input) => {
      input.addEventListener("blur", (e) => {
        const providerId = e.target.dataset.id;
        const url = e.target.value.trim();
        if (providerId.startsWith("custom") && url) {
          updateSingleProviderLabel(modal, providerId, url);
        }
      });
    });
    const addProviderBtn = modal.querySelector("#mpv-add-provider-btn");
    if (addProviderBtn && providerDropdown) {
      const showDropdown = () => {
        const container = modal.querySelector("#mpv-providers-container");
        providerDropdown.querySelectorAll(".mpv-dropdown-item").forEach((item) => {
          const exists = container.querySelector(`[data-id="${item.dataset.id}"]`);
          item.classList.toggle("disabled", !!exists);
        });
        modal.appendChild(dropdownOverlay);
        modal.appendChild(providerDropdown);
        providerDropdown.classList.add("show");
        dropdownOverlay?.classList.add("show");
      };
      const hideDropdown = () => {
        providerDropdown.classList.remove("show");
        dropdownOverlay?.classList.remove("show");
      };
      addProviderBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (providerDropdown.classList.contains("show")) {
          hideDropdown();
        } else {
          showDropdown();
        }
      });
      dropdownOverlay?.addEventListener("click", hideDropdown);
    }
    providerDropdown.addEventListener("click", (e) => {
      const item = e.target.closest(".mpv-dropdown-item");
      if (!item || item.classList.contains("disabled") || item.dataset.id === "torbox") return;
      const id = item.dataset.id;
      const name = item.dataset.name;
      const container = modal.querySelector("#mpv-providers-container");
      const defaults = getProviderDefaults(id);
      const initialUrl = defaults.url;
      const tooltipAttr = defaults.tooltip ? `title="${defaults.tooltip.replace(/"/g, "&quot;")}"` : "";
      const helpSpan = defaults.tooltip ? `<span class="mpv-tooltip-help" ${tooltipAttr}>?</span>` : "";
      const placeholder = defaults.placeholder;
      const newProviderHTML = `
            <div class="mpv-form-group mpv-provider-item" data-id="${id}">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
                    <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                        <button type="button" class="mpv-drag-handle" title="Drag to reorder" style="background: transparent; border: none; color: #666; cursor: grab; padding: 4px; display: flex; align-items: center; justify-content: center; transition: color 0.2s; font-size: 16px; flex-shrink: 0;">☰</button>
                        <div class="mpv-toggle-track mpv-provider-toggle" data-id="${id}" data-enabled="true" role="switch" aria-checked="true" tabindex="0" title="Enabled">
                            <div class="mpv-toggle-thumb"></div>
                        </div>
                        <label class="mpv-label mpv-provider-label" data-id="${id}" style="margin: 0; cursor: pointer; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${name}${helpSpan}</label>
                    </div>
                    <div style="display: flex; gap: 4px; flex-shrink: 0;">
                        <button type="button" class="mpv-btn mpv-btn-remove mpv-remove-provider" title="Remove">🗑</button>
                    </div>
                </div>
                <input type="text" data-id="${id}" class="mpv-input mpv-provider-input" placeholder="${placeholder}" value="${initialUrl}">
            </div>
        `;
      const firstCustom = container.querySelector('[data-id^="custom"]');
      if (firstCustom) {
        firstCustom.insertAdjacentHTML("beforebegin", newProviderHTML);
      } else {
        container.insertAdjacentHTML("beforeend", newProviderHTML);
      }
      const newToggle = container.querySelector(`[data-id="${id}"].mpv-provider-toggle`);
      newToggle?.addEventListener("click", (ev) => {
        const track = ev.currentTarget;
        const isEnabled = track.dataset.enabled === "true";
        const newEnabled = !isEnabled;
        track.dataset.enabled = newEnabled ? "true" : "false";
        track.setAttribute("aria-checked", newEnabled ? "true" : "false");
        track.title = newEnabled ? "Enabled" : "Disabled";
        const pItem = track.closest(".mpv-provider-item");
        if (pItem) pItem.classList.toggle("mpv-provider-disabled", !newEnabled);
        const input = container.querySelector(`.mpv-provider-input[data-id="${track.dataset.id}"]`);
        if (input) {
          input.style.opacity = newEnabled ? "1" : "0.5";
          input.style.pointerEvents = newEnabled ? "auto" : "none";
        }
      });
      newToggle?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          newToggle.click();
        }
      });
      const newInput = container.querySelector(`.mpv-provider-input[data-id="${id}"]`);
      newInput?.addEventListener("blur", (ev) => {
        const providerId = ev.target.dataset.id;
        const url = ev.target.value.trim();
        if (providerId.startsWith("custom") && url) {
          updateSingleProviderLabel(modal, providerId, url);
        }
      });
      providerDropdown.classList.remove("show");
      dropdownOverlay?.classList.remove("show");
    });
    modal.querySelector("#mpv-add-custom").addEventListener("click", () => {
      const container = modal.querySelector("#mpv-providers-container");
      const existingCustoms = container.querySelectorAll('[data-id^="custom"]');
      let maxNum = 0;
      existingCustoms.forEach((el) => {
        const num = parseInt(el.dataset.id.replace("custom", ""), 10) || 0;
        if (num > maxNum) maxNum = num;
      });
      const newNum = maxNum + 1;
      const newId = `custom${newNum}`;
      const newProviderHTML = `
            <div class="mpv-form-group mpv-provider-item" data-id="${newId}">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
                    <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                        <button type="button" class="mpv-drag-handle" title="Drag to reorder" style="background: transparent; border: none; color: #666; cursor: grab; padding: 4px; display: flex; align-items: center; justify-content: center; transition: color 0.2s; font-size: 16px; flex-shrink: 0;">☰</button>
                        <div class="mpv-toggle-track mpv-provider-toggle" data-id="${newId}" data-enabled="true" role="switch" aria-checked="true" tabindex="0" title="Enabled">
                            <div class="mpv-toggle-thumb"></div>
                        </div>
                        <label class="mpv-label" style="margin: 0; cursor: pointer; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">Custom ${newNum}</label>
                    </div>
                    <div style="display: flex; gap: 4px; flex-shrink: 0;">
                        <button type="button" class="mpv-btn mpv-btn-remove mpv-remove-provider" title="Remove">🗑</button>
                    </div>
                </div>
                <input type="text" data-id="${newId}" class="mpv-input mpv-provider-input" placeholder="Paste manifest.json link here" value="">
            </div>
        `;
      container.insertAdjacentHTML("beforeend", newProviderHTML);
      const newToggle = container.querySelector(`[data-id="${newId}"].mpv-provider-toggle`);
      newToggle?.addEventListener("click", (e) => {
        const track = e.currentTarget;
        const isEnabled = track.dataset.enabled === "true";
        const newEnabled = !isEnabled;
        track.dataset.enabled = newEnabled ? "true" : "false";
        track.setAttribute("aria-checked", newEnabled ? "true" : "false");
        track.title = newEnabled ? "Enabled" : "Disabled";
        const item = track.closest(".mpv-provider-item");
        if (item) item.classList.toggle("mpv-provider-disabled", !newEnabled);
        const input = container.querySelector(`.mpv-provider-input[data-id="${track.dataset.id}"]`);
        if (input) {
          input.style.opacity = newEnabled ? "1" : "0.5";
          input.style.pointerEvents = newEnabled ? "auto" : "none";
        }
      });
      newToggle?.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          newToggle.click();
        }
      });
    });
    modal.addEventListener("click", (e) => {
      const removeBtn = e.target.closest(".mpv-remove-provider");
      if (removeBtn) {
        const item = removeBtn.closest(".mpv-provider-item");
        if (item) item.remove();
      }
      if (e.target === modal) attemptClose();
    });
    let draggedItem = null;
    let activeDragPointerId = null;
    let activeDragHandle = null;
    let dragStartClientY = 0;
    let dragOffsetY = 0;
    let settleTimer = null;
    let settlingItem = null;
    const prefersReducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const clearSettlingItem = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (settlingItem) {
        settlingItem.classList.remove("dragging");
        settlingItem.style.transition = "";
        settlingItem.style.transform = "";
        settlingItem = null;
      }
    };
    const animateFlipItems = (elements, beforeTops) => {
      if (prefersReducedMotion()) return;
      const moved = [];
      for (const el of elements) {
        const beforeTop = beforeTops.get(el);
        if (beforeTop === void 0) continue;
        const deltaY = beforeTop - el.getBoundingClientRect().top;
        if (Math.abs(deltaY) < 0.5) continue;
        el.style.transition = "none";
        el.style.transform = `translate3d(0, ${deltaY}px, 0)`;
        moved.push(el);
      }
      if (moved.length === 0) return;
      void moved[0].offsetHeight;
      for (const el of moved) {
        el.style.transition = "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)";
        el.style.transform = "translate3d(0, 0, 0)";
        const cleanup = () => {
          if (el !== draggedItem && el !== settlingItem) {
            el.style.transition = "";
            el.style.transform = "";
          }
        };
        el.addEventListener("transitionend", cleanup, { once: true });
      }
    };
    const handleProviderPointerMove = (e) => {
      if (!draggedItem || activeDragPointerId !== null && e.pointerId !== activeDragPointerId) return;
      const container = modal.querySelector("#mpv-providers-container");
      if (!container) return;
      dragOffsetY = e.clientY - dragStartClientY;
      draggedItem.style.transition = "none";
      draggedItem.style.transform = `translate3d(0, ${dragOffsetY}px, 0)`;
      const draggedRect = draggedItem.getBoundingClientRect();
      const draggedCenterY = draggedRect.top + draggedRect.height / 2;
      const siblings = Array.from(container.querySelectorAll(".mpv-provider-item")).filter(
        (el) => el !== draggedItem
      );
      let insertBeforeEl = null;
      for (const sibling of siblings) {
        const rect = sibling.getBoundingClientRect();
        if (draggedCenterY < rect.top + rect.height / 2) {
          insertBeforeEl = sibling;
          break;
        }
      }
      const needsMove = insertBeforeEl ? draggedItem.nextElementSibling !== insertBeforeEl : container.lastElementChild !== draggedItem;
      if (!needsMove) return;
      const beforeTops = new Map(siblings.map((el) => [el, el.getBoundingClientRect().top]));
      const draggedTopBefore = draggedRect.top;
      if (insertBeforeEl) {
        container.insertBefore(draggedItem, insertBeforeEl);
      } else {
        container.appendChild(draggedItem);
      }
      const layoutShift = draggedItem.getBoundingClientRect().top - draggedTopBefore;
      dragStartClientY += layoutShift;
      dragOffsetY = e.clientY - dragStartClientY;
      draggedItem.style.transition = "none";
      draggedItem.style.transform = `translate3d(0, ${dragOffsetY}px, 0)`;
      animateFlipItems(siblings, beforeTops);
    };
    const handleProviderPointerEnd = () => finishProviderDrag(false);
    const handleProviderWindowBlur = () => finishProviderDrag(true);
    finishProviderDrag = (immediate = false) => {
      const item = draggedItem;
      if (!item) {
        if (immediate) clearSettlingItem();
        return;
      }
      if (activeDragHandle && activeDragPointerId !== null) {
        try {
          if (activeDragHandle.hasPointerCapture?.(activeDragPointerId)) {
            activeDragHandle.releasePointerCapture(activeDragPointerId);
          }
        } catch {
        }
      }
      const remainingOffset = dragOffsetY;
      draggedItem = null;
      activeDragPointerId = null;
      activeDragHandle = null;
      dragOffsetY = 0;
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", handleProviderPointerMove);
      window.removeEventListener("pointerup", handleProviderPointerEnd);
      window.removeEventListener("pointercancel", handleProviderPointerEnd);
      window.removeEventListener("blur", handleProviderWindowBlur);
      if (immediate || prefersReducedMotion() || Math.abs(remainingOffset) < 1) {
        item.classList.remove("dragging");
        item.style.transition = "";
        item.style.transform = "";
        return;
      }
      settlingItem = item;
      item.style.transition = "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)";
      item.style.transform = "translate3d(0, 0, 0)";
      const done = () => {
        if (settlingItem === item) clearSettlingItem();
      };
      item.addEventListener("transitionend", done, { once: true });
      settleTimer = setTimeout(done, 210);
    };
    modal.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const handle = e.target.closest(".mpv-drag-handle");
      if (!handle) return;
      const item = handle.closest(".mpv-provider-item");
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      finishProviderDrag(true);
      clearSettlingItem();
      draggedItem = item;
      activeDragPointerId = e.pointerId;
      activeDragHandle = handle;
      dragStartClientY = e.clientY;
      dragOffsetY = 0;
      item.classList.add("dragging");
      item.style.transition = "none";
      item.style.transform = "translate3d(0, 0, 0)";
      document.body.style.cursor = "grabbing";
      try {
        handle.setPointerCapture?.(e.pointerId);
      } catch {
      }
      window.addEventListener("pointermove", handleProviderPointerMove);
      window.addEventListener("pointerup", handleProviderPointerEnd);
      window.addEventListener("pointercancel", handleProviderPointerEnd);
      window.addEventListener("blur", handleProviderWindowBlur);
    });
    modal.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const handle = e.target.closest(".mpv-drag-handle");
      if (!handle) return;
      const item = handle.closest(".mpv-provider-item");
      const container = modal.querySelector("#mpv-providers-container");
      if (!item || !container) return;
      const swapTarget = e.key === "ArrowUp" ? item.previousElementSibling : item.nextElementSibling;
      if (!swapTarget) return;
      e.preventDefault();
      const items = [item, swapTarget];
      const beforeTops = new Map(items.map((el) => [el, el.getBoundingClientRect().top]));
      if (e.key === "ArrowUp") {
        container.insertBefore(item, swapTarget);
      } else {
        container.insertBefore(swapTarget, item);
      }
      animateFlipItems(items, beforeTops);
      handle.focus();
    });
  }
  function saveConfig() {
    const modal = document.getElementById("stremio-mpv-modal");
    const countInput = modal.querySelector("#mpv-ep-count");
    const selectedMode = modal.querySelector('input[name="mpv-stream-mode"]:checked');
    const shortcutInput = modal.querySelector("#mpv-shortcut");
    const preferredGroupInput = modal.querySelector("#mpv-preferred-group");
    const preferredQualityInput = modal.querySelector("#mpv-preferred-quality");
    const customArgsInput = modal.querySelector("#mpv-custom-args");
    const providerItems = Array.from(modal.querySelectorAll(".mpv-provider-item"));
    settings.providers = providerItems.map((item) => {
      const id = item.dataset.id;
      const input = item.querySelector(".mpv-provider-input");
      const toggle = item.querySelector(".mpv-provider-toggle");
      const label = item.querySelector(".mpv-label");
      let url = input ? input.value.trim() : "";
      if (url?.includes("/manifest.json")) {
        url = url.split("/manifest.json")[0];
      }
      const allProviders = [...AVAILABLE_PROVIDERS.providers, ...AVAILABLE_PROVIDERS.debrid];
      const knownProvider = allProviders.find((d) => d.id === id);
      const isEnabled = toggle ? toggle.dataset.enabled === "true" : true;
      return {
        id,
        name: knownProvider ? knownProvider.name : label?.textContent || id,
        url,
        enabled: isEnabled
      };
    });
    GM_setValue("providers", settings.providers);
    settings.extraEpisodes = Math.max(1, Math.min(25, parseInt(countInput.value, 10) || 2));
    GM_setValue("extraEpisodes", settings.extraEpisodes);
    settings.playlistMode = selectedMode ? selectedMode.value : "batch";
    GM_setValue("playlistMode", settings.playlistMode);
    const autoFetchMode = modal.querySelector('input[name="mpv-auto-fetch-mode"]:checked')?.value;
    const autoFetchEnabled = autoFetchMode !== "off";
    GM_setValue("autofetch", autoFetchEnabled);
    GM_setValue("playlistHistoryMode", autoFetchMode === "unwatched" ? "unwatched" : "sequential");
    GM_setValue(
      "stremioSettings",
      (0, import_stremio_protocol3.sanitizeStremioSettings)({
        resume: modal.querySelector('input[name="mpv-stremio-resume"]:checked')?.value,
        libraryCreation: modal.querySelector("#mpv-stremio-library")?.value
      })
    );
    settings.mpvShortcut = (shortcutInput.value || "v").toLowerCase();
    GM_setValue("mpvShortcut", settings.mpvShortcut);
    settings.preferredGroup = preferredGroupInput ? preferredGroupInput.value.trim() : "";
    GM_setValue("preferredGroup", settings.preferredGroup);
    settings.preferredQuality = preferredQualityInput ? preferredQualityInput.value.trim() : "";
    GM_setValue("preferredQuality", settings.preferredQuality);
    settings.mpvArgsStr = customArgsInput ? customArgsInput.value.trim() : "";
    GM_setValue("mpvArgsStr", settings.mpvArgsStr);
    const debugToggle = modal.querySelector(".mpv-debug-toggle");
    const debugEnabled = debugToggle ? debugToggle.dataset.enabled === "true" : GM_getValue("debug", false);
    GM_setValue("debug", debugEnabled);
    GM_setValue("configVersion", CURRENT_CONFIG_VERSION);
    const iconModeSelect = modal.querySelector("#mpv-icon-mode");
    const validIconModes = ["default", "config-only", "compact", "disabled"];
    const selectedIconMode = iconModeSelect ? iconModeSelect.value : "default";
    const iconMode = validIconModes.includes(selectedIconMode) ? selectedIconMode : "default";
    GM_setValue("iconMode", iconMode);
    updateButtonInfo();
    showToast("Settings saved!", "success");
    try {
      const bridgeConfig = buildCurrentBridgeConfig();
      bridgeState.pendingConfig = bridgeConfig;
      postBridgeConfig(bridgeConfig).then(() => {
        if (bridgeState.pendingConfig === bridgeConfig) {
          bridgeState.pendingConfig = null;
        }
        log("Config synced to bridge");
      }).catch((error) => {
        log("Failed to sync config to bridge:", error.message);
      });
    } catch (error) {
      log("Failed to build bridge config:", error.message);
    }
  }

  // stremio-mpv-bridge/userscript/src/stream-menu.js
  var STREAM_LINK = 'a[href*="#/player/"]';
  var STREAM_MENU = '[class*="portal-menu-"] > [class*="menu-"], [class*="context-menu-content"]';
  var MENU_OPTION = ':scope > [class*="menu-option-"], :scope > [class*="context-menu-option-container"]';
  var MAX_STREAM_BYTES = 256 * 1024;
  async function readStremioMenuStream(href, origin, episode) {
    try {
      const link = new URL(href, origin);
      if (link.origin !== origin) return null;
      const match = /^#\/player\/([^/]+)\/[^/]*\/[^/]*\/series\/([^/]+)\/([^/]+)\/?$/.exec(link.hash);
      if (!match || decodeURIComponent(match[2]) !== episode?.seriesId || decodeURIComponent(match[3]) !== episode.videoId)
        return null;
      const encoded = decodeURIComponent(match[1]);
      if (encoded.length > MAX_STREAM_BYTES) return null;
      let length = 0;
      const limit = new TransformStream({
        transform(chunk, controller) {
          length += chunk.byteLength;
          if (length > MAX_STREAM_BYTES) controller.error(new Error("Invalid Stremio stream length"));
          else controller.enqueue(chunk);
        }
      });
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      const body = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).pipeThrough(limit);
      const stream = await new Response(body).json();
      if (typeof stream?.url !== "string" || stream.behaviorHints?.proxyHeaders || /[\r\n]/.test(stream.url))
        return null;
      const source = new URL(stream.url);
      return source.protocol === "https:" || source.protocol === "http:" ? stream.url : null;
    } catch {
      return null;
    }
  }
  function installStreamContextMenu() {
    let selected = null;
    const handled = /* @__PURE__ */ new WeakSet();
    const rememberStream = ({ target, type }) => {
      if (!(target instanceof Element) || target.closest(STREAM_MENU)) return;
      const anchor = target.closest(STREAM_LINK);
      if (!anchor && type === "contextmenu") return;
      const route = window.location.hash;
      if (selected && selected.anchor === anchor && selected.route === route) return;
      selected = anchor ? { anchor, route } : null;
    };
    async function addAction(menu) {
      const selection = selected;
      if (!selection || selection.route !== window.location.hash || handled.has(menu)) return;
      const play = menu.querySelector(MENU_OPTION);
      const nativeLabel = play?.lastElementChild;
      if (!nativeLabel?.textContent.trim()) return;
      handled.add(menu);
      const url = await readStremioMenuStream(selection.anchor.href, window.location.origin, parseCurrentURL());
      if (!url || !menu.isConnected || selected !== selection || selection.route !== window.location.hash) return;
      const button = document.createElement("button");
      button.type = "button";
      button.className = play.className;
      button.title = "Play in MPV";
      button.style.cssText = "appearance:none;border:0;color:inherit;font:inherit;text-align:left;";
      const icon = play.querySelector("svg")?.cloneNode(true);
      if (icon) {
        icon.setAttribute("aria-hidden", "true");
        button.append(icon);
      }
      const label = nativeLabel.cloneNode(false);
      label.textContent = "Play in MPV";
      button.append(label);
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        button.disabled = true;
        try {
          await openStremioDirectLink(url, selection.route);
        } catch (error) {
          showToast(error.message, "error");
        } finally {
          button.disabled = false;
        }
      });
      play.after(button);
    }
    document.addEventListener("pointerdown", rememberStream, true);
    document.addEventListener("contextmenu", rememberStream, true);
    new MutationObserver((mutations) => {
      for (const { addedNodes } of mutations) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(STREAM_MENU)) void addAction(node);
          for (const menu of node.querySelectorAll(STREAM_MENU)) void addAction(menu);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  // stremio-mpv-bridge/userscript/src/main.js
  async function init() {
    const version = GM_info.script.version;
    installStreamContextMenu();
    const activeProviders = settings.providers.filter((p) => p.enabled && p.url);
    let providerSummary = "None";
    if (activeProviders.length > 0) {
      const resolvedNames = await Promise.all(activeProviders.map((p) => resolveProviderName(p)));
      providerSummary = resolvedNames.join(", ");
    }
    const modeText = settings.playlistMode === "all" ? "Load All" : settings.playlistMode === "single" ? "Single" : `Batch | Extra: ${settings.extraEpisodes}`;
    notify(`v${version} initialized — ${providerSummary} — ${modeText}`);
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("Open MPV Bridge Settings", () => {
        createConfigModal();
      });
    }
    try {
      const isOnline = await checkServer();
      if (isOnline) {
        showBridgeConnectedToast();
        void syncBridgeConfig();
      }
    } catch {
    }
    createFloatingButton();
    startBridgePolling();
    window.addEventListener("keydown", (e) => {
      if (e.repeat) return;
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
      if (e.key.toLowerCase() === settings.mpvShortcut) {
        if (isDetailRoute()) {
          handleMPVClick(e);
        }
      }
    });
    let lastHash = window.location.hash;
    const hashCheckInterval = setInterval(() => {
      if (window.location.hash !== lastHash) {
        lastHash = window.location.hash;
        log("URL changed:", `${lastHash.substring(0, 60)}...`);
        updateButtonInfo();
        if (GM_getValue("iconMode", "default") === "compact") {
          schedulePositionCompactConfigButton();
          setTimeout(() => {
            schedulePositionCompactConfigButton();
          }, 300);
        }
      }
    }, 500);
    const scheduleFloatingButtonLayout = () => {
      if (GM_getValue("iconMode", "default") === "compact") {
        schedulePositionCompactConfigButton();
        return;
      }
      scheduleUpdateButtonInfo();
    };
    window.addEventListener("resize", scheduleFloatingButtonLayout);
    window.addEventListener("beforeunload", () => {
      stopBridgePolling();
      clearInterval(hashCheckInterval);
      window.removeEventListener("resize", scheduleFloatingButtonLayout);
    });
    let compactRepositionTimer = null;
    new MutationObserver(() => {
      if (!document.getElementById("stremio-mpv-floating")) createFloatingButton();
      if (GM_getValue("iconMode", "default") === "compact") {
        schedulePositionCompactConfigButton();
        if (compactRepositionTimer !== null) {
          clearTimeout(compactRepositionTimer);
        }
        compactRepositionTimer = setTimeout(() => {
          compactRepositionTimer = null;
          schedulePositionCompactConfigButton();
        }, 300);
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "complete") init();
  else window.addEventListener("load", init);
})();
