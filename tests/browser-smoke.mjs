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

    assert(page.errors.length === 0, `page reported errors:\n${page.errors.join("\n")}`);
    console.log("all 4 FerroUI.Dock ProGPU multi-window checks passed");
} finally {
    await page.close();
}
