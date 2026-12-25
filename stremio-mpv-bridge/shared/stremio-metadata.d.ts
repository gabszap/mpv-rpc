export const CINEMETA_URL: string;

export type MetadataIdentity = {
    id: string;
    type: "series" | "movie";
    videoId?: string;
    allowInferredCatalog?: boolean;
    aliases?: string[];
};

export type StremioMetadata = {
    name?: unknown;
    poster?: unknown;
    posterShape?: unknown;
    behaviorHints?: { isLive?: unknown; defaultVideoId?: unknown };
    videos?: Array<{ id?: unknown; title?: unknown } | null>;
};

export type MetadataResolution =
    | { status: "verified" | "catalog"; meta: StremioMetadata }
    | { status: "mismatch" | "unavailable" };

export function stremioMetadataUrl(baseUrl: string, type: MetadataIdentity["type"], id: string): string | null;
export function readStremioMetadata(payload: unknown, identity: MetadataIdentity): MetadataResolution;
export function parseSeriesVideoPosition(
    videoId: unknown,
    seriesId?: string,
): { season: number; episode: number } | null;
export function verifyCatalogVideoIds(ids: unknown, videoId?: string): string[] | null;
export function getSeriesVideoRoot(videoId: unknown): string | null;

export function createStremioMetadataResolver(options: {
    request: (url: string, signal?: AbortSignal) => Promise<unknown>;
    ttlMs?: number;
    failureTtlMs?: number;
    maxEntries?: number;
    now?: () => number;
}): {
    clear(): void;
    read(target: MetadataIdentity & { baseUrl: string; signal?: AbortSignal }): Promise<MetadataResolution>;
};
