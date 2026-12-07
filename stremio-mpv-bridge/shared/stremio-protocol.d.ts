export const STREMIO_PLAYBACK_PROTOCOL: 1;
export function diagnosticMediaId(value: unknown): string | undefined;
export function diagnosticSessionId(value: unknown): string | undefined;
export function diagnosticVersion(value: unknown): string | undefined;

export type StremioPlaybackSettings = {
    sync?: boolean;
    resume?: "never" | "ask" | "always";
    libraryCreation?: "off" | "continue-watching" | "add-to-library";
    flushOnExit?: boolean;
};

export function sanitizeStremioSettings(value: unknown): StremioPlaybackSettings;

export function diagnosticMetadata(
    context:
        | {
              libraryItemId?: unknown;
              videoId?: unknown;
              nameSource?: unknown;
              metadataOrigin?: unknown;
          }
        | null
        | undefined,
): {
    libraryItemId?: string;
    videoId?: string;
    nameSource: "metadata-by-id" | "verified-playback" | "unknown";
    metadataOrigin?: "cinemeta" | "addon";
};
