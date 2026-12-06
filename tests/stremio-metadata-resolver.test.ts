import { expect, it, vi } from "vitest";
import { createStremioMetadataResolver } from "../stremio-mpv-bridge/shared/stremio-metadata";

const target = { baseUrl: "https://addon.example/private-config", id: "tt123", type: "series" as const };
const exact = { meta: { id: "tt123", type: "series", name: "Example", videos: [{ id: "tt123:1:1" }] } };

it("keeps explicit item and selected video verification independent of the cached catalog", async () => {
    const request = vi.fn().mockResolvedValue(exact);
    const resolve = createStremioMetadataResolver({ request });

    await expect(resolve.read({ ...target, videoId: "tt123:1:2" })).resolves.toEqual({ status: "mismatch" });
    await expect(resolve.read({ ...target, videoId: "tt123:1:1" })).resolves.toMatchObject({
        status: "verified",
        meta: { name: "Example" },
    });
    expect(request).toHaveBeenCalledTimes(1);
});

it("uses only independently matching video IDs in an unidentified legacy catalog", async () => {
    const resolve = createStremioMetadataResolver({
        request: async () => ({ meta: { name: "Wrong title", videos: [{ id: "tt999:1:1" }, { id: "tt123:1:1" }] } }),
    });
    await expect(resolve.read(target)).resolves.toEqual({ status: "mismatch" });
    await expect(resolve.read({ ...target, allowInferredCatalog: true })).resolves.toEqual({
        status: "catalog",
        meta: { videos: [{ id: "tt123:1:1" }] },
    });
});

it("rejects an explicitly different title even when its videos use the requested namespace", async () => {
    const resolve = createStremioMetadataResolver({
        request: async () => ({ meta: { ...exact.meta, id: "tt999" } }),
    });
    await expect(resolve.read({ ...target, allowInferredCatalog: true })).resolves.toEqual({ status: "mismatch" });
});

it("accepts a mapped alias for release lookup without trusting its title as the native name", async () => {
    const resolve = createStremioMetadataResolver({ request: async () => exact });
    const alias = { ...target, id: "mal:25", allowInferredCatalog: true };
    await expect(resolve.read(alias)).resolves.toEqual({ status: "mismatch" });
    await expect(resolve.read({ ...alias, aliases: ["tt123"] })).resolves.toEqual({
        status: "catalog",
        meta: { videos: [{ id: "tt123:1:1" }] },
    });
});

it("caches failures briefly and scopes metadata to the configured provider URL", async () => {
    let now = 0;
    const request = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(exact);
    const resolve = createStremioMetadataResolver({ request, now: () => now, failureTtlMs: 10 });
    await expect(resolve.read(target)).resolves.toEqual({ status: "unavailable" });
    await expect(resolve.read(target)).resolves.toEqual({ status: "unavailable" });
    await expect(resolve.read({ ...target, baseUrl: "https://addon.example/other-config" })).resolves.toMatchObject({
        status: "verified",
    });
    now = 11;
    await expect(resolve.read(target)).resolves.toMatchObject({ status: "verified" });
    expect(request).toHaveBeenCalledTimes(3);
});

it("does not cache a result read after the opening was cancelled", async () => {
    const abort = new AbortController();
    const request = vi
        .fn()
        .mockImplementationOnce(async () => {
            abort.abort();
            return exact;
        })
        .mockResolvedValue(exact);
    const resolve = createStremioMetadataResolver({ request });
    await expect(resolve.read({ ...target, signal: abort.signal })).resolves.toEqual({ status: "unavailable" });
    await expect(resolve.read(target)).resolves.toMatchObject({ status: "verified" });
    expect(request).toHaveBeenCalledTimes(2);
});

it("refreshes a new episode sooner than a catalog that still serves known episodes", async () => {
    let now = 0;
    const request = vi
        .fn()
        .mockResolvedValueOnce(exact)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ meta: { ...exact.meta, videos: [...exact.meta.videos, { id: "tt123:1:2" }] } });
    const resolve = createStremioMetadataResolver({ request, now: () => now, failureTtlMs: 10, ttlMs: 100 });
    await resolve.read({ ...target, videoId: "tt123:1:1" });
    now = 11;
    await expect(resolve.read({ ...target, videoId: "tt123:1:2" })).resolves.toEqual({ status: "unavailable" });
    await expect(resolve.read({ ...target, videoId: "tt123:1:1" })).resolves.toMatchObject({ status: "verified" });
    now = 22;
    await expect(resolve.read({ ...target, videoId: "tt123:1:2" })).resolves.toMatchObject({ status: "verified" });
    expect(request).toHaveBeenCalledTimes(3);
});
