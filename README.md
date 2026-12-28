# qemu-WASM

Static, QEMU-WASM-only browser launcher for GitHub Pages. It includes presets for modern 64-bit and classic x86 systems, streamed image intake, Zip64 extraction, OPFS-backed files and disks, and a WebGPU/WebGL2/Canvas 2D display renderer. No v86 runtime is used or included.

## Deploy

The workflow in `.github/workflows/pages.yml` publishes the repository root to GitHub Pages on pushes to `main`. In the repository's **Settings → Pages**, select **GitHub Actions** as the build and deployment source.

Serve the site over HTTPS (GitHub Pages does this automatically). `coi-serviceworker.js` adds COOP/COEP response headers through a service worker so `crossOriginIsolated` and `SharedArrayBuffer` can be enabled on static hosting. The worker prefers COEP `credentialless`, using `require-corp` when the browser lacks credentialless support.

## QEMU-WASM runtime integration

This repository does not contain QEMU-WASM binaries, BIOS/firmware, or operating-system images. Those files are intentionally not fabricated or downloaded by the launcher. Add a QEMU-WASM bundle that exposes `window.QemuWasm.start(options)` before using **Launch selected**. The launcher passes:

- `binary`, `args`, `preset`, `image`, and the Wisp relay URL.
- `disk`, an OPFS disk session exposing `read(offset, length)`, `write(offset, Uint8Array)`, `flush()`, and `close()`; calls are serviced by `disk-worker.js` with `FileSystemSyncAccessHandle`.
- `canvas`, `onFramebuffer(frame)` and `onStatus(status)` for display updates. Frames can be `ImageData`, `ImageBitmap`, or another Canvas 2D drawable with `width` and `height`.

The network relay is configured as `wss://wisp-relay-ik4l.onrender.com/`. A runtime adapter must translate the disk session and relay configuration into the chosen QEMU-WASM build's API; QEMU-WASM builds do not share one universal JavaScript API.

## Storage and large images

Images are streamed into OPFS in small chunks and are not materialized as large `ArrayBuffer` or `Blob` objects. Local ZIPs use zip.js `BlobReader`; remote ZIPs use the zip.js HTTP range reader when available. Matching `.iso` and `.img` entries are extracted directly into OPFS. Browser quota is checked before writes, and failed/cancelled writes remove partial files. Export streams a disk to the browser's Save File picker; that API is currently required for large-file export.

OPFS storage is origin-specific and browser-managed. Persistence requests are made when saving. The browser may deny persistent storage or impose quota limits; check the storage indicator before relying on local state. Do not clear site data if you need to keep installed systems.

## Security and compatibility

Use trusted images and keep the tab open during transfers. Remote URLs require CORS; remote ZIPs additionally require byte-range support. If the origin blocks these requests, use the direct link to download locally, then drag the file into the page. WebGPU, WebGL2, synchronous OPFS access handles, and the Save File picker vary by browser.
