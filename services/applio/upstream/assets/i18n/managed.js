async () => {
    if (window.__openServiceLocaleBridge) return;
    const module = await import(new URL("./assets/__CANONICAL_I18N_ASSET__", document.baseURI).href);
    const valid = value => value === "en" || value === "zh-CN";
    const cookie = () => document.cookie.split(";").map(value => value.trim()).find(value => value.startsWith("os_locale="))?.slice(10);
    const browserLocale = () => {
        for (const language of navigator.languages?.length ? navigator.languages : [navigator.language]) {
            if (/^en(?:-|$)/i.test(language || "")) return "en";
            if (/^zh(?:-|$)/i.test(language || "")) return "zh-CN";
        }
        return "zh-CN";
    };
    const stored = () => { try { return localStorage.getItem("open-service:locale"); } catch { return null; } };
    let locale = [stored(), cookie()].find(valid) || browserLocale();
    let applying = true;
    let pending = false;
    let revision = 0;
    const requestLabels = () => {
        if (pending) return;
        const input = document.querySelector("#open-service-locale-input textarea, #open-service-locale-input input");
        const button = document.querySelector("button#open-service-locale-refresh, #open-service-locale-refresh button");
        if (!input || !button) { setTimeout(requestLabels, 50); return; }
        pending = true;
        requestAnimationFrame(() => {
            pending = false;
            const selected = locale;
            const currentRevision = revision;
            const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;
            setter.call(input, JSON.stringify({ locale: selected, revision: currentRevision }));
            input.dispatchEvent(new Event("input", { bubbles: true }));
            requestAnimationFrame(() => {
                if (selected !== locale || currentRevision !== revision) { requestLabels(); return; }
                button.click();
            });
        });
    };
    const apply = (selected, persist = false) => {
        if (!valid(selected)) return;
        locale = selected;
        revision += 1;
        document.documentElement.lang = locale;
        document.cookie = `os_locale=${locale}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
        if (persist) {
            try { localStorage.setItem("open-service:locale", locale); } catch { /* Browser storage may be unavailable. */ }
        }
        applying = true;
        module.Q(locale);
        applying = false;
        requestAnimationFrame(() => document.querySelectorAll("[data-open-service-language]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.openServiceLanguage === locale))));
        requestLabels();
    };
    module.O.subscribe(selected => {
        if (!applying && valid(selected) && selected !== locale) {
            apply(selected, true);
            window.dispatchEvent(new CustomEvent("open-service:locale", { detail: { locale: selected } }));
        }
    });
    window.addEventListener("open-service:locale", event => apply(event.detail?.locale));
    window.addEventListener("storage", event => { if (event.key === "open-service:locale") apply(event.newValue); });
    document.addEventListener("click", event => {
        const target = event.target.closest?.("[data-open-service-language]");
        if (target && valid(target.dataset.openServiceLanguage)) {
            apply(target.dataset.openServiceLanguage, true);
            window.dispatchEvent(new CustomEvent("open-service:locale", { detail: { locale } }));
        }
    });
    window.__openServiceLocaleBridge = { get locale() { return locale; } };
    let handoff = null;
    let lastHandoff = null;
    window.__openServiceUVRBridge = {
        complete(result) {
            if (!handoff || result?.requestId !== handoff.requestId) return;
            lastHandoff = result;
            handoff = null;
            window.parent.postMessage({ type: "open-service:uvr-selected", ...result }, location.origin);
        },
    };
    window.addEventListener("message", event => {
        if (event.source !== window.parent || event.origin !== location.origin || window.parent === window) return;
        const data = event.data;
        if (data?.type !== "open-service:uvr-select" || !/^[A-Za-z0-9-]{1,80}$/.test(data.requestId || "") || typeof data.path !== "string") return;
        if (lastHandoff?.requestId === data.requestId) {
            window.parent.postMessage({ type: "open-service:uvr-selected", ...lastHandoff }, location.origin);
            return;
        }
        if (handoff) return;
        document.querySelector(".applio-nav-plugins")?.click();
        const input = document.querySelector("#uvr-portal-input textarea, #uvr-portal-input input");
        const button = document.querySelector("button#uvr-portal-select, #uvr-portal-select button");
        if (!input || !button) return;
        handoff = data;
        const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;
        setter.call(input, JSON.stringify({ requestId: data.requestId, path: data.path }));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        requestAnimationFrame(() => button.click());
    });
    const fileTargets = new Set(["voice-model", "index", "inference-audio", "blend-a", "blend-b", "batch-input", "dataset"]);
    let fileRequest = null;
    let lastFileResult = null;
    window.__openServiceFilePicker = {
        request(target, source = "drive") {
            if (!fileTargets.has(target) || !["drive", "upload"].includes(source)) return;
            if (fileRequest) return;
            if (window.parent === window) {
                window.open("/applio", "_blank", "noopener");
                return;
            }
            const requestId = typeof crypto.randomUUID === "function" ? crypto.randomUUID() :
                `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
            fileRequest = { target, requestId, source };
            window.parent.postMessage({ type: "open-service:pick-file", ...fileRequest }, location.origin);
        },
        complete(result) {
            if (!fileRequest || result?.requestId !== fileRequest.requestId || result?.target !== fileRequest.target || typeof result.ok !== "boolean") return;
            if (result.ok || result.cancelled === true) {
                lastFileResult = result;
                fileRequest = null;
            }
            window.parent.postMessage({ type: "open-service:file-selected", ...result }, location.origin);
        },
    };
    window.addEventListener("message", event => {
        if (event.source !== window.parent || event.origin !== location.origin || window.parent === window) return;
        const data = event.data;
        if (data?.type !== "open-service:file-picked" || !fileTargets.has(data.target)) return;
        if (lastFileResult?.requestId === data.requestId && lastFileResult.target === data.target) {
            window.parent.postMessage({ type: "open-service:file-selected", ...lastFileResult }, location.origin);
            return;
        }
        if (!fileRequest || data.requestId !== fileRequest.requestId || data.target !== fileRequest.target) return;
        if (data.cancelled === true) {
            window.__openServiceFilePicker.complete({ requestId: data.requestId, target: data.target, ok: false, cancelled: true });
            return;
        }
        if (typeof data.path !== "string" || data.path.length > 4096) return;
        const input = document.querySelector("#open-service-picker-input textarea, #open-service-picker-input input");
        const button = document.querySelector("button#open-service-picker-select, #open-service-picker-select button");
        if (!input || !button) return;
        const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;
        setter.call(input, JSON.stringify({ requestId: data.requestId, target: data.target, path: data.path }));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        requestAnimationFrame(() => {
            if (fileRequest?.requestId === data.requestId && fileRequest.target === data.target) button.click();
        });
    });
    apply(locale);
}
