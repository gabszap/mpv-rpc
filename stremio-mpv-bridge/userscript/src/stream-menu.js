import { openStremioDirectLink } from "./playback.js";
import { showToast } from "./toasts.js";
import { parseCurrentURL } from "./url-parser.js";

const STREAM_LINK = 'a[href*="#/player/"]';
const STREAM_MENU = '[class*="portal-menu-"] > [class*="menu-"], [class*="context-menu-content"]';
const MENU_OPTION = ':scope > [class*="menu-option-"], :scope > [class*="context-menu-option-container"]';
const MAX_STREAM_BYTES = 256 * 1024;

// Stremio's player deep link carries a percent-encoded, base64/zlib stream.
export async function readStremioMenuStream(href, origin, episode) {
    try {
        const link = new URL(href, origin);
        if (link.origin !== origin) return null;
        const match = /^#\/player\/([^/]+)\/[^/]*\/[^/]*\/series\/([^/]+)\/([^/]+)\/?$/.exec(link.hash);
        if (
            !match ||
            decodeURIComponent(match[2]) !== episode?.seriesId ||
            decodeURIComponent(match[3]) !== episode.videoId
        )
            return null;
        const encoded = decodeURIComponent(match[1]);
        if (encoded.length > MAX_STREAM_BYTES) return null;

        let length = 0;
        const limit = new TransformStream({
            transform(chunk, controller) {
                length += chunk.byteLength;
                if (length > MAX_STREAM_BYTES) controller.error(new Error("Invalid Stremio stream length"));
                else controller.enqueue(chunk);
            },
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

export function installStreamContextMenu() {
    let selected = null;
    const handled = new WeakSet();

    const rememberStream = ({ target, type }) => {
        if (!(target instanceof Element) || target.closest(STREAM_MENU)) return;
        const anchor = target.closest(STREAM_LINK);
        // Stremio mounts a portal on right mouseup. The following contextmenu
        // can target its backdrop instead of the original stream link.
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
