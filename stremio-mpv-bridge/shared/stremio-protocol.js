const STREMIO_PLAYBACK_PROTOCOL = 1;

function sanitizeStremioSettings(value) {
    const { sync, resume, libraryCreation, flushOnExit } = value ?? {};
    return {
        ...(typeof sync === "boolean" ? { sync } : {}),
        ...(resume === "never" || resume === "ask" || resume === "always" ? { resume } : {}),
        ...(libraryCreation === "off" || libraryCreation === "continue-watching" || libraryCreation === "add-to-library"
            ? { libraryCreation }
            : {}),
        ...(typeof flushOnExit === "boolean" ? { flushOnExit } : {}),
    };
}

function diagnosticVersion(value) {
    return typeof value === "string" && value.length <= 40 && /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(value)
        ? value
        : undefined;
}

function diagnosticMediaId(value) {
    return typeof value === "string" &&
        /^(?:tt\d+|(?:mal|kitsu|anilist|tvdb|tmdb):\d+)(?::\d+(?::\d+)?)?$/i.test(value) &&
        value.length <= 128
        ? value
        : undefined;
}

function diagnosticSessionId(value) {
    return typeof value === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value) ? value : undefined;
}

function diagnosticMetadata(context) {
    const nameSource = context?.nameSource;
    const metadataOrigin = context?.metadataOrigin;
    return {
        libraryItemId: diagnosticMediaId(context?.libraryItemId),
        videoId: diagnosticMediaId(context?.videoId),
        nameSource: nameSource === "metadata-by-id" || nameSource === "verified-playback" ? nameSource : "unknown",
        metadataOrigin:
            nameSource === "metadata-by-id" && (metadataOrigin === "cinemeta" || metadataOrigin === "addon")
                ? metadataOrigin
                : undefined,
    };
}

module.exports = {
    STREMIO_PLAYBACK_PROTOCOL,
    diagnosticMediaId,
    diagnosticMetadata,
    diagnosticSessionId,
    diagnosticVersion,
    sanitizeStremioSettings,
};
