# FerroUI.Dock

Standalone browser WebAssembly host for the **FerroDock ReactiveUI** docking workspace sample, built on [FerroUI](https://github.com/wieslawsoltes/FerroUI) (`FerroUI/` submodule pinned to `main`) with:

- **ProGPU WebGPU backend only** (`ferroui-browser` with `default-features = false, features = ["progpu"]` — verified zero Skia, Vello, HarfBuzz, or `wgpu` in the browser WASM graph).
- **Real multi-window browser support enabled by default** (`BrowserPlatformOptions::enable_browser_windows = true`): floating FerroDock `HostWindow` panels open in real separate OS browser windows via `window.open("about:blank", "_blank", "popup=yes,...")` across Chrome, Edge, Firefox, and Safari/WebKit (automatic zero-copy direct WebGPU on Chromium/Firefox, automatic opener-realm proxy WebGPU + end-of-frame 2D blit on WebKit/Safari without touching child-realm WebGPU), with automatic `InPageOverlay` fallback (and one-click `↗` pop-out promotion) when a browser blocks popups.
- **Optimized WASM + Brotli -11 delivery** (`--brotli`): packages `ferro_dock_browser.wasm.br` decoded on the fly by `ferroui-loader.js` while downloading (using native browser Brotli `DecompressionStream` where available and a compact WASM Brotli decoder fallback otherwise), plus **separate Inter font assets** (`ferroui-fonts-inter/separate-assets`) fetched in parallel outside the `.wasm` binary.
- **Multi-window application state & Hash SPA navigation**: wires `BrowserNavigationHistory` in `Hash` mode (`#/Home`, `#/Dashboard`, browser Back/Forward) and `BrowserAppState` session persistence (saving layout JSON and open floating window snapshots across reload, closing stale popups cleanly on `pagehide`).

## Bundle Size (Optimized `browser` Profile + Brotli -11)

Measured with `node FerroUI/scripts/browser/module-sizes.mjs target/browser/ferro-dock-browser`:

| Artifact | Raw | `gzip -9` | `brotli -11` | Notes |
|---|---:|---:|---:|---|
| `ferro_dock_browser.wasm` | 17.76 MB | 6.13 MB | **3.96 MB** (`.wasm.br`) | **35.4 % smaller** than `gzip -9` |
| `ferroui-brotli.wasm` + `.js` | 219.4 kB | 96.2 kB | 58.4 kB | Fallback decoder (skipped on native Brotli `DecompressionStream`) |
| `ferro-dock-browser.js` + `ferroui.js` + loader | 442.8 kB | 109.5 kB | 90.8 kB | Host glue & multi-window browser runtime |
| `assets/FerroUI.Fonts.Inter/` (6 fonts) | 1.88 MB | 0.95 MB | 0.73 MB | Separate site assets downloaded in parallel |
| **WASM bytes on the wire** | — | 6.13 MB | **3.96–4.05 MB** | 3.96 MB native Brotli / 4.05 MB with fallback decoder |

## Query Parameters

| Query parameter | Default | Description |
|---|---|---|
| `?ManagedWindows=true` | `false` | Use in-page managed floating windows instead of real browser popup windows |
| `?BrowserWindows=false` | `true` | Disable real browser window creation (`enable_browser_windows = false`) |
| `?Fallback=cancel\|overlay` | `overlay` | Policy when `window.open()` is blocked (`InPageOverlay` vs `Cancel`) |
| `?ThemeVariant=dark\|light` | system | Force initial dark or light Fluent theme |
| `#/Home`, `#/Dashboard` | `#/Home` | Deep-link directly to a FerroDock root view via Hash SPA routing |

## Building & Running Locally

### 1. Clone with submodules

```sh
git clone --recurse-submodules https://github.com/wieslawsoltes/FerroUI.Dock.git
cd FerroUI.Dock
git -C FerroUI submodule update --init third_party/ProGPU
```

### 2. Install or activate FerroUI's browser toolchain

```sh
FerroUI/scripts/browser/setup.sh ~/browser-tools
source ~/browser-tools/env.sh
```

### 3. Build the optimized ProGPU + Brotli site

```sh
FERROUI_BROWSER_WORKSPACE=$PWD FerroUI/scripts/build-browser.sh ferro-dock-browser --brotli
```

Serve `target/browser/ferro-dock-browser` with any static web server (for example `python3 -m http.server -d target/browser/ferro-dock-browser 8080`) and open `http://127.0.0.1:8080/`.

### 4. Verify renderer graph and headless Chrome tests

```sh
bash scripts/check-renderer.sh wasm32-unknown-emscripten
node FerroUI/scripts/apps/smoke-site.mjs target/browser/ferro-dock-browser
node tests/browser-smoke.mjs target/browser/ferro-dock-browser
```

## Updating the FerroUI Submodule

```sh
git -C FerroUI fetch origin && git -C FerroUI checkout origin/main
python3 FerroUI/scripts/apps/sync-workspace.py .
cargo metadata --format-version 1 > /dev/null
git add FerroUI Cargo.toml Cargo.lock && git commit
```

## CI & GitHub Pages

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) reuses FerroUI's shared application workflow (`wieslawsoltes/FerroUI/.github/workflows/app.yml@main`) with `browser-package: ferro-dock-browser`, `browser-brotli: true`, `scripts/check-renderer.sh`, headless Chrome smoke verification (`smoke: true`), and automated GitHub Pages deployment (`pages: true`).

## License

MIT — see [`LICENSE`](LICENSE) and [`NOTICE.md`](NOTICE.md).
