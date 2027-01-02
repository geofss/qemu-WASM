# QEMU-WASM Studio

A static, browser-based VM manager using upstream QEMU-WASM (x86_64 only; no v86). Create up to 10 VMs from your own ISO/IMG files, keep their configuration and writable 64 or 128 GiB virtual disks in OPFS, and return to the same machines after reload.

## Deploy

`.github/workflows/pages.yml` checks out pinned upstream QEMU-WASM and c2w-net sources, builds QEMU with Emscripten in Docker, builds the browser network stack and WASI proxy, then deploys the static site to GitHub Pages on pushes to `main`. Generated QEMU `.wasm`, JavaScript, and BIOS files are deployed as workflow artifacts, not committed to the repository.

Serve the app over HTTPS; the root `coi-serviceworker.js` supplies COOP/COEP headers for `SharedArrayBuffer` and synchronous OPFS access.

The first QEMU build can take several minutes. Its artifacts are included in the Pages deployment under `qemu/`.

## VM storage and image loading

The main launcher accepts local ISO/IMG/ZIP files. The separate `url-importer.html` page is for direct HTTP(S) image URLs and has its own 25-VM registry; the main launcher retains its 10-VM limit. Both pages use the same origin-specific OPFS image cache and persistent disks. The URL importer streams images and Zip64 extraction into OPFS in chunks, checks available quota, and removes partial outputs on cancellation or failure. Remote downloads require the file host to allow browser CORS; remote ZIPs additionally require range support. A URL must point directly to the image, not a landing page. If the origin blocks access, use its direct link to download locally, then choose the file in the main launcher.

The URL importer is a public page on GitHub Pages, not an access-controlled/private website. VM records and disk contents remain in the current browser profile's OPFS.

VM metadata and each VM's sparse 64 or 128 GiB virtual disk are stored in OPFS. The disk grows as the guest writes data; browser quota still limits actual storage, so these are virtual capacities, not reserved space. Existing 32 GiB VM disks remain at their original size. VM deletion removes its disk but retains cached images. The manager offers disk export, cached-image removal, and OPFS clearing.

The QEMU build targets Emscripten memory64 and exposes guest RAM settings up to 12 GiB. Memory64 is experimental in the pinned Emscripten release and requires a browser with shared WebAssembly memory64 support; high-RAM configurations can exhaust system memory or crash the tab. A confirmation warning appears for high-memory VMs and can be disabled persistently.

## c2w-net guest networking

QEMU connects to the upstream c2w-net browser network stack through its socket backend. c2w-net runs in a worker and makes HTTP(S) requests using the browser Fetch API; it requires no separate network daemon or Wisp relay. Network access is consequently limited by browser CORS rules and c2w-net's HTTP(S)-only proxy.

Inside a Linux guest, bring up the virtio NIC with DHCP, mount the `wasm0` 9p share, and configure the HTTP(S) proxy and certificate. For example:

```sh
udhcpc -i eth0
mkdir -p /mnt/wasm0
mount -t 9p -o trans=virtio,version=9p2000.L wasm0 /mnt/wasm0
export SSL_CERT_FILE=/mnt/wasm0/proxy.crt
export http_proxy=http://192.168.127.253:80
export https_proxy=http://192.168.127.253:80
```

Proxy and certificate setup varies by guest OS; Windows guests need equivalent manual configuration.

## Current runtime limits

The QEMU build currently uses a serial console. Its output and input appear in the terminal panel; the WebGPU/WebGL2/Canvas renderer is not yet connected to a QEMU graphical framebuffer.

## Third-party code and firmware

The deployment builds pinned [`ktock/qemu-wasm`](https://github.com/ktock/qemu-wasm/tree/0ef7b4e2814b231705d8371dd7997f5b72e70baf) and [`ktock/container2wasm`](https://github.com/ktock/container2wasm/tree/3f0f9be4d5ee201ea1a12f9700e6e3ef52c8b345) sources. QEMU is distributed under its applicable GPL terms; its license texts and firmware notices, plus c2w-net's license and Go module metadata, are included in the Pages artifact. `@zip.js/zip.js` is loaded as an ESM from jsDelivr for Zip64 extraction.

OPFS data is origin-specific and browser-managed. Persistence requests can be denied and storage quotas vary. Export important disks and do not clear site data if you need to keep installed systems.
