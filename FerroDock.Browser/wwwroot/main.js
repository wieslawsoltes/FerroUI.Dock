import { FerroExports } from "./ferroui.js";
import { loadModule } from "./ferroui-loader.js";

if (typeof window === "undefined") {
    throw new Error("Expected to be running in a browser");
}

// `loadModule` handles Brotli streaming decompression (`ferro_dock_browser.wasm.br`) and
// parallel fetching/registration of separate Inter font assets (`<meta name="ferroui-assets">`)
// before `createRuntime()` resolves.
const loaded = await loadModule({
    script: "./ferro-dock-browser.js",
    element: document.getElementById("out"),
});

if (loaded) {
    const runtime = await loaded.createRuntime();
    performance.mark("module instantiated");

    FerroExports.attach(runtime);
    globalThis.ferroDock = runtime;

    performance.mark("runMain start");
    runtime.runMain(globalThis.location.href);
    performance.mark("runMain end");
}
