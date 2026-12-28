export function startQemu(vm, callbacks) {
  if (typeof SharedArrayBuffer === "undefined") throw new Error("SharedArrayBuffer is required for the QEMU serial console.");
  if (!(callbacks.networkPort instanceof MessagePort)) throw new Error("The c2w-net browser bridge is not running.");
  const worker = new Worker(new URL("./qemu-runtime-worker.js", import.meta.url), { type: "module" });
  const inputBuffer = new SharedArrayBuffer(1024 * 1024);
  const inputControl = new Int32Array(inputBuffer, 0, 2);
  const inputBytes = new Uint8Array(inputBuffer, 8);
  let started;
  let settled = false;
  const ready = new Promise((resolve, reject) => {
    started = {
      resolve() { settled = true; resolve(); },
      reject(error) { settled = true; reject(error); }
    };
  });
  worker.addEventListener("message", ({ data }) => {
    if (data.type === "ready") started.resolve();
    else if (data.type === "output") callbacks.onOutput?.(data.text);
    else if (data.type === "status") callbacks.onStatus?.(data.text);
    else if (data.type === "error") {
      if (!settled) started.reject(new Error(data.text));
      else callbacks.onError?.(data.text);
    }
  });
  worker.addEventListener("error", (event) => {
    if (!settled) started.reject(new Error(event.message || "QEMU-WASM worker failed to load."));
    else callbacks.onError?.(event.message || "QEMU-WASM worker failed.");
  }, { once: true });
  worker.postMessage({
    type: "start",
    vm,
    inputBuffer,
    networkPort: callbacks.networkPort,
    proxyCertificate: callbacks.proxyCertificate
  }, [callbacks.networkPort]);
  return ready.then(() => ({
    id: vm.id,
    stop() {
      worker.terminate();
    },
    sendInput(text) {
      const bytes = new TextEncoder().encode(text);
      for (const byte of bytes) {
        const head = Atomics.load(inputControl, 0);
        const tail = Atomics.load(inputControl, 1);
        const next = (head + 1) % inputBytes.length;
        if (next === tail) break;
        inputBytes[head] = byte;
        Atomics.store(inputControl, 0, next);
      }
      Atomics.notify(inputControl, 1);
    }
  })).catch((error) => {
    worker.terminate();
    throw error;
  });
}
