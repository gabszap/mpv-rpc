// Playback notices and status notifications.

import { info } from "./logging.js";

export function notify(msg, type = "info") {
    info(msg);
    showToast(msg, type);
}

let toastCounter = 0;

const MAX_TOASTS = 5;

const TOAST_DURATION = 3000;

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

export function showToast(message, type = "info") {
    const container = getNotificationStack();
    const color = type === "error" ? "#ef4444" : type === "success" ? "#22c55e" : "#3b82f6";

    // Enforce max toasts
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

    // Click to dismiss
    toast.addEventListener("click", () => dismissToast(toast));

    // Inject keyframes once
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

    // Auto-dismiss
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

export function showResumeDialog() {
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

export function showNowPlayingWidget(title) {
    showStatusWidget("mpv-now-playing", "Now Playing", title, "M8 5v14l11-7z", 6000);
}

export function showBridgeConnectedToast() {
    showStatusWidget(
        "mpv-bridge-connected",
        "MPV Bridge",
        "Bridge Connected",
        "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
        4000,
    );
}
