const ZIP_MODULE = "https://cdn.jsdelivr.net/npm/@zip.js/zip.js@2.7.57/+esm";
const IMAGE_EXTENSION = /\.(?:iso|img)$/i;
const validInputExtension = /\.(?:iso|img|zip)$/i;
const VM_MANIFEST = "qemu-vms.json";
export const MAX_VMS = 10;
export const LEGACY_DISK_SIZE = 32 * 1024 ** 3;
export const DEFAULT_DISK_SIZE = 64 * 1024 ** 3;
export const DISK_SIZES = [DEFAULT_DISK_SIZE, 128 * 1024 ** 3];
export const RAM_SIZES = [256, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 10240, 12288];
export const DEFAULT_VM_PROFILE = Object.freeze({ manifest: VM_MANIFEST, max: MAX_VMS });
export const URL_IMPORTER_VM_PROFILE = Object.freeze({ manifest: "qemu-url-vms.json", max: 25 });
const VM_PROFILES = new Set([DEFAULT_VM_PROFILE, URL_IMPORTER_VM_PROFILE]);
let zipModule;
let vmMutation = Promise.resolve();

export class StorageError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "StorageError";
  }
}

export function safeName(value) {
  return String(value).normalize("NFKC").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 110) || "image";
}

export function extensionOf(value) {
  try {
    const url = new URL(value, location.href);
    return url.pathname.match(/\.(iso|img|zip)$/i)?.[1]?.toLowerCase() || "";
  } catch {
    return String(value).split(/[?#]/, 1)[0].match(/\.(iso|img|zip)$/i)?.[1]?.toLowerCase() || "";
  }
}

export async function estimateStorage() {
  if (!navigator.storage?.estimate) throw new StorageError("This browser does not expose storage quota information.");
  return navigator.storage.estimate();
}

export async function checkCapacity(bytes, label = "file") {
  const { quota = 0, usage = 0 } = await estimateStorage();
  const available = Math.max(0, quota - usage);
  if (Number.isFinite(bytes) && bytes > available) {
    throw new StorageError(`Not enough browser storage for ${label}. The file needs ${formatBytes(bytes)}, but only ${formatBytes(available)} is available (quota ${formatBytes(quota)}; used ${formatBytes(usage)}). Free space or choose a smaller image.`);
  }
  return { quota, usage, available };
}

async function unusedFileName(root, requestedName) {
  const cleanName = safeName(requestedName);
  const dot = cleanName.lastIndexOf(".");
  const stem = dot > 0 ? cleanName.slice(0, dot) : cleanName;
  const extension = dot > 0 ? cleanName.slice(dot) : "";
  let candidate = cleanName;
  let suffix = 2;
  while (true) {
    try {
      await root.getFileHandle(candidate);
      candidate = `${stem}-${suffix++}${extension}`;
    } catch (error) {
      if (error.name === "NotFoundError") return candidate;
      throw error;
    }
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "Unknown";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

async function rootDirectory() {
  if (!navigator.storage?.getDirectory) throw new StorageError("OPFS is unavailable. Use a current Chromium or Firefox browser over HTTPS.");
  return navigator.storage.getDirectory();
}

async function requestPersistence() {
  if (!navigator.storage?.persist) return false;
  return navigator.storage.persist();
}

async function getZip() {
  if (!zipModule) {
    zipModule = import(ZIP_MODULE).then((module) => {
      if (!module.BlobReader || !module.ZipReader || !module.WritableWriter) {
        throw new StorageError("The Zip64 streaming library did not load correctly.");
      }
      return module;
    }).catch((error) => {
      zipModule = undefined;
      if (error instanceof StorageError) throw error;
      throw new StorageError("Could not load @zip.js/zip.js from jsDelivr. Check network access and try again; ZIP extraction requires this library.", { cause: error });
    });
  }
  return zipModule;
}

function report(options, detail) {
  options.onProgress?.(detail);
}

function requireVMProfile(profile) {
  if (!VM_PROFILES.has(profile)) throw new StorageError("The VM storage profile is invalid.");
  return profile;
}

export async function listVMs(profile = DEFAULT_VM_PROFILE) {
  requireVMProfile(profile);
  const root = await rootDirectory();
  let handle;
  try {
    handle = await root.getFileHandle(profile.manifest);
  } catch (error) {
    if (error.name === "NotFoundError") return [];
    throw error;
  }
  const file = await handle.getFile();
  if (file.size > 1024 * 1024) throw new StorageError("The VM registry is unexpectedly large and cannot be safely read.");
  const value = JSON.parse(await file.text());
  if (!Array.isArray(value) || value.length > profile.max || value.some((vm) =>
    typeof vm.id !== "string" || !/^[a-f0-9-]{36}$/i.test(vm.id) ||
    typeof vm.name !== "string" || !vm.name.trim() || vm.name.length > 60 ||
    typeof vm.image !== "string" || safeName(vm.image) !== vm.image || !IMAGE_EXTENSION.test(vm.image) ||
    vm.disk !== `disk-${vm.id}.img` ||
    !RAM_SIZES.includes(vm.ram) ||
    (vm.diskSize !== undefined && ![LEGACY_DISK_SIZE, ...DISK_SIZES].includes(vm.diskSize))
  )) {
    throw new StorageError("The saved VM registry is invalid. The cached images and disks have not been changed.");
  }
  return value.map((vm) => ({ ...vm, diskSize: vm.diskSize ?? LEGACY_DISK_SIZE }));
}

async function saveVMs(vms, profile = DEFAULT_VM_PROFILE) {
  requireVMProfile(profile);
  const root = await rootDirectory();
  const payload = JSON.stringify(vms);
  await checkCapacity(new TextEncoder().encode(payload).byteLength, VM_MANIFEST);
  await requestPersistence();
  const handle = await root.getFileHandle(profile.manifest, { create: true });
  let writable;
  try {
    writable = await handle.createWritable({ keepExistingData: false });
    await writable.write(payload);
    await writable.close();
  } catch (error) {
    try { await writable?.abort(); } catch {}
    if (error?.name === "QuotaExceededError") {
      throw new StorageError("Browser storage is full; the VM registry could not be updated.", { cause: error });
    }
    throw error;
  }
}

function serializeVMMutation(operation) {
  const result = vmMutation.then(operation, operation);
  vmMutation = result.catch(() => {});
  return result;
}

export async function createVM({ name, image, ram = 512, diskSize = DEFAULT_DISK_SIZE, profile = DEFAULT_VM_PROFILE }) {
  requireVMProfile(profile);
  return serializeVMMutation(async () => {
    const cleanName = String(name || "").trim().slice(0, 60);
    if (!cleanName) throw new StorageError("Enter a name for this VM.");
    if (!IMAGE_EXTENSION.test(image || "")) throw new StorageError("Choose a cached .iso or .img image first.");
    if (!RAM_SIZES.includes(ram)) throw new StorageError("Choose a supported guest RAM size.");
    if (!DISK_SIZES.includes(diskSize)) throw new StorageError("Choose a supported virtual disk size.");
    const root = await rootDirectory();
    const imageName = safeName(image);
    await root.getFileHandle(imageName);
    const vms = await listVMs(profile);
    if (vms.length >= profile.max) throw new StorageError(`You can create at most ${profile.max} VMs.`);
    const id = crypto.randomUUID();
    const vm = {
      id,
      name: cleanName,
      image: imageName,
      disk: `disk-${id}.img`,
      diskSize,
      ram,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const disk = await openDisk(id);
    await disk.close();
    try {
      await saveVMs([...vms, vm], profile);
    } catch (error) {
      try { await removeFile(vm.disk); } catch (cleanupError) {
        console.warn("Could not remove the new VM disk after registry failure:", cleanupError);
      }
      throw error;
    }
    return vm;
  });
}

export async function deleteVM(id, profile = DEFAULT_VM_PROFILE) {
  requireVMProfile(profile);
  return serializeVMMutation(async () => {
    const vms = await listVMs(profile);
    const target = vms.find((vm) => vm.id === id);
    if (!target) throw new StorageError("That VM no longer exists.");
    await saveVMs(vms.filter((vm) => vm.id !== id), profile);
    try {
      await removeFile(target.disk);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    return target;
  });
}

export async function writeStream(name, readable, options = {}) {
  const fileSize = Number.isFinite(options.size) ? options.size : undefined;
  await checkCapacity(fileSize, name);
  await requestPersistence();
  const root = await rootDirectory();
  const cleanName = await unusedFileName(root, name);
  const handle = await root.getFileHandle(cleanName, { create: true });
  let writable;
  let reader;
  let written = 0;
  const started = performance.now();
  try {
    writable = await handle.createWritable({ keepExistingData: false });
    reader = readable.getReader();
    while (true) {
      if (options.signal?.aborted) throw new DOMException("Operation cancelled.", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      written += value.byteLength;
      report(options, {
        phase: "write",
        name: cleanName,
        loaded: written,
        total: fileSize || options.total || 0,
        elapsed: (performance.now() - started) / 1000
      });
    }
    await writable.close();
    return { name: cleanName, size: written };
  } catch (error) {
    try { await reader?.cancel(error); } catch {}
    try { await writable?.abort(); } catch {}
    try { await root.removeEntry(cleanName); } catch (cleanupError) {
      if (cleanupError.name !== "NotFoundError") console.warn("Could not remove partial OPFS file:", cleanupError);
    }
    if (error?.name === "QuotaExceededError") {
      throw new StorageError(`Browser storage ran out of space while writing ${cleanName}. The partial file was removed; free OPFS space and retry.`, { cause: error });
    }
    throw error;
  }
}

export async function saveLocalFile(file, options = {}) {
  const extension = extensionOf(file.name);
  if (!validInputExtension.test(file.name)) throw new StorageError("Choose an .iso, .img, or .zip file.");
  const contentType = file.type?.toLowerCase();
  if (contentType && (contentType.startsWith("text/") || contentType === "application/pdf" || contentType === "application/json" || contentType.startsWith("image/"))) {
    throw new StorageError(`The selected file reports an incompatible Content-Type (${contentType}). Choose a raw .iso, .img, or .zip file.`);
  }
  if (extension === "zip") return extractZip(file, { ...options, local: true });
  return writeStream(file.name, file.stream(), { ...options, size: file.size });
}

export async function downloadImage(url, options = {}) {
  const extension = extensionOf(url);
  if (!extension) throw new StorageError("The URL must end in .iso, .img, or .zip.");
  if (extension === "zip") {
    await checkCapacity(undefined, new URL(url).pathname.split("/").pop() || "ZIP image");
    return extractZip(url, { ...options, local: false });
  }
  await checkCapacity(undefined, new URL(url).pathname.split("/").pop() || "image");
  let response;
  try {
    response = await fetch(url, { mode: "cors", signal: options.signal });
  } catch (error) {
    if (error instanceof TypeError || error.name === "TypeError") {
      throw new StorageError("The server blocked this cross-origin request (CORS). Use the direct download link below to save the image, then choose or drop the local file.", { cause: error });
    }
    throw error;
  }
  if (!response.ok || !response.body) {
    throw new StorageError(`The server could not provide the image (${response.status || "network error"}). Check the URL, or use its direct download link to save the file locally.`);
  }
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const validTypes = new Set(["application/octet-stream", "application/x-iso9660-image", "application/x-cd-image", "application/iso9660-image", "application/x-raw-disk-image"]);
  const incompatibleTypes = new Set(["application/pdf", "application/json", "application/zip", "application/x-zip-compressed"]);
  if (contentType && !validTypes.has(contentType) && (!contentType.startsWith("application/") || incompatibleTypes.has(contentType))) {
    await response.body.cancel();
    throw new StorageError(`The server returned an unexpected Content-Type (${contentType}). Check that the URL points directly to an image.`);
  }
  const total = Number(response.headers.get("content-length")) || undefined;
  if (total) await checkCapacity(total, new URL(url).pathname.split("/").pop() || "image");
  const name = safeName(decodeURIComponent(new URL(url).pathname.split("/").pop() || `image.${extension}`));
  return writeStream(name, response.body, { ...options, size: total, total });
}

async function extractZip(source, options) {
  const zip = await getZip();
  const remoteName = typeof source === "string" ? source : source.name;
  let reader;
  let zipReader;
  const outputFiles = [];
  try {
    if (options.local) {
      reader = new zip.BlobReader(source);
    } else {
      if (zip.HttpRangeReader) reader = new zip.HttpRangeReader(source, { forceRangeRequests: true });
      else if (zip.HttpReader) reader = new zip.HttpReader(source, { forceRangeRequests: true });
      else throw new StorageError("This Zip64 library build does not provide HTTP range reading.");
    }
    zipReader = new zip.ZipReader(reader);
    const entries = await zipReader.getEntries();
    const images = entries.filter((entry) => !entry.directory && IMAGE_EXTENSION.test(entry.filename));
    if (!images.length) throw new StorageError("This ZIP contains no .iso or .img entry.");
    for (const entry of images) {
      if (options.signal?.aborted) throw new DOMException("Operation cancelled.", "AbortError");
      const outputName = safeName(entry.filename.split("/").pop());
      await checkCapacity(entry.uncompressedSize, outputName);
      await requestPersistence();
      const root = await rootDirectory();
      const uniqueOutputName = await unusedFileName(root, outputName);
      const handle = await root.getFileHandle(uniqueOutputName, { create: true });
      let writable;
      try {
        writable = await handle.createWritable({ keepExistingData: false });
        await entry.getData(new zip.WritableWriter(writable), {
          signal: options.signal,
          onprogress: (loaded, total) => report(options, {
            phase: "extract",
            name: uniqueOutputName,
            loaded,
            total: total || entry.uncompressedSize,
            elapsed: 0
          })
        });
        outputFiles.push({ name: uniqueOutputName, size: entry.uncompressedSize });
      } catch (error) {
        try { await writable?.abort(); } catch {}
        try { await root.removeEntry(uniqueOutputName); } catch {}
        if (error?.name === "QuotaExceededError") {
          throw new StorageError(`Not enough OPFS space to extract ${uniqueOutputName}; the partial file was removed.`, { cause: error });
        }
        throw error;
      }
    }
    return { files: outputFiles, name: remoteName };
  } catch (error) {
    if (!options.local && !(error instanceof StorageError)) {
      throw new StorageError(`Could not read the remote ZIP using CORS and HTTP range requests${error?.message ? `: ${error.message}` : ""}. Download the archive using the direct link, then select the local ZIP file.`, { cause: error });
    }
    throw error;
  } finally {
    try { await zipReader?.close(); } catch (error) { console.warn("Could not close ZIP reader:", error); }
  }
}

export async function listFiles() {
  const root = await rootDirectory();
  const files = [];
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== "file") continue;
    const file = await handle.getFile();
    files.push({ name, size: file.size, modified: file.lastModified });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export async function removeFile(name) {
  const root = await rootDirectory();
  await root.removeEntry(safeName(name));
}

export async function clearStorage() {
  const root = await rootDirectory();
  for await (const [name] of root.entries()) await root.removeEntry(name, { recursive: true });
}

export async function exportFile(name) {
  const root = await rootDirectory();
  const handle = await root.getFileHandle(safeName(name));
  const file = await handle.getFile();
  if (!window.showSaveFilePicker) {
    throw new StorageError("Streaming export requires a browser with the Save File picker API (Chrome or Edge). The disk remains safely stored in OPFS.");
  }
  const destination = await window.showSaveFilePicker({ suggestedName: name });
  const writable = await destination.createWritable();
  try {
    await file.stream().pipeTo(writable);
  } catch (error) {
    try { await writable.abort(); } catch {}
    throw error;
  }
}

export class DiskSession {
  constructor(worker, id, name) {
    this.worker = worker;
    this.id = id;
    this.name = name;
    this.sequence = 0;
    this.pending = new Map();
    this.closed = false;
    worker.addEventListener("message", (event) => {
      const result = event.data;
      const pending = this.pending.get(result.id);
      if (!pending) return;
      this.pending.delete(result.id);
      result.ok ? pending.resolve(result) : pending.reject(new StorageError(result.error || "Disk operation failed."));
    });
  }
  request(op, fields = {}, transfer = []) {
    if (this.closed) return Promise.reject(new StorageError("Disk session is closed."));
    const requestId = `${this.id}:${this.sequence++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.worker.postMessage({ id: requestId, handleId: this.id, op, ...fields }, transfer);
    });
  }
  read(at, length) {
    if (!Number.isSafeInteger(at) || at < 0) throw new RangeError("Disk offsets must be non-negative safe integers.");
    if (!Number.isSafeInteger(length) || length < 0 || length > 16 * 1024 * 1024) throw new RangeError("Disk reads must be at most 16 MiB.");
    return this.request("read", { at, length }).then((result) => new Uint8Array(result.buffer, 0, result.bytesRead));
  }
  write(at, bytes) {
    if (!Number.isSafeInteger(at) || at < 0) throw new RangeError("Disk offsets must be non-negative safe integers.");
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 16 * 1024 * 1024) throw new TypeError("Disk writes must be Uint8Array chunks no larger than 16 MiB.");
    const buffer = bytes.slice().buffer;
    return this.request("write", { at, buffer }, [buffer]).then((result) => result.bytesWritten);
  }
  flush() { return this.request("flush"); }
  async close() {
    if (this.closed) return;
    await this.request("close");
    this.closed = true;
    this.worker.terminate();
  }
}

export async function openDisk(osId, size = 0) {
  if (typeof Worker === "undefined") throw new StorageError("This browser does not support dedicated workers for synchronous OPFS disk access.");
  await requestPersistence();
  const name = `disk-${safeName(osId)}.img`;
  await checkCapacity(size, name);
  const worker = new Worker(new URL("./disk-worker.js", import.meta.url));
  const session = new DiskSession(worker, crypto.randomUUID(), name);
  try {
    await session.request("open", { name, size });
    return session;
  } catch (error) {
    worker.terminate();
    throw error;
  }
}

export async function persistenceStatus() {
  const persisted = await navigator.storage?.persisted?.();
  return persisted ? "persistent" : "best-effort";
}
