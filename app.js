import {
  DEFAULT_DISK_SIZE, DEFAULT_VM_PROFILE, DISK_SIZES, RAM_SIZES, StorageError, URL_IMPORTER_VM_PROFILE,
  clearStorage, createVM, deleteVM, downloadImage, estimateStorage, exportFile, formatBytes, listFiles,
  listVMs, persistenceStatus, removeFile, saveLocalFile
} from "./storage.js";
import { FrameRenderer } from "./renderer.js";

const byId = (id) => document.getElementById(id);
const urlImporterMode = new URLSearchParams(location.search).get("urlImporter") === "1";
const vmProfile = urlImporterMode ? URL_IMPORTER_VM_PROFILE : DEFAULT_VM_PROFILE;
const MAX_VMS = vmProfile.max;
const loaderMessage = byId("loader-message");
const progressWrap = byId("progress-wrap");
const directDownload = byId("direct-download");
const quotaProgress = byId("quota-progress");
let renderCanvas = byId("vm-screen");
let machines = [];
let selectedId = "";
let selectedImage = "";
let activeVM;
let qemuProcess;
let activeNetworkStop;
let c2wBundlePromise;
let startInProgress = false;
let transferController;
let cachedFiles = [];
let renderer;
let rendererMode = "auto";
let progressBytes = 0;
let progressAt = performance.now();

if (urlImporterMode) {
  document.documentElement.classList.add("url-importer-mode");
  document.title = "QEMU-WASM URL Importer";
  byId("setup-title").textContent = "Create a VM from an image URL";
  byId("setup-eyebrow").textContent = "URL IMAGE IMPORTER";
  byId("setup-description").textContent = "This is a public GitHub Pages page; VM data stays in this browser profile. Paste a direct ISO, IMG, or ZIP URL from a host that allows cross-origin requests (CORS). If the host blocks CORS, download the file locally and use the main launcher.";
  byId("setup-vm-count").textContent = `0 / ${MAX_VMS} VMs`;
  byId("url-import-slot").innerHTML = `
    <form id="url-form" class="url-form">
      <label for="image-url">Direct ISO / IMG / ZIP URL</label>
      <div class="input-action">
        <input id="image-url" type="url" placeholder="https://example.com/system.iso" autocomplete="url" required>
        <button class="button primary compact" type="submit">Load URL</button>
      </div>
    </form>`;
}

const ramSelector = byId("ram-selector");
const diskSizeSelector = byId("disk-size-selector");
for (const value of RAM_SIZES) {
  ramSelector.add(new Option(formatRam(value), String(value)));
}
for (const value of DISK_SIZES) {
  const gib = value / 1024 ** 3;
  diskSizeSelector.add(new Option(`${gib} GiB`, String(value)));
}
ramSelector.value = "512";
diskSizeSelector.value = String(DEFAULT_DISK_SIZE);

function setMessage(message, type = "") {
  loaderMessage.textContent = message;
  loaderMessage.className = `loader-message ${type}`.trim();
}

function formatRam(mib) {
  return mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`;
}

function supportsSharedMemory64() {
  try {
    const memory = new WebAssembly.Memory({ initial: 1n, maximum: 1n, shared: true, address: "i64" });
    return memory.buffer instanceof SharedArrayBuffer;
  } catch {
    return false;
  }
}

function highRamWarningDismissed() {
  try {
    return localStorage.getItem("qemu-wasm.skip-high-ram-warning") === "true";
  } catch (error) {
    console.warn("Could not read the high-RAM warning preference:", error);
    return false;
  }
}

function confirmHighRam(ram) {
  if (ram < 4096 || highRamWarningDismissed()) return Promise.resolve(true);
  const dialog = byId("ram-warning-dialog");
  const checkbox = byId("skip-high-ram-warning");
  checkbox.checked = false;
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      const proceed = dialog.returnValue === "continue";
      if (proceed && checkbox.checked) {
        try {
          localStorage.setItem("qemu-wasm.skip-high-ram-warning", "true");
        } catch (error) {
          console.warn("Could not save the high-RAM warning preference:", error);
        }
      }
      resolve(proceed);
    }, { once: true });
    dialog.showModal();
  });
}

function progress(detail) {
  const total = detail.total || 0;
  const loaded = detail.loaded || 0;
  progressWrap.hidden = false;
  byId("progress-label").textContent = detail.phase === "extract" ? `Extracting ${detail.name}` : `Saving ${detail.name}`;
  byId("progress-value").textContent = total ? `${Math.min(100, Math.floor(loaded / total * 100))}%` : formatBytes(loaded);
  byId("load-progress").value = total ? Math.min(1, loaded / total) : 0;
  const now = performance.now();
  const speed = Math.max(0, loaded - progressBytes) / Math.max(.1, (now - progressAt) / 1000);
  progressBytes = loaded;
  progressAt = now;
  byId("progress-details").textContent = `${formatBytes(loaded)}${total ? ` / ${formatBytes(total)}` : ""} · ${formatBytes(speed)}/s`;
}

function resetProgress() {
  progressWrap.hidden = true;
  byId("load-progress").value = 0;
  progressBytes = 0;
  progressAt = performance.now();
}

function imageFiles() {
  return cachedFiles.filter((file) => /\.(iso|img)$/i.test(file.name));
}

function refreshImageChoices() {
  const select = byId("cached-image");
  const previous = selectedImage || select.value;
  select.replaceChildren(new Option("Choose a cached ISO or IMG…", ""));
  for (const file of imageFiles()) {
    const option = new Option(`${file.name} · ${formatBytes(file.size)}`, file.name);
    select.add(option);
  }
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
  selectedImage = select.value;
}

async function loadUrl(url) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new StorageError("Only HTTP and HTTPS image URLs are supported.");
  directDownload.href = parsed.href;
  directDownload.hidden = false;
  transferController = new AbortController();
  setMessage("Checking image type and available browser storage…");
  const result = await downloadImage(parsed.href, { signal: transferController.signal, onProgress: progress });
  const names = result.files?.map((file) => file.name) || [result.name];
  await refreshStorage();
  refreshImageChoices();
  selectedImage = names.find((name) => /\.(iso|img)$/i.test(name)) || "";
  byId("cached-image").value = selectedImage;
  setMessage(`${names.length > 1 ? `${names.length} images extracted` : `${selectedImage} saved`} to persistent OPFS.`, "success");
  resetProgress();
}

async function loadFile(file) {
  directDownload.hidden = true;
  transferController = new AbortController();
  setMessage(`Checking space for ${file.name} (${formatBytes(file.size)})…`);
  const result = await saveLocalFile(file, { signal: transferController.signal, onProgress: progress });
  const names = result.files?.map((item) => item.name) || [result.name];
  await refreshStorage();
  refreshImageChoices();
  selectedImage = names.find((name) => /\.(iso|img)$/i.test(name)) || "";
  byId("cached-image").value = selectedImage;
  setMessage(`${names.length > 1 ? `${names.length} images extracted` : `${selectedImage} saved`} to persistent OPFS.`, "success");
  resetProgress();
}

async function refreshStorage() {
  try {
    const [estimate, persisted, files] = await Promise.all([estimateStorage(), persistenceStatus(), listFiles()]);
    cachedFiles = files;
    const quota = estimate.quota || 0;
    const usage = estimate.usage || 0;
    byId("quota-label").textContent = `${formatBytes(usage)} / ${formatBytes(quota)}`;
    quotaProgress.value = quota ? Math.min(1, usage / quota) : 0;
    byId("storage-badge").textContent = `OPFS: ${persisted === "persistent" ? "persistent" : "best-effort"}`;
    byId("storage-badge").className = `badge ${persisted === "persistent" ? "good" : "warn"}`;
    byId("storage-message").textContent = persisted === "persistent"
      ? "Persistent storage is enabled. Images, VM records, and disks stay in this browser profile."
      : "Browser storage is currently best-effort; the browser may evict it when space is low.";
    const list = byId("cached-files");
    list.replaceChildren();
    for (const file of files.filter((entry) => /\.(iso|img)$/i.test(entry.name))) {
      const row = document.createElement("div");
      row.className = "file-row";
      const filename = document.createElement("span");
      filename.textContent = file.name;
      const size = document.createElement("span");
      size.textContent = formatBytes(file.size);
      row.append(filename, size);
      list.append(row);
    }
    refreshImageChoices();
  } catch (error) {
    byId("storage-badge").textContent = "OPFS: unavailable";
    byId("storage-badge").className = "badge warn";
    byId("storage-message").textContent = error.message;
  }
}

function showSetup(isNew = false) {
  if (machines.length >= MAX_VMS) {
    byId("setup-runtime-status").textContent = `You already have the maximum of ${MAX_VMS} VMs. Delete one before creating another.`;
    return;
  }
  byId("setup-screen").hidden = false;
  byId("manager-screen").hidden = true;
  byId("cancel-setup").hidden = !isNew;
  byId("setup-vm-count").textContent = `${machines.length} / ${MAX_VMS} VMs`;
  byId("vm-name").value = isNew ? `VM ${machines.length + 1}` : "My VM";
}

function showManager() {
  byId("setup-screen").hidden = true;
  byId("manager-screen").hidden = false;
  byId("vm-count").textContent = `${machines.length} / ${MAX_VMS}`;
  byId("new-vm-button").disabled = machines.length >= MAX_VMS;
  byId("empty-machines").hidden = machines.length > 0;
  renderMachineList();
  selectMachine(selectedId || machines[0]?.id || "");
}

function renderMachineList() {
  const list = byId("vm-list");
  list.replaceChildren();
  for (const vm of machines) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "vm-tile";
    card.setAttribute("aria-current", String(vm.id === selectedId));
    const name = document.createElement("strong");
    name.textContent = vm.name;
    const meta = document.createElement("span");
    const imageExt = vm.image.match(/\.(iso|img)$/i)?.[1]?.toUpperCase() || "IMAGE";
    meta.textContent = `${imageExt} · ${formatRam(vm.ram)} RAM · ${vm.diskSize / 1024 ** 3} GiB disk`;
    const state = document.createElement("span");
    state.className = `vm-state ${vm.id === activeVM?.id ? "running" : ""}`;
    state.textContent = vm.id === activeVM?.id ? "Running" : "Saved on this device";
    card.append(name, meta, state);
    card.addEventListener("click", () => selectMachine(vm.id));
    list.append(card);
  }
}

function selectMachine(id) {
  selectedId = id;
  const vm = machines.find((item) => item.id === id);
  renderMachineList();
  const selected = Boolean(vm);
  byId("active-vm-name").textContent = vm?.name || "Select a VM";
  byId("active-vm-details").textContent = vm ? `${vm.image} · ${formatRam(vm.ram)} RAM · ${vm.diskSize / 1024 ** 3} GiB disk · QEMU-WASM x86_64` : "";
  byId("start-vm-button").disabled = !selected || activeVM?.id === id || startInProgress;
  byId("stop-vm-button").disabled = activeVM?.id !== id;
  byId("reset-vm-button").disabled = activeVM?.id !== id;
  byId("delete-vm-button").disabled = !selected;
  byId("export-button").disabled = !selected;
  byId("delete-image-button").disabled = !vm;
  if (activeVM?.id !== id) {
    byId("screen-placeholder").hidden = false;
    byId("screen-title").textContent = vm ? "Machine saved in OPFS" : "Your VM is saved";
    byId("screen-subtitle").textContent = vm ? "Start this machine to boot from its saved image and persistent disk." : "Create a VM to begin.";
    byId("display-status").textContent = vm ? "QEMU-WASM is ready" : "No machine selected";
  }
}

async function createMachine() {
  const image = byId("cached-image").value || selectedImage;
  if (!image) throw new StorageError("Choose an existing image or load an ISO, IMG, or ZIP first.");
  if (machines.length >= MAX_VMS) throw new StorageError(`You can create at most ${MAX_VMS} VMs.`);
  const ram = Number(ramSelector.value);
  if (!await confirmHighRam(ram)) return;
  const vm = await createVM({
    name: byId("vm-name").value,
    image,
    ram,
    diskSize: Number(diskSizeSelector.value),
    profile: vmProfile
  });
  machines = await listVMs(vmProfile);
  selectedId = vm.id;
  showManager();
  await refreshStorage();
}

function loadC2wBundle() {
  if (window.Stack?.Start) return Promise.resolve();
  if (!c2wBundlePromise) {
    c2wBundlePromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = new URL("./qemu/network/stack.js", import.meta.url).href;
      script.onload = () => window.Stack?.Start
        ? resolve()
        : reject(new Error("The c2w-net browser bundle loaded without its Stack API."));
      script.onerror = () => reject(new Error("Could not load the c2w-net browser stack from this Pages deployment."));
      document.head.append(script);
    }).catch((error) => {
      c2wBundlePromise = null;
      throw error;
    });
  }
  return c2wBundlePromise;
}

async function startC2wNetwork() {
  await loadC2wBundle();
  if (typeof DecompressionStream === "undefined") throw new Error("This browser does not support gzip decompression required by c2w-net.");
  if (typeof MessageChannel === "undefined") throw new Error("This browser does not support the c2w-net worker bridge.");
  const channel = new MessageChannel();
  window.__qemuNetworkPort = channel.port1;
  let stopStack;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { stopStack?.stop(); }
    finally {
      channel.port1.close();
      channel.port2.close();
      if (window.__qemuNetworkPort === channel.port1) delete window.__qemuNetworkPort;
    }
  };
  let timeout;
  try {
    const certificate = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("c2w-net did not initialize. Check browser WASM/WASI support and reload.")), 30000);
      stopStack = window.Stack.Start(
        "http://localhost:9999/",
        new URL("./qemu/network/stack-worker.js", import.meta.url).href,
        new URL("./qemu/network/c2w-net-proxy.wasm.gzip", import.meta.url).href,
        (value) => resolve(value instanceof Uint8Array ? value.slice() : new Uint8Array(value))
      );
    });
    return { port: channel.port2, certificate, stop };
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function stopMachine() {
  if (!activeVM) return;
  const vm = activeVM;
  activeVM = null;
  try {
    await qemuProcess?.stop();
  } finally {
    qemuProcess = null;
    activeNetworkStop?.();
    activeNetworkStop = null;
    renderMachineList();
    if (selectedId === vm.id) {
      byId("start-vm-button").disabled = false;
      byId("stop-vm-button").disabled = true;
      byId("reset-vm-button").disabled = true;
      byId("screen-placeholder").hidden = false;
      byId("screen-title").textContent = "Machine stopped";
      byId("screen-subtitle").textContent = "Your disk changes are saved in OPFS.";
      byId("display-status").textContent = "Stopped";
    }
  }
}

async function startMachine() {
  const vm = machines.find((item) => item.id === selectedId);
  if (!vm || startInProgress) return;
  if (!window.crossOriginIsolated) {
    byId("display-status").textContent = "Cross-origin isolation is required for QEMU-WASM. Reload over HTTPS.";
    return;
  }
  if (!supportsSharedMemory64()) {
    byId("display-status").textContent = "This QEMU build requires shared WebAssembly memory64, which this browser does not support.";
    return;
  }
  startInProgress = true;
  byId("start-vm-button").disabled = true;
  let network;
  try {
    if (activeVM) await stopMachine();
    byId("screen-placeholder").hidden = true;
    byId("display-status").textContent = "Starting actual QEMU-WASM…";
    byId("terminal-output").textContent = "";
    byId("terminal-panel").hidden = false;
    byId("display-status").textContent = "Starting c2w-net browser network stack…";
    network = await startC2wNetwork();
    const runtime = await import("./qemu-runtime.js");
    const process = await runtime.startQemu(vm, {
      networkPort: network.port,
      proxyCertificate: network.certificate,
      onOutput: (line) => {
        const terminal = byId("terminal-output");
        terminal.textContent = `${terminal.textContent}${line}`.slice(-30000);
        terminal.scrollTop = terminal.scrollHeight;
      },
      onStatus: (status) => { byId("display-status").textContent = status; },
      onError: (message) => { byId("display-status").textContent = `QEMU-WASM error: ${message}`; }
    });
    qemuProcess = process;
    activeNetworkStop = network.stop;
    network = null;
    activeVM = vm;
    renderMachineList();
    byId("start-vm-button").disabled = true;
    byId("stop-vm-button").disabled = false;
    byId("reset-vm-button").disabled = false;
    byId("display-status").textContent = `${vm.name} · QEMU-WASM running`;
  } catch (error) {
    network?.stop();
    byId("screen-placeholder").hidden = false;
    byId("screen-title").textContent = "QEMU-WASM could not start";
    byId("screen-subtitle").textContent = error.message;
    byId("display-status").textContent = "Runtime start failed";
  } finally {
    startInProgress = false;
    const selected = machines.find((item) => item.id === selectedId);
    byId("start-vm-button").disabled = !selected || activeVM?.id === selected.id;
    byId("stop-vm-button").disabled = !selected || activeVM?.id !== selected.id;
    byId("reset-vm-button").disabled = !selected || activeVM?.id !== selected.id;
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
    qemuProcess?.setCanvas?.(canvas);
  };
  try { await renderer.init(rendererMode); }
  catch (error) {
    byId("renderer-badge").textContent = "Renderer: unavailable";
    byId("renderer-badge").className = "badge warn";
    byId("display-status").textContent = error.message;
  }
}

async function refreshMachines() {
  machines = await listVMs(vmProfile);
  selectedId = machines.some((vm) => vm.id === selectedId) ? selectedId : machines[0]?.id || "";
  if (machines.length) showManager();
  else showSetup(false);
}

initIsolationBadge();
initRenderer();
Promise.all([refreshStorage(), refreshMachines()]).catch((error) => {
  byId("setup-runtime-status").textContent = error.message;
});
fetch("./qemu/qemu-system-x86_64.js", { method: "HEAD" }).then((response) => {
  byId("setup-runtime-status").textContent = response.ok
    ? "Actual QEMU-WASM x86_64 runtime is ready."
    : "Actual QEMU-WASM runtime is not built yet. Deploy the runtime build workflow first.";
}).catch(() => {
  byId("setup-runtime-status").textContent = "Actual QEMU-WASM runtime is not reachable.";
});

byId("cached-image").addEventListener("change", (event) => {
  selectedImage = event.target.value;
});
ramSelector.addEventListener("change", () => {
  byId("ram-choice-warning").hidden = Number(ramSelector.value) < 4096;
});
diskSizeSelector.addEventListener("change", (event) => {
  const gib = Number(event.target.value) / 1024 ** 3;
  byId("disk-size-label").textContent = `Persistent ${gib} GiB virtual disk`;
  byId("disk-size-description").textContent = `Sparse virtual capacity; actual OPFS usage grows with guest writes and is limited by this browser's storage quota.`;
});
byId("url-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (machines.length >= MAX_VMS) return setMessage(`Delete a VM before adding more than ${MAX_VMS}.`, "error");
  const url = byId("image-url").value.trim();
  if (!url) return;
  directDownload.hidden = true;
  try { await loadUrl(url); }
  catch (error) {
    resetProgress();
    setMessage(error.name === "AbortError" ? "Transfer cancelled; partial files were removed." : error.message, "error");
    if (error.cause instanceof TypeError || /CORS|Range|cross-origin/i.test(error.message)) {
      directDownload.href = url;
      directDownload.hidden = false;
    }
  } finally { transferController = null; }
});

async function handleFile(file) {
  if (!file) return;
  if (machines.length >= MAX_VMS) return setMessage(`Delete a VM before adding more than ${MAX_VMS}.`, "error");
  try { await loadFile(file); }
  catch (error) {
    resetProgress();
    setMessage(error.name === "AbortError" ? "Transfer cancelled; partial files were removed." : error.message, "error");
  } finally { transferController = null; }
}

byId("image-file").addEventListener("change", async (event) => {
  await handleFile(event.target.files?.[0]);
  event.target.value = "";
});
byId("drop-zone").addEventListener("dragover", (event) => {
  event.preventDefault();
  byId("drop-zone").classList.add("dragging");
});
byId("drop-zone").addEventListener("dragleave", () => byId("drop-zone").classList.remove("dragging"));
byId("drop-zone").addEventListener("drop", async (event) => {
  event.preventDefault();
  byId("drop-zone").classList.remove("dragging");
  await handleFile(event.dataTransfer.files?.[0]);
});
byId("cancel-load").addEventListener("click", () => transferController?.abort());

byId("create-vm-button").addEventListener("click", async () => {
  byId("create-vm-button").disabled = true;
  try { await createMachine(); }
  catch (error) { setMessage(error.message, "error"); }
  finally { byId("create-vm-button").disabled = false; }
});
byId("cancel-setup").addEventListener("click", showManager);
byId("new-vm-button").addEventListener("click", () => showSetup(true));
byId("start-vm-button").addEventListener("click", startMachine);
byId("stop-vm-button").addEventListener("click", stopMachine);
byId("reset-vm-button").addEventListener("click", async () => {
  const id = selectedId;
  await stopMachine();
  selectedId = id;
  await startMachine();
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
  } catch (error) { byId("display-status").textContent = error.message; }
});

byId("delete-vm-button").addEventListener("click", async () => {
  const vm = machines.find((item) => item.id === selectedId);
  if (!vm || !confirm(`Delete “${vm.name}” and its virtual disk? The cached ISO/IMG will remain.`)) return;
  try {
    if (activeVM?.id === vm.id) await stopMachine();
    await deleteVM(vm.id, vmProfile);
    machines = await listVMs(vmProfile);
    selectedId = machines[0]?.id || "";
    if (machines.length) showManager();
    else showSetup(false);
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});
byId("export-button").addEventListener("click", async () => {
  const vm = machines.find((item) => item.id === selectedId);
  if (!vm) return;
  try {
    if (activeVM?.id === vm.id) {
      byId("storage-message").textContent = "Stop the VM before exporting its disk.";
      return;
    }
    await exportFile(vm.disk);
  } catch (error) {
    if (error.name !== "AbortError") byId("storage-message").textContent = error.message;
  }
});
byId("delete-image-button").addEventListener("click", async () => {
  const vm = machines.find((item) => item.id === selectedId);
  if (!vm) return;
  const references = machines.filter((item) => item.image === vm.image);
  if (references.length) {
    byId("storage-message").textContent = `This image is used by ${references.map((item) => item.name).join(", ")}. Delete those VM records first.`;
    return;
  }
  if (!confirm(`Delete cached image “${vm.image}”?`)) return;
  try {
    await removeFile(vm.image);
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});
byId("clear-opfs-button").addEventListener("click", async () => {
  if (!confirm("Permanently delete every cached image, VM record, and disk in this site's OPFS?")) return;
  try {
    await stopMachine();
    await clearStorage();
    machines = [];
    selectedId = "";
    showSetup(false);
    await refreshStorage();
  } catch (error) { byId("storage-message").textContent = error.message; }
});
byId("terminal-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = byId("terminal-input");
  if (input.value) qemuProcess?.sendInput?.(`${input.value}\n`);
  input.value = "";
});

window.addEventListener("beforeunload", () => {
  transferController?.abort();
  qemuProcess?.stop?.();
  activeNetworkStop?.();
});
