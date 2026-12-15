#!/usr/bin/env bash
# Verify the resolved dependency graph of ferro-dock-browser uses ProGPU exclusively
# (no Skia, Vello, HarfBuzz, or wgpu in the browser WebAssembly graph).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ "$#" -eq 0 ]; then
    set -- wasm32-unknown-emscripten
fi
for TARGET in "$@"; do
    GRAPH="$(cd "$REPO_ROOT" && cargo tree --locked --target "$TARGET" -p ferro-dock-browser -e normal,build)"
    if [[ "$GRAPH" =~ ferroui-skia|skia-safe|skia-bindings ]]; then
        printf 'Skia entered the active ferro-dock-browser graph for %s.\n' "$TARGET" >&2
        exit 1
    fi
    if [[ "$GRAPH" =~ ferroui-vello ]]; then
        printf 'Vello entered the active ferro-dock-browser graph for %s.\n' "$TARGET" >&2
        exit 1
    fi
    if [[ "$TARGET" == "wasm32-unknown-emscripten" && "$GRAPH" =~ ferroui-harfbuzz|harfbuzz-sys|wgpu-core|wgpu-hal|wgpu-native ]]; then
        printf 'HarfBuzz or wgpu entered the active ferro-dock-browser browser graph for %s.\n' "$TARGET" >&2
        exit 1
    fi
    if [[ ! "$GRAPH" =~ ferroui-progpu ]]; then
        printf 'FerroUI ProGPU is missing from the ferro-dock-browser graph for %s.\n' "$TARGET" >&2
        exit 1
    fi
    printf 'Verified FerroUI ProGPU without Skia/Vello/HarfBuzz/wgpu: %s\n' "$TARGET"
done
