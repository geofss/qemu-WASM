import {
  StorageError, clearStorage, downloadImage, estimateStorage, exportFile,
  formatBytes, listFiles, openDisk, persistenceStatus, removeFile, saveLocalFile
} from "./storage.js";
import { FrameRenderer } from "./renderer.js";

const presets = [
  { era: "Modern 64-bit", id: "ubuntu-2604", name: "Ubuntu 26.04", binary: "qemu-system-x86_64", machine: "q35", cpu: "max", ram: 4096 },
  { era: "Modern 64-bit", id: "ubuntu-2404", name: "Ubuntu 24.04", binary: "qemu-system-x86_64", machine: "q35", cpu: "max", ram: 4096 },
  { era: "Modern 64-bit", id: "debian-12", name: "Debian 12", binary: "qemu-system-x86_64", machine: "q35", cpu: "max", ram: 4096 },
  { era: "Modern 64-bit", id: "tiny11", name: "Tiny11", binary: "qemu-system-x86_64", machine: "q35", cpu: "max", ram: 4096 },
  { era: "Modern 64-bit", id: "tiny10", name: "Tiny10", binary: "qemu-system-x86_64", machine: "q35", cpu: "max", ram: 4096 },
  { era: "Modern 64-bit", id: "windows-7", name: "Windows 7", binary: "qemu-system-x86_64", machine: "pc", cpu: "Nehalem", ram: 3072 },
  { era: "Modern 64-bit", id: "windows-vista", name: "Windows Vista", binary: "qemu-system-x86_64", machine: "pc", cpu: "Penryn", ram: 3072 },
  { era: "Classic x86", id: "windows-xp", name: "Windows XP", binary: "qemu-system-i386", machine: "pc", cpu: "pentium3", ram: 1024 },
  { era: "Classic x86", id: "windows-2000", name: "Windows 2000", binary: "qemu-system-i386", machine: "pc", cpu: "pentium3", ram: 512 },
  { era: "Classic x86", id: "windows-nt-50", name: "Windows NT 5.0", binary: "qemu-system-i386", machine: "pc", cpu: "pentium2", ram: 512 },
  { era: "Classic x86", id: "windows-nt-40", name: "Windows NT 4.0", binary: "qemu-system-i386", machine: "pc", cpu: "pentium", ram: 256 },
  { era: "Classic x86", id: "windows-nt-351", name: "Windows NT 3.51", binary: "qemu-system-i386", machine: "pc", cpu: "486", ram: 128 },
  { era: "Classic x86", id: "windows-98", name: "Windows 98", binary: "qemu-system-i386", machine: "pc", cpu: "pentium", ram: 512 },
  { era: "Classic x86", id: "windows-95", name: "Windows 95", binary: "qemu-system-i386", machine: "pc", cpu: "pentium", ram: 256 },
  { era: "Classic x86", id: "windows-31", name: "Windows 3.1", binary: "qemu-system-i386", machine: "pc", cpu: "486", ram: 32 },
  { era: "Classic x86", id: "windows-30", name: "Windows 3.0", binary: "qemu-system-i386", machine: "pc", cpu: "386", ram: 16 },
  { era: "Classic x86", id: "windows-20", name: "Windows 2.0", binary: "qemu-system-i386", machine: "pc", cpu: "286", ram: 8 },
  { era: "Classic x86", id: "windows-101", name: "Windows 1.01", binary: "qemu-system-i386", machine: "pc", cpu: "8086", ram: 1 },
  { era: "Classic x86", id: "msdos-60", name: "MS-DOS 6.0", binary: "qemu-system-i386", machine: "pc", cpu: "486", ram: 16 }
];

const byId = (id) => document.getElementById(id);
const form = byId("url-form");
const loaderMessage = byId("loader-message");
const progressWrap = byId("progress-wrap");
const directDownload = byId("direct-download");
const quotaProgress = byId("quota-progress");
let renderCanvas = byId("vm-screen");
let selected = presets[0];
let activeImage = "";
let activeDisk = "";
let activeVM;
let activeDiskSession;
let transferController;
let lastStorageFiles = [];
let renderer;
let rendererMode = "auto";
let previousBytes = 0;
let previousProgressAt = performance.now();

const systemMemory = Math.min(4096, Math.floor(((navigator.deviceMemory || 4) * 1024) / 2));
const ramSelector = byId("ram-selector");
for (const megabytes of [256, 512, 1024, 2048, 3072, 4096].filter((value) => value <= systemMemory)) {
  const option = document.createElement("option");
  option.value = String(megabytes);
  option.textContent = megabytes >= 1024 ? `${megabytes / 1024} GB` : `${megabytes} MB`;
  ramSelector.append(option);
}
if (!ramSelector.options.length) {
  const option = new Option("256 MB", "256");
  ramSelector.add(option);
}

function renderPresets() {
  const host = byId("preset-groups");
  host.replaceChildren();
  for (const era of [...new Set(presets.map((preset) => preset.era))]) {
    const section = document.createElement("section");
    const title = document.createElement("h3");
    title.className = "era-title";
    title.textContent = era;
    const grid = document.createElement("div");
    grid.className = "preset-grid";
    for (const preset of presets.filter((item) => item.era === era)) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "preset-card";
      card.dataset.preset = preset.id;
      card.setAttribute("aria-pressed", String(preset.id === selected.id));
      const name = document.createElement("span");
      name.className = "preset-name";
      name.textContent = preset.name;
      const meta = document.createElement("span");
      meta.className = "preset-meta";
      meta.textContent = `${preset.binary} · ${preset.machine}`;
      card.append(name, meta);
      card.addEventListener("click", () => selectPreset(preset));
      grid.append(card);
    }
    section.append(title, grid);
    host.append(section);
  }
}

function selectPreset(preset) {
  selected = preset;
  document.querySelectorAll(".preset-card").forEach((card) => card.setAttribute("aria-pressed", String(card.dataset.preset === preset.id)));
  byId("selected-description").textContent = `${preset.binary} · ${preset.machine} · ${preset.cpu} · default ${preset.ram >= 1024 ? `${preset.ram / 1024} GB` : `${preset.ram} MB`} RAM`;
  const defaultRam = Math.min(preset.ram, systemMemory);
  const option = [...ramSelector.options].find((item) => Number(item.value) >= defaultRam);
  if (option) ramSelector.value = option.value;
  activeDisk = `disk-${preset.id}.img`;
}

function setMessage(message, type = "") {
  loaderMessage.textContent = message;
  loaderMessage.className = `loader-message ${type}`.trim();
}

function progress(detail) {
  const total = detail.total || 0;
  const loaded = detail.loaded || 0;
  progressWrap.hidden = false;
  byId("progress-label").textContent = detail.phase === "extract" ? `Extracting ${detail.name}` : `Saving ${detail.name}`;
  byId("progress-value").textContent = total ? `${Math.min(100, Math.floor(loaded / total * 100))}%` : formatBytes(loaded);
  byId("load-progress").value = total ? Math.min(1, loaded / total) : 0;
  const now = performance.now();
  const speed = Math.max(0, loaded - previousBytes) / Math.max(.1, (now - previousProgressAt) / 1000);
  previousBytes = loaded;
  previousProgressAt = now;
  byId("progress-details").textContent = `${formatBytes(loaded)}${total ? ` / ${formatBytes(total)}` : ""} · ${formatBytes(speed)}/s`;
}

function resetProgress() {
  progressWrap.hidden = true;
  byId("load-progress").value = 0;
  previousBytes = 0;
  previousProgressAt = performance.now();
}

async function loadUrl(url) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new StorageError("Only HTTP and HTTPS image URLs are supported.");
  directDownload.href = parsed.href;
  directDownload.hidden = false;
  transferController = new AbortController();
  setMessage("Checking image and available browser storage…");
  const result = await downloadImage(parsed.href, {
    signal: transferController.signal,
    onProgress: progress
  });
  const names = result.files?.map((file) => file.name) || [result.name];
  activeImage = names.find((name) => /\.(iso|img)$/i.test(name)) || names[0] || "";
  setMessage(`${names.length > 1 ? `${names.length} images extracted` : `${activeImage} saved`} to this browser.`, "success");
  resetProgress();
  await refreshStorage();
}

async function loadFile(file) {
  directDownload.hidden = true;
  transferController = new AbortController();
  setMessage(`Checking space for ${file.name} (${formatBytes(file.size)})…`);
  const result = await saveLocalFile(file, {
    signal: transferController.signal,
    onProgress: progress
  });
  const names = result.files?.map((item) => item.name) || [result.name];
  activeImage = names.find((name) => /\.(iso|img)$/i.test(name)) || names[0] || "";
  setMessage(`${names.length > 1 ? `${names.length} images extracted` : `${activeImage} saved`} to this browser.`, "success");
  resetProgress();
  await refreshStorage();
}

async function refreshStorage() {
  try {
    const [estimate, persisted, files] = await Promise.all([estimateStorage(), persistenceStatus(), listFiles()]);
    lastStorageFiles = files;
    const quota = estimate.quota || 0;
    const usage = estimate.usage || 0;
    byId("quota-label").textContent = `${formatBytes(usage)} / ${formatBytes(quota)}`;
    quotaProgress.value = quota ? Math.min(1, usage / quota) : 0;
    byId("storage-badge").textContent = `OPFS: ${persisted === "persistent" ? "persistent" : "best-effort"}`;
    byId("storage-badge").className = `badge ${persisted === "persistent" ? "good" : "warn"}`;
    byId("storage-message").textContent = persisted === "persistent"
      ? "Browser storage is persistent. Images and virtual disks survive reloads."
      : "This browser has not granted persistent storage; it may evict data when space is low.";
    const list = byId("cached-files");
    list.replaceChildren();
    for (const file of files) {
      const row = document.createElement("div");
      row.className = "file-row";
      const filename = document.createElement("span");
      filename.textContent = file.name;
      const size = document.createElement("span");
      size.textContent = formatBytes(file.size);
      row.append(filename, size);
      list.append(row);
    }
  } catch (error) {
    byId("storage-badge").textContent = "OPFS: unavailable";
    byId("storage-badge").className = "badge warn";
    byId("storage-message").textContent = error.message;
  }
}

async function launch() {
  if (!window.QemuWasm || typeof window.QemuWasm.start !== "function") {
    byId("runtime-note").textContent = "The launcher is ready, but no QEMU-WASM runtime bundle is included in this repository yet. Add a QEMU-WASM runtime that exposes window.QemuWasm.start(options); OS installer images and BIOS/firmware are supplied separately.";
    byId("display-status").textContent = "QEMU-WASM runtime bundle not installed";
    return;
  }
  try {
    await activeVM?.stop?.();
    if (activeDiskSession) await activeDiskSession.close();
    activeDiskSession = null;
    const memory = Number(ramSelector.value);
    if (memory > systemMemory) throw new StorageError(`RAM is capped at ${systemMemory} MB for this browser device.`);
    const disk = await openDisk(selected.id, 0);
    activeDiskSession = disk;
    activeDisk = disk.name;
    const fileNames = lastStorageFiles.map((file) => file.name);
    const bootImage = activeImage || fileNames.find((name) => /\.(iso|img)$/i.test(name));
    activeVM = await window.QemuWasm.start({
      binary: selected.binary,
      args: ["-machine", selected.machine, "-cpu", selected.cpu, "-m", String(memory), "-drive", `file=opfs:${disk.name},format=raw,if=ide`],
      preset: { ...selected, memory },
      disk,
      image: bootImage || null,
      canvas: renderCanvas,
      networkRelay: "wss://wisp-relay-ik4l.onrender.com/",
      onFramebuffer: (frame) => {
        byId("screen-placeholder").hidden = true;
        renderer.present(frame);
      },
      onStatus: (status) => { byId("display-status").textContent = status; }
    });
    if (renderer.canvas !== renderCanvas) renderCanvas = renderer.canvas;
    byId("runtime-note").textContent = "";
    byId("display-status").textContent = `${selected.name} · ${memory} MB · running`;
    await refreshStorage();
  } catch (error) {
    byId("runtime-note").textContent = error.message;
  }
}

function initIsolationBadge() {
  const badge = byId("isolation-badge");
  const update = () => {
    badge.textContent = `SharedArrayBuffer: ${window.crossOriginIsolated ? "enabled" : "not isolated"}`;
    badge.className = `badge ${window.crossOriginIsolated ? "good" : "warn"}`;
  };
  update();
  setTimeout(update, 1000);
}

async function initRenderer() {
  renderer = new FrameRenderer(renderCanvas, (active) => {
    byId("renderer-badge").textContent = `Renderer: ${active === "2d" ? "Canvas 2D" : active.toUpperCase()}`;
    byId("renderer-badge").className = `badge ${active === "webgpu" ? "good" : ""}`;
  });
  renderer.onCanvas = (canvas) => {
    renderCanvas = canvas;
    activeVM?.setCanvas?.(canvas);
  };
  try {
    await renderer.init(rendererMode);
    byId("display-status").textContent = `Display ready · ${renderer.active === "2d" ? "Canvas 2D" : renderer.active.toUpperCase()}`;
  } catch (error) {
    byId("renderer-badge").textContent = "Renderer: unavailable";
    byId("renderer-badge").className = "badge warn";
    byId("display-status").textContent = error.message;
  }
}

renderPresets();
selectPreset(selected);
initIsolationBadge();
initRenderer();
refreshStorage();

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = byId("image-url").value.trim();
  if (!url) return;
  directDownload.hidden = true;
  setMessage("");
  try {
    await loadUrl(url);
  } catch (error) {
    resetProgress();
    if (error.name === "AbortError") setMessage("Transfer cancelled. Partial files were removed.");
    else {
      setMessage(error.message || "The image could not be loaded.", "error");
      if (error.cause instanceof TypeError || /CORS|Range|cross-origin/i.test(error.message)) {
        directDownload.href = url;
        directDownload.hidden = false;
      }
    }
    await refreshStorage();
  } finally {
    transferController = null;
  }
});

byId("image-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  setMessage("");
  try { await loadFile(file); }
  catch (error) {
    resetProgress();
    setMessage(error.name === "AbortError" ? "Transfer cancelled. Partial files were removed." : error.message, "error");
    await refreshStorage();
  } finally { transferController = null; event.target.value = ""; }
});

byId("drop-zone").addEventListener("dragover", (event) => {
  event.preventDefault();
  byId("drop-zone").classList.add("dragging");
});
byId("drop-zone").addEventListener("dragleave", () => byId("drop-zone").classList.remove("dragging"));
byId("drop-zone").addEventListener("drop", async (event) => {
  event.preventDefault();
  byId("drop-zone").classList.remove("dragging");
  const file = event.dataTransfer.files?.[0];
  if (!file) return;
  setMessage("");
  try { await loadFile(file); }
  catch (error) {
    resetProgress();
    setMessage(error.name === "AbortError" ? "Transfer cancelled. Partial files were removed." : error.message, "error");
    await refreshStorage();
  } finally { transferController = null; }
});

byId("cancel-load").addEventListener("click", () => transferController?.abort());
byId("ram-selector").addEventListener("change", () => {
  const value = Number(ramSelector.value);
  if (value > systemMemory) {
    ramSelector.value = String(systemMemory);
    setMessage(`Guest RAM is limited to ${systemMemory} MB on this device.`, "error");
  }
});
byId("launch-button").addEventListener("click", launch);
byId("reset-button").addEventListener("click", async () => {
  try {
    if (activeVM?.reset) {
      await activeVM.reset();
      byId("display-status").textContent = "Machine reset";
      return;
    }
    if (activeVM?.stop) await activeVM.stop();
    if (activeDiskSession) await activeDiskSession.close();
    activeDiskSession = null;
    activeVM = null;
    byId("screen-placeholder").hidden = false;
    byId("display-status").textContent = "Machine reset";
  } catch (error) { byId("display-status").textContent = `Reset failed: ${error.message}`; }
});
byId("renderer-selector").addEventListener("change", async (event) => {
  rendererMode = event.target.value;
  try { await renderer.init(rendererMode); }
  catch (error) { byId("display-status").textContent = error.message; }
});
byId("nearest-toggle").addEventListener("change", (event) => renderer?.setNearest(event.target.checked));
byId("fullscreen-button").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await byId("screen-frame").requestFullscreen();
  } catch (error) { byId("display-status").textContent = `Fullscreen unavailable: ${error.message}`; }
});

byId("export-button").addEventListener("click", async () => {
  const diskName = activeDisk || `disk-${selected.id}.img`;
  try { await exportFile(diskName); }
  catch (error) {
    if (error.name !== "AbortError") byId("storage-message").textContent = error.message;
  }
});
byId("delete-iso-button").addEventListener("click", async () => {
  const image = activeImage || lastStorageFiles.find((file) => /\.(iso|img)$/i.test(file.name))?.name;
  if (!image) { byId("storage-message").textContent = "No cached ISO or IMG image is selected."; return; }
  if (!confirm(`Delete cached image “${image}”?`)) return;
  try {
    await removeFile(image);
    if (activeImage === image) activeImage = "";
    setMessage(`${image} removed from OPFS.`, "success");
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});
byId("wipe-disk-button").addEventListener("click", async () => {
  const diskName = `disk-${selected.id}.img`;
  if (!confirm(`Permanently wipe ${diskName} for ${selected.name}?`)) return;
  try {
    await activeVM?.stop?.();
    if (activeDiskSession) await activeDiskSession.close();
    activeDiskSession = null;
    activeVM = null;
    await removeFile(diskName);
    setMessage(`${diskName} wiped.`, "success");
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});
byId("clear-opfs-button").addEventListener("click", async () => {
  if (!confirm("Permanently delete every cached image and virtual disk in this site's OPFS storage?")) return;
  try {
    await activeVM?.stop?.();
    if (activeDiskSession) await activeDiskSession.close();
    activeDiskSession = null;
    activeVM = null;
    await clearStorage();
    activeImage = "";
    setMessage("All site OPFS files were deleted.", "success");
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});

window.addEventListener("beforeunload", () => {
  transferController?.abort();
  activeVM?.stop?.();
  activeDiskSession?.close?.();
});
window.QemuWasmRenderer = {
  present(frame) { renderer?.present(frame); },
  async setMode(mode) { rendererMode = mode; return renderer.init(mode); },
  setNearest(nearest) { renderer?.setNearest(nearest); }
};
