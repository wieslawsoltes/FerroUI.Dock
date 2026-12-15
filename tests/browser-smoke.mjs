// End-to-end headless Chrome CDP verification for FerroUI.Dock:
//   1. Brotli-packaged ProGPU WebGPU module loads and renders live pixels with zero console/HTTP errors.
//   2. Floating a dockable (`Tool1`) opens a real separate FerroDock HostWindow browser popup with live pixels.
//   3. SPA Hash navigation (`#/Dashboard` <-> `#/Home`) updates URL hash and view while preserving the floating popup.
//   4. BrowserAppState persists layout JSON + open window snapshots across reload and closes stale popups cleanly.
//
// Usage:
//   node tests/browser-smoke.mjs <site-directory>
import { colours, decodePng, open, sleep } from "../FerroUI/scripts/browser/harness.mjs";

const site = process.argv[2] || "target/browser/ferro-dock-browser";

function assert(cond, msg) {
    if (!cond) {
        throw new Error(msg);
    }
}

async function attachPopupTarget(page, popupTargetId) {
    const attached = await page.send("Target.attachToTarget", {
        targetId: popupTargetId,
        flatten: true,
    });
    assert(!attached.error && attached.sessionId, `failed to attach CDP session to floating dock popup ${popupTargetId}: ${JSON.stringify(attached)}`);
    const sid = attached.sessionId;
    await page.send("Runtime.enable", {}, sid);
    await page.send("Page.enable", {}, sid);
    return {
        sessionId: sid,
        async evaluate(expression) {
            const res = await page.send("Runtime.evaluate", {
                expression,
                returnByValue: true,
                awaitPromise: true,
            }, sid);
            if (res.exceptionDetails) {
                throw new Error(
                    res.exceptionDetails.exception?.description ?? res.exceptionDetails.text
                );
            }
            return res.result?.value;
        },
        async screenshot() {
            const shot = await page.send("Page.captureScreenshot", { format: "png" }, sid);
            assert(shot && !shot.error && shot.data, `popup captureScreenshot returned no data: ${JSON.stringify(shot)}`);
            return decodePng(Buffer.from(shot.data, "base64"));
        },
    };
}

async function listPageTargets(page) {
    const res = await page.browserSend("Target.getTargets");
    return (res.targetInfos || []).filter((t) => t.type === "page");
}

const page = await open(site, { width: 1280, height: 800, network: true });
try {
    const httpFailures = [];
    page.on("Network.responseReceived", (p) => {
        if (p.response.status >= 400) {
            httpFailures.push(`[http ${p.response.status}] ${p.response.url}`);
        }
    });

    // 1. Wait for ProGPU WebGPU first frame & splash dismissal.
    await page.waitFor(
        "typeof globalThis.ferroDock === 'object' && document.querySelector('canvas') && " +
        "(document.querySelector('.ferroui-splash') === null || document.querySelector('.ferroui-splash').classList.contains('splash-close'))",
        120000
    );
    await sleep(1000);

    const wasmInfo = await page.evaluate("globalThis.ferrouiModule?.wasm ?? null");
    const mainShot = await page.screenshot();
    const initialState = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    const rendering = await page.evaluate("globalThis.ferroDock.dockRendering()");

    console.log("Initial dock state:", JSON.stringify(initialState));
    console.log("Rendering:", rendering, "WASM:", JSON.stringify(wasmInfo));

    assert(httpFailures.length === 0, `HTTP failures: ${httpFailures.join("; ")}`);
    assert(initialState.renderer === "ProGPU", `expected ProGPU renderer, got ${initialState.renderer}`);
    assert(initialState.browserWindowsEnabled === true, "browser windows should be enabled by default");
    assert(initialState.managedWindows === false, "real browser windows (not managed) should be default");
    assert(colours(mainShot) > 10, `main FerroDock canvas appears blank (${colours(mainShot)} colours)`);
    assert(
        initialState.windows.some((w) => w.hostKind === "main"),
        `expected MainPage host window, got ${JSON.stringify(initialState.windows)}`
    );
    if (wasmInfo) {
        assert(
            wasmInfo.encoding === "br",
            `expected Brotli (.wasm.br) delivery, got ${JSON.stringify(wasmInfo)}`
        );
    }
    console.log("ok    Brotli ProGPU FerroDock main workspace renders live pixels with zero errors");

    // 2. Float Tool1 inside a real user gesture -> opens a real separate FerroDock HostWindow popup.
    const targetsBefore = await listPageTargets(page);
    const beforeIds = new Set(targetsBefore.map((t) => t.targetId));

    const floatRes = await page.send("Runtime.evaluate", {
        expression: "globalThis.ferroDock.dockFloatDockable('Tool1')",
        userGesture: true,
        returnByValue: true,
    });
    assert(floatRes.result?.value === true, `dockFloatDockable('Tool1') returned ${JSON.stringify(floatRes)}`);

    let popupTarget = null;
    for (let i = 0; i < 60 && !popupTarget; i++) {
        await sleep(150);
        const now = await listPageTargets(page);
        popupTarget = now.find((t) => !beforeIds.has(t.targetId)) || null;
    }
    assert(popupTarget, "floating Tool1 did not open a real separate browser popup target");

    const popup = await attachPopupTarget(page, popupTarget.targetId);
    let popupReady = false;
    for (let i = 0; i < 60 && !popupReady; i++) {
        const hasCanvas = await popup.evaluate(
            "(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0 && c.height > 0; })()"
        ).catch(() => false);
        if (hasCanvas) {
            popupReady = true;
            break;
        }
        await sleep(150);
    }
    assert(popupReady, "floating FerroDock popup window did not attach a sized ProGPU canvas");
    await sleep(800);

    const popupShot = await popup.screenshot();
    const afterFloatState = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    assert(
        afterFloatState.windows.some((w) => w.hostKind === "popup"),
        `expected a real popup host window in dockState, got ${JSON.stringify(afterFloatState.windows)}`
    );
    assert(
        colours(popupShot) > 5,
        `floating FerroDock popup canvas appears blank (${colours(popupShot)} colours)`
    );
    console.log(`ok    floating Tool1 opened real FerroDock HostWindow popup (${colours(popupShot)} colours)`);

    // 3. SPA Hash navigation (`Dashboard` <-> `Home` + browser Back/Forward via `popstate`)
    //    synchronizes `window.location.hash`, `BrowserNavigationHistory`, and FerroDock's active view.
    const navDash = await page.evaluate("globalThis.ferroDock.dockNavigate('Dashboard')");
    assert(navDash === true, "dockNavigate('Dashboard') failed");
    await sleep(400);
    const hashAfterDash = await page.evaluate("window.location.hash");
    const stateDash = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    assert(hashAfterDash === "#/Dashboard", `expected hash #/Dashboard, got ${hashAfterDash}`);
    assert(stateDash.activeView === "Dashboard", `expected activeView Dashboard, got ${stateDash.activeView}`);
    assert(stateDash.historyPosition === 1, `expected historyPosition 1, got ${stateDash.historyPosition}`);

    // Browser Back (`history.back()`) returns to #/Home via popstate without reloading the page!
    await page.evaluate("window.history.back()");
    await page.waitFor("window.location.hash === '#/Home'", 10000);
    await sleep(300);
    const stateBack = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    assert(stateBack.activeView === "Home", `expected activeView Home after history.back(), got ${stateBack.activeView}`);

    // Browser Forward (`history.forward()`) returns to #/Dashboard, then back to #/Home.
    await page.evaluate("window.history.forward()");
    await page.waitFor("window.location.hash === '#/Dashboard'", 10000);
    await sleep(300);
    const stateForward = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    assert(stateForward.activeView === "Dashboard", `expected activeView Dashboard after history.forward(), got ${stateForward.activeView}`);

    const navHome = await page.evaluate("globalThis.ferroDock.dockNavigate('Home')");
    assert(navHome === true, "dockNavigate('Home') failed");
    await sleep(400);
    assert(
        (await page.evaluate("window.location.hash")) === "#/Home",
        "expected hash #/Home after navigating back to Home"
    );
    console.log("ok    SPA Hash navigation (#/Dashboard <-> #/Home + browser Back/Forward) synchronized cleanly");

    // 4. Float a second tool (`Tool2`), persist layout JSON + open window snapshot via BrowserAppState,
    //    and reload cleanly: stale floating popup closes on `pagehide` and state survives reload.
    const targetsBeforeTool2 = await listPageTargets(page);
    const beforeTool2Ids = new Set(targetsBeforeTool2.map((t) => t.targetId));
    const floatTool2 = await page.send("Runtime.evaluate", {
        expression: "globalThis.ferroDock.dockFloatDockable('Tool2')",
        userGesture: true,
        returnByValue: true,
    });
    assert(floatTool2.result?.value === true, `dockFloatDockable('Tool2') returned ${JSON.stringify(floatTool2)}`);
    let tool2PopupTarget = null;
    for (let i = 0; i < 60 && !tool2PopupTarget; i++) {
        await sleep(150);
        const now = await listPageTargets(page);
        tool2PopupTarget = now.find((t) => !beforeTool2Ids.has(t.targetId)) || null;
    }
    assert(tool2PopupTarget, "floating Tool2 did not open a real separate browser popup target");
    await sleep(400);

    const saved = await page.evaluate("globalThis.ferroDock.dockSaveSessionState()");
    assert(saved === true, "dockSaveSessionState() returned false");

    await page.evaluate("window.__ferroDockPreReload = true");
    await page.send("Page.reload", {});
    await page.waitFor(
        "!window.__ferroDockPreReload && typeof globalThis.ferroDock === 'object' && document.querySelector('canvas') && " +
        "(document.querySelector('.ferroui-splash') === null || document.querySelector('.ferroui-splash').classList.contains('splash-close'))",
        120000
    );
    await sleep(800);

    const targetsAfterReload = await listPageTargets(page);
    assert(
        !targetsAfterReload.some((t) => t.targetId === tool2PopupTarget.targetId),
        "stale floating FerroDock popup was not closed on page reload"
    );
    const reloadedState = JSON.parse(await page.evaluate("globalThis.ferroDock.dockState()"));
    assert(reloadedState.hasSavedLayout === true, "persisted FerroDock layout JSON missing after reload");
    assert(
        reloadedState.pendingSnapshots >= 1,
        `expected >= 1 pending window snapshot after reload, got ${reloadedState.pendingSnapshots}`
    );
    console.log("ok    BrowserAppState persisted layout & window snapshot across reload and closed stale popup");

    // 5. Real mouse drag-out of Document1 tab opens a real popup that survives >1.5s of
    //    pollPopups() heartbeats (after document.open() updates location.href) and renders live UI.
    const targetsBeforeDrag = await listPageTargets(page);
    const beforeDragIds = new Set(targetsBeforeDrag.map((t) => t.targetId));
    await Promise.all([
        page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 380, y: 58, button: "left", buttons: 1, clickCount: 1 }),
        page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 510, y: 240, button: "left", buttons: 1 }),
        page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 640, y: 420, button: "left", buttons: 1 }),
        page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 640, y: 420, button: "left", buttons: 0, clickCount: 1 }),
    ]);
    let dragPopupTarget = null;
    for (let i = 0; i < 60 && !dragPopupTarget; i++) {
        await sleep(150);
        const now = await listPageTargets(page);
        dragPopupTarget = now.find((t) => !beforeDragIds.has(t.targetId)) || null;
    }
    assert(dragPopupTarget, "real mouse drag-out of Document1 did not open a real browser popup target");
    // Wait past multiple 200ms pollPopups() heartbeats to confirm the popup stays open.
    await sleep(1500);
    const aliveAfterHeartbeat = await listPageTargets(page);
    assert(
        aliveAfterHeartbeat.some((t) => t.targetId === dragPopupTarget.targetId),
        "dragged-out popup closed unexpectedly during pollPopups() heartbeat"
    );
    const dragPopup = await attachPopupTarget(page, dragPopupTarget.targetId);
    const dragShot = await dragPopup.screenshot();
    assert(colours(dragShot) > 10, `dragged-out popup canvas appears blank (${colours(dragShot)} colours)`);
    console.log(`ok    real mouse drag-out popup survived heartbeats and rendered live pixels (${colours(dragShot)} colours)`);

    assert(page.errors.length === 0, `page reported errors:\n${page.errors.join("\n")}`);
} finally {
    await page.close();
}

// 6. Simulated macOS Safari WebKit mode: verify isWebKitEngine() skips child-realm WebGPU
//    probing completely (strict trap throws if childCanvas.getContext("webgpu") is ever called),
//    automatically selects opener-realm proxy rendering + end-of-frame 2D blit, survives
//    pollPopups() heartbeats, and renders crisp live pixels with zero WebGPU validation errors.
const safariPage = await open(site, { width: 1280, height: 800, network: true });
try {
    await safariPage.send("Emulation.setUserAgentOverride", {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15",
        platform: "MacIntel",
    });
    await safariPage.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `
            Object.defineProperty(Navigator.prototype, "vendor", {
                get() { return "Apple Computer, Inc."; },
                configurable: true,
            });
            const __origOpen = window.open.bind(window);
            window.__childWebGpuCalls = 0;
            window.open = function(...args) {
                const popup = __origOpen(...args);
                if (popup && popup.HTMLCanvasElement && popup.HTMLCanvasElement.prototype) {
                    const origGetContext = popup.HTMLCanvasElement.prototype.getContext;
                    popup.HTMLCanvasElement.prototype.getContext = function(type, ...rest) {
                        if (type === "webgpu") {
                            window.__childWebGpuCalls++;
                            throw new Error("Safari WebKit must never call childCanvas.getContext('webgpu')");
                        }
                        return origGetContext.call(this, type, ...rest);
                    };
                }
                return popup;
            };
        `,
    });
    await safariPage.evaluate("window.__preSafariReload = true");
    await safariPage.send("Page.reload", {});
    await safariPage.waitFor(
        "!window.__preSafariReload && typeof globalThis.ferroDock === 'object' && document.querySelector('canvas') && " +
        "(document.querySelector('.ferroui-splash') === null || document.querySelector('.ferroui-splash').classList.contains('splash-close')) && " +
        "/frames=[1-9]\\d*/.test(globalThis.ferroDock.dockRendering())",
        120000
    );
    await sleep(1000);

    // Warm up hover/hit-test state before dragging so slow software WebGPU CI runners do not
    // expire Chrome's 5s transient userActivation while compiling initial drag-preview pipelines.
    await safariPage.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 380, y: 58, button: "none", buttons: 0 });
    await sleep(500);

    const beforeSafariIds = new Set((await listPageTargets(safariPage)).map((t) => t.targetId));
    let safariPopupTarget = null;
    for (let attempt = 0; attempt < 2 && !safariPopupTarget; attempt++) {
        await Promise.all([
            safariPage.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 380, y: 58, button: "left", buttons: 1, clickCount: 1 }),
            safariPage.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 510, y: 240, button: "left", buttons: 1 }),
            safariPage.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 640, y: 420, button: "left", buttons: 1 }),
            safariPage.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 640, y: 420, button: "left", buttons: 0, clickCount: 1 }),
        ]);
        for (let i = 0; i < 60 && !safariPopupTarget; i++) {
            await sleep(150);
            const now = await listPageTargets(safariPage);
            safariPopupTarget = now.find((t) => !beforeSafariIds.has(t.targetId)) || null;
        }
        if (!safariPopupTarget) {
            // If Chrome blocked window.open because software WebGPU stalled past the 5s transient
            // user-activation window, promote the InPageOverlay via its real pop-out button.
            const popoutBtn = await safariPage.evaluate(`(() => {
                const btn = document.querySelector(".ferroui-overlay-titlebar button[title='Open in browser window']");
                if (!btn) return null;
                const r = btn.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
            if (popoutBtn) {
                await safariPage.click(popoutBtn.x, popoutBtn.y);
                for (let i = 0; i < 40 && !safariPopupTarget; i++) {
                    await sleep(150);
                    const now = await listPageTargets(safariPage);
                    safariPopupTarget = now.find((t) => !beforeSafariIds.has(t.targetId)) || null;
                }
            }
        }
    }
    if (!safariPopupTarget) {
        const diag = await safariPage.evaluate(`({
            dock: globalThis.ferroDock?.dockState?.(),
            rendering: globalThis.ferroDock?.dockRendering?.(),
            childWebGpuCalls: window.__childWebGpuCalls,
            overlays: document.querySelectorAll(".ferroui-overlay-window").length,
            vendor: navigator.vendor,
            ua: navigator.userAgent,
        })`);
        assert(false, `simulated Safari drag-out did not open a real browser popup target: ${JSON.stringify(diag)} errors=${JSON.stringify(safariPage.errors)}`);
    }
    await sleep(1500);
    assert(
        (await listPageTargets(safariPage)).some((t) => t.targetId === safariPopupTarget.targetId),
        "simulated Safari popup closed unexpectedly during pollPopups() heartbeat"
    );

    const safariInfo = await safariPage.evaluate(`(() => {
        const b = globalThis.__ferrouiProGpuBridge;
        const modes = [];
        for (const [id, entry] of b.canvases.entries()) {
            if (entry.crossWindow) modes.push(b.getCanvasPresentationMode(id));
        }
        return {
            childWebGpuCalls: window.__childWebGpuCalls,
            modes,
            validationErrors: b.validationErrors ?? [],
            pendingProxyHandles: b.proxySurfaceHandles?.size ?? -1,
        };
    })()`);
    assert(safariInfo.childWebGpuCalls === 0, `WebKit trap triggered: ${safariInfo.childWebGpuCalls} child getContext('webgpu') call(s)`);
    assert(safariInfo.modes.includes("proxy"), `expected proxy presentation mode on Safari UA, got ${JSON.stringify(safariInfo.modes)}`);
    assert(safariInfo.validationErrors.length === 0, `WebGPU validation errors: ${safariInfo.validationErrors.join("; ")}`);
    assert(safariInfo.pendingProxyHandles === 0, `leaked proxy surface handles: ${safariInfo.pendingProxyHandles}`);

    const safariPopup = await attachPopupTarget(safariPage, safariPopupTarget.targetId);
    const safariShot = await safariPopup.screenshot();
    assert(colours(safariShot) > 10, `simulated Safari proxy popup appears blank (${colours(safariShot)} colours)`);
    assert(safariPage.errors.length === 0, `Safari mode page reported errors:\n${safariPage.errors.join("\n")}`);
    console.log(`ok    simulated macOS Safari WebKit proxy drag-out rendered live pixels with 0 child WebGPU calls (${colours(safariShot)} colours)`);
    console.log("all 6 FerroUI.Dock ProGPU multi-window checks passed");
} finally {
    await safariPage.close();
}

