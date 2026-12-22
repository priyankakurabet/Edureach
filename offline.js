/* =========================================
   EDUREACH
   Offline bootstrap: service worker, install prompt and
   the connection / synchronisation status indicator.
   Works under GitHub Pages project paths (relative URLs).
========================================= */
(function () {
    "use strict";

    /* ---------- service worker ---------- */

    var canUseServiceWorker = "serviceWorker" in navigator &&
        (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1");

    if (canUseServiceWorker) {
        window.addEventListener("load", function () {
            navigator.serviceWorker.register("./service-worker.js", { scope: "./" })
                .then(function (registration) {
                    console.info("EduReach offline support registered:", registration.scope);
                })
                .catch(function (error) {
                    console.warn("EduReach offline support could not be registered:", error);
                });
        });
    }

    /* ---------- install prompt ---------- */

    var installEvent = null;
    var lastStatus = { online: navigator.onLine, pending: 0, failed: 0, syncing: false, lastSyncAt: 0, lastError: "" };

    window.addEventListener("beforeinstallprompt", function (event) {
        event.preventDefault();
        installEvent = event;
        render(lastStatus);
    });

    window.addEventListener("appinstalled", function () {
        installEvent = null;
        render(lastStatus);
    });

    /* ---------- status indicator ---------- */

    var chip = null;
    var panel = null;
    var toast = null;
    var panelOpen = false;
    var toastTimer = null;

    function el(tag, css, text) {
        var node = document.createElement(tag);
        if (css) node.style.cssText = css;
        if (text) node.textContent = text;
        return node;
    }

    function build() {
        if (chip || !document.body) return;

        var root = el("div", "position:fixed;left:12px;bottom:12px;z-index:99998;font:13px/1.4 Arial,sans-serif;max-width:calc(100vw - 24px)");
        root.id = "edureach-status-root";

        panel = el("div", "display:none;margin-bottom:8px;width:280px;max-width:100%;background:#fff;color:#172033;border:1px solid #e2e8f0;border-radius:12px;padding:14px;box-shadow:0 8px 28px #0002");
        panel.id = "edureach-status-panel";

        chip = el("button", "display:inline-flex;align-items:center;gap:8px;border:0;border-radius:999px;padding:8px 14px;font:700 13px Arial,sans-serif;cursor:pointer;box-shadow:0 2px 12px #0003");
        chip.id = "edureach-status-chip";
        chip.type = "button";
        chip.setAttribute("aria-expanded", "false");
        chip.setAttribute("aria-controls", "edureach-status-panel");
        chip.addEventListener("click", function () {
            panelOpen = !panelOpen;
            render(lastStatus);
        });

        toast = el("div", "position:fixed;left:12px;right:12px;bottom:64px;z-index:99999;display:none;padding:10px 14px;border-radius:10px;text-align:center;box-shadow:0 2px 12px #0002;font:14px/1.4 Arial,sans-serif");
        toast.id = "edureach-network-status";
        toast.setAttribute("role", "status");
        toast.setAttribute("aria-live", "polite");

        root.appendChild(panel);
        root.appendChild(chip);
        document.body.appendChild(root);
        document.body.appendChild(toast);

        render(lastStatus);
    }

    function agoText(ms) {
        if (!ms) return "never";
        var seconds = Math.round((Date.now() - ms) / 1000);
        if (seconds < 60) return "just now";
        if (seconds < 3600) return Math.round(seconds / 60) + " min ago";
        if (seconds < 86400) return Math.round(seconds / 3600) + " h ago";
        return new Date(ms).toLocaleDateString();
    }

    function render(status) {
        if (!chip) return;
        lastStatus = status;

        var online = navigator.onLine;
        var pending = status.pending || 0;
        var failed = status.failed || 0;

        var label;
        var bg;
        var color;

        if (!online) {
            label = "Offline" + (pending ? " · " + pending + " waiting to sync" : "");
            bg = "#fff3cd"; color = "#664d03";
        } else if (failed) {
            label = "Online · " + failed + " could not sync";
            bg = "#fee2e2"; color = "#991b1b";
        } else if (status.syncing) {
            label = "Syncing…";
            bg = "#dbeafe"; color = "#1e40af";
        } else if (pending) {
            label = "Online · " + pending + " waiting to sync";
            bg = "#dbeafe"; color = "#1e40af";
        } else {
            label = "Online · all saved";
            bg = "#d1e7dd"; color = "#0f5132";
        }

        chip.textContent = "";
        var dot = el("span", "width:9px;height:9px;border-radius:50%;background:" + (online ? "#16a34a" : "#d97706"));
        dot.setAttribute("aria-hidden", "true");
        chip.appendChild(dot);
        chip.appendChild(document.createTextNode(label));
        chip.style.background = bg;
        chip.style.color = color;
        chip.setAttribute("aria-expanded", panelOpen ? "true" : "false");

        panel.style.display = panelOpen ? "block" : "none";
        if (!panelOpen) return;

        panel.textContent = "";

        panel.appendChild(el("strong", "display:block;margin-bottom:6px", online ? "You are online" : "You are offline"));

        var lines = [];
        if (!online) {
            lines.push("Downloaded lessons and quizzes still work. Anything you do is saved on this device and sent when you reconnect.");
        } else if (pending) {
            lines.push(pending + " item" + (pending === 1 ? " is" : "s are") + " saved on this device and waiting to sync.");
        } else {
            lines.push("Everything you did has been saved to your account.");
        }
        if (failed) {
            lines.push(failed + " item" + (failed === 1 ? "" : "s") + " could not be saved by the server (" + (status.lastError || "rejected") + "). Press Retry.");
        }
        lines.push("Last sync: " + agoText(status.lastSyncAt));

        lines.forEach(function (line) {
            panel.appendChild(el("p", "margin:4px 0;color:#475569", line));
        });

        var actions = el("div", "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px");
        var buttonCss = "border:0;border-radius:8px;padding:8px 12px;font:700 13px Arial,sans-serif;cursor:pointer;background:#6D5DFC;color:#fff";

        if (window.EduStore && (pending || failed)) {
            var syncButton = el("button", buttonCss, failed ? "Retry sync" : "Sync now");
            syncButton.type = "button";
            syncButton.id = "edureach-sync-button";
            syncButton.disabled = !online || !!status.syncing;
            if (syncButton.disabled) syncButton.style.opacity = "0.5";
            syncButton.addEventListener("click", function () {
                syncButton.disabled = true;
                if (failed) window.EduStore.retryFailed();
                else window.EduStore.sync();
            });
            actions.appendChild(syncButton);
        }

        if (installEvent) {
            var installButton = el("button", buttonCss + ";background:#0f766e", "Install app");
            installButton.type = "button";
            installButton.addEventListener("click", function () {
                installEvent.prompt();
                installEvent.userChoice.then(function () { installEvent = null; render(lastStatus); });
            });
            actions.appendChild(installButton);
        }

        if (actions.childNodes.length) panel.appendChild(actions);
    }

    function showToast(text, background, color, hideAfter) {
        if (!toast) return;
        toast.textContent = text;
        toast.style.background = background;
        toast.style.color = color;
        toast.style.display = "block";
        clearTimeout(toastTimer);
        if (hideAfter) {
            toastTimer = setTimeout(function () { toast.style.display = "none"; }, hideAfter);
        }
    }

    function refresh() {
        if (window.EduStore && typeof window.EduStore.getStatus === "function") {
            window.EduStore.getStatus().then(render).catch(function () { render(lastStatus); });
        } else {
            render({ online: navigator.onLine, pending: 0, failed: 0 });
        }
    }

    var OFFLINE_TEXT = "You're offline. Downloaded lessons and quizzes still work, and your progress is saved on this device.";

    window.addEventListener("offline", function () {
        showToast(OFFLINE_TEXT, "#fff3cd", "#664d03", 7000);
        refresh();
    });

    window.addEventListener("online", function () {
        showToast("Back online. Saving anything that was waiting…", "#d1e7dd", "#0f5132", 4500);
        refresh();
    });

    window.addEventListener("edureach:syncstatus", function (event) { render(event.detail); });

    function start() {
        build();
        refresh();
        if (!navigator.onLine) showToast(OFFLINE_TEXT, "#fff3cd", "#664d03", 7000);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }
})();
