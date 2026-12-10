import { deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { readStremioMenuStream } from "../stremio-mpv-bridge/userscript/src/stream-menu.js";

vi.mock("../stremio-mpv-bridge/userscript/src/playback.js", () => ({ openStremioDirectLink: vi.fn() }));

const origin = "https://web.stremio.com";
const episode = { seriesId: "tt0903747", videoId: "tt0903747:1:3" };
const streamUrl = "https://media.example.test/1080p.mp4?signature=sample%2Btoken";

function playerLink(stream: object, videoId = episode.videoId) {
    const encoded = deflateSync(JSON.stringify(stream)).toString("base64");
    return `${origin}/#/player/${encodeURIComponent(encoded)}/meta/stream/series/${episode.seriesId}/${encodeURIComponent(videoId)}`;
}

it("opens the exact URL from the matching Stremio stream card", async () => {
    const otherRelease = playerLink({ url: "https://media.example.test/4k.mkv" });
    await expect(readStremioMenuStream(otherRelease, origin, episode)).resolves.toBe(
        "https://media.example.test/4k.mkv",
    );
    await expect(readStremioMenuStream(playerLink({ url: streamUrl }), origin, episode)).resolves.toBe(streamUrl);
});

it.each([
    playerLink({ url: streamUrl }, "tt0903747:1:2"),
    playerLink({ url: streamUrl }).replace(origin, "https://other.example.test"),
    playerLink({ externalUrl: streamUrl }),
    playerLink({ url: "file:///C:/example.mkv" }),
    playerLink({ url: streamUrl, behaviorHints: { proxyHeaders: { request: { Referrer: "example" } } } }),
    `${origin}/#/player/not-a-stream/meta/stream/series/tt0903747/tt0903747%3A1%3A3`,
])("rejects stream links it cannot safely bind (%#)", async (href) => {
    await expect(readStremioMenuStream(href, origin, episode)).resolves.toBeNull();
});
