import { deflateSync, inflateRawSync, inflateSync } from "node:zlib";

export type DecodedWatched = {
    anchorVideoId: string;
    anchorLength: number;
    watchedEpisodes: boolean[];
};

export type MarkWatchedResult = {
    watched: string;
    changed: boolean;
};

const MAX_VIDEO_COUNT = 100_000;
const MAX_BITSET_BYTES = Math.ceil(MAX_VIDEO_COUNT / 8);

/**
 * Decode a Stremio `watched` field string into structured data.
 *
 * Format: `{anchorVideoId}:{anchorLength}:{base64_zlib_bitset}`
 *
 * The bitset is a BitField8 — bit array with LSB-first bit ordering within each byte.
 * zlib compression uses flate2 (standard zlib), fallback to raw deflate.
 */
export function decodeWatched(watched: string, videoCount: number): DecodedWatched {
    const { anchorVideoId, anchorLength, bytes } = readWatched(watched);
    if (!Number.isSafeInteger(videoCount) || videoCount < 0 || videoCount > MAX_VIDEO_COUNT) {
        throw new Error("Invalid watched video count");
    }
    const watchedEpisodes = Array.from({ length: videoCount }, (_, i) => isSet(bytes, i));
    return { anchorVideoId, anchorLength, watchedEpisodes };
}

function readWatched(watched: string): { anchorVideoId: string; anchorLength: number; bytes: Buffer } {
    if (typeof watched !== "string" || watched.length === 0) {
        throw new Error("watched must be a non-empty string");
    }

    // Split into 3 parts: anchorVideoId:anchorLength:base64_zlib_bitset
    // anchorVideoId can contain colons (e.g., "tt2934286:1:24"), so we split from the right
    const lastColon = watched.lastIndexOf(":");
    if (lastColon === -1) {
        throw new Error("watched must contain at least one colon separator");
    }

    const prefix = watched.substring(0, lastColon);
    const base64Part = watched.substring(lastColon + 1);
    // Split prefix into anchorVideoId and anchorLength
    const secondLastColon = prefix.lastIndexOf(":");
    if (secondLastColon === -1) {
        throw new Error("watched must have format {anchorVideoId}:{anchorLength}:{base64}");
    }

    const anchorVideoId = prefix.substring(0, secondLastColon);
    const anchorLength = parseNonNegativeInteger(prefix.substring(secondLastColon + 1), "anchorLength");

    if (anchorVideoId.length === 0) {
        throw new Error("anchorVideoId must not be empty");
    }
    if (
        base64Part.length > (MAX_BITSET_BYTES + 100) * 2 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64Part)
    ) {
        throw new Error("Invalid watched base64");
    }

    // Decode base64 → zlib → bit array
    const compressed = Buffer.from(base64Part, "base64");
    if (compressed.length === 0) {
        throw new Error("base64 bitset part must not be empty");
    }

    const bytes = inflateBitset(compressed);

    return { anchorVideoId, anchorLength, bytes };
}

/**
 * Encode a DecodedWatched back into the Stremio `watched` field string.
 */
export function encodeWatched(decoded: DecodedWatched): string {
    const { anchorVideoId, anchorLength, watchedEpisodes } = decoded;

    // Convert boolean array to bytes (LSB-first within each byte)
    const byteCount = Math.ceil(watchedEpisodes.length / 8);
    const bytes = Buffer.alloc(byteCount, 0);
    for (let i = 0; i < watchedEpisodes.length; i++) {
        if (watchedEpisodes[i]) {
            const byteIndex = Math.floor(i / 8);
            const bitIndex = i % 8;
            bytes[byteIndex] |= 1 << bitIndex;
        }
    }

    // Compress with zlib (flate2 level 6)
    const compressed = deflateSync(bytes, { level: 6 });
    const base64 = compressed.toString("base64");

    return `${anchorVideoId}:${anchorLength}:${base64}`;
}

/**
 * Mark a specific episode as watched in the bitset.
 *
 * @param watched - The current watched field string (null if none exists)
 * @param videoCount - Total number of videos in the series
 * @param videoId - The video ID to mark as watched
 * @param videoIds - Ordered list of all video IDs (season → episode → released)
 * @returns The updated watched string and whether it changed
 */
export function markEpisodeWatched(
    watched: string | null,
    videoCount: number,
    videoId: string,
    videoIds: string[],
    previousVideoIds?: string[],
): MarkWatchedResult {
    validateVideoList(videoCount, videoIds);
    const videoIndex = videoIds.indexOf(videoId);
    if (videoIndex === -1) {
        throw new Error(`Video ID "${videoId}" not found in video list`);
    }

    const watchedEpisodes = watched
        ? alignWatched(watched, videoIds, previousVideoIds)
        : Array<boolean>(videoCount).fill(false);
    if (watched && watchedEpisodes[videoIndex]) {
        return { watched, changed: false };
    }

    watchedEpisodes[videoIndex] = true;
    const newAnchorIndex = watchedEpisodes.lastIndexOf(true);

    return {
        watched: encodeWatched({
            anchorVideoId: videoIds[newAnchorIndex],
            anchorLength: newAnchorIndex + 1,
            watchedEpisodes,
        }),
        changed: true,
    };
}

/**
 * Check if a specific episode is marked as watched.
 */
export function isEpisodeWatched(
    watched: string | null,
    videoCount: number,
    videoId: string,
    videoIds: string[],
): boolean {
    if (!watched || watched.length === 0) {
        return false;
    }

    const videoIndex = videoIds.indexOf(videoId);
    if (videoIndex === -1) {
        return false;
    }

    try {
        validateVideoList(videoCount, videoIds);
        return alignWatched(watched, videoIds)[videoIndex];
    } catch {
        return false;
    }
}

function validateVideoList(videoCount: number, videoIds: string[]): void {
    if (
        videoCount !== videoIds.length ||
        videoCount > MAX_VIDEO_COUNT ||
        videoIds.some((id) => !id) ||
        new Set(videoIds).size !== videoCount
    ) {
        throw new Error("Invalid or ambiguous watched video list");
    }
}

function isSet(bytes: Buffer, index: number): boolean {
    return index >= 0 && index < bytes.length * 8 && ((bytes[index >> 3] >> (index % 8)) & 1) === 1;
}

export function alignWatched(watched: string, videoIds: string[], previousVideoIds?: string[]): boolean[] {
    const { anchorVideoId, anchorLength, bytes } = readWatched(watched);
    const aligned = Array<boolean>(videoIds.length).fill(false);
    if (!bytes.some((byte) => byte !== 0)) return aligned;

    const anchorIndex = videoIds.indexOf(anchorVideoId);
    const oldAnchorIndex = anchorLength - 1;
    if (anchorIndex < 0 || !isSet(bytes, oldAnchorIndex)) {
        throw new Error("Cannot validate watched anchor against the video list");
    }
    const shift = anchorIndex - oldAnchorIndex;
    if (previousVideoIds && previousVideoIds[oldAnchorIndex] !== anchorVideoId) {
        throw new Error("The previous watched catalog conflicts with the anchor");
    }
    const positions = previousVideoIds ? new Map(videoIds.map((id, index) => [id, index])) : null;
    for (let index = 0; index < bytes.length * 8; index++) {
        if (!isSet(bytes, index)) continue;
        if (!positions && shift !== 0 && index !== oldAnchorIndex) {
            throw new Error("Watched anchor changed without a verified previous catalog");
        }
        const target = positions && previousVideoIds ? (positions.get(previousVideoIds[index]) ?? -1) : index + shift;
        if (target < 0 || target >= videoIds.length) throw new Error("Watched anchor would discard history");
        aligned[target] = true;
    }
    return aligned;
}

function parseNonNegativeInteger(rawValue: string, fieldName: string): number {
    const parsed = /^\d+$/.test(rawValue) ? Number(rawValue) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid Stremio watched ${fieldName}.`);
    }
    return parsed;
}

function inflateBitset(compressed: Buffer): Buffer {
    try {
        return inflateSync(compressed, { maxOutputLength: MAX_BITSET_BYTES });
    } catch {
        return inflateRawSync(compressed, { maxOutputLength: MAX_BITSET_BYTES });
    }
}
