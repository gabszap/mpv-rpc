export type DecodedWatched = {
    anchorVideoId: string;
    anchorLength: number;
    watchedEpisodes: boolean[];
};

export type MarkWatchedResult = { watched: string; changed: boolean };

export function decodeWatched(watched: string, videoCount: number): DecodedWatched;
export function encodeWatched(decoded: DecodedWatched): string;
export function markEpisodeWatched(
    watched: string | null,
    videoCount: number,
    videoId: string,
    videoIds: string[],
    previousVideoIds?: string[],
): MarkWatchedResult;
export function isEpisodeWatched(
    watched: string | null,
    videoCount: number,
    videoId: string,
    videoIds: string[],
): boolean;
export function alignWatched(watched: string, videoIds: string[], previousVideoIds?: string[]): boolean[];
