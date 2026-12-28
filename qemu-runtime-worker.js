const c2wSocketUrl = "http://localhost:9999/";

self.addEventListener("message", ({ data }) => {
  if (data.type === "start") start(data).catch((error) => {
    self.postMessage({ type: "error", text: error.message || String(error) });
  });
});

function createOpfsFileSystem(FS, files) {
  const fileMode = 0x8000 | 0o666;
  const directoryMode = 0x4000 | 0o555;
  const root = FS.createNode(null, "/", directoryMode, 0);
  root.node_ops = {
    lookup(parent, name) {
      const file = files.get(name);
      if (!file) throw new FS.ErrnoError(44);
      const node = FS.createNode(parent, name, file.readOnly ? (0x8000 | 0o444) : fileMode, 0);
      node.opfsFile = file;
      node.node_ops = {
        getattr(current) {
          const now = new Date();
          const size = current.opfsFile.virtualSize ?? current.opfsFile.access.getSize();
          return {
            dev: 1, ino: 1, mode: current.mode, nlink: 1, uid: 0, gid: 0, rdev: 0,
            size, atime: now, mtime: now, ctime: now, blksize: 4096,
            blocks: Math.ceil(current.opfsFile.access.getSize() / 512)
          };
        },
        setattr(current, attributes) {
          if (attributes.size === undefined) return;
          if (current.opfsFile.readOnly) throw new FS.ErrnoError(13);
          if (current.opfsFile.virtualSize !== undefined) {
            if (attributes.size > current.opfsFile.virtualSize) throw new FS.ErrnoError(28);
            if (attributes.size < current.opfsFile.access.getSize()) current.opfsFile.access.truncate(attributes.size);
            return;
          }
          current.opfsFile.access.truncate(attributes.size);
        }
      };
      node.stream_ops = {
        read(stream, buffer, offset, length, position) {
          const file = stream.node.opfsFile;
          const target = buffer.subarray(offset, offset + length);
          const at = position ?? stream.position;
          if (file.virtualSize === undefined) {
            return file.access.read(target, { at });
          }
          const bytesAvailable = Math.min(length, Math.max(0, file.virtualSize - at));
          if (!bytesAvailable) return 0;
          const bytesRead = file.access.read(target.subarray(0, bytesAvailable), { at });
          if (bytesRead < bytesAvailable) target.fill(0, bytesRead, bytesAvailable);
          return bytesAvailable;
        },
        write(stream, buffer, offset, length, position) {
          const file = stream.node.opfsFile;
          if (file.readOnly) throw new FS.ErrnoError(13);
          const at = position ?? stream.position;
          if (file.virtualSize !== undefined && at + length > file.virtualSize) throw new FS.ErrnoError(28);
          try {
            return file.access.write(buffer.subarray(offset, offset + length), { at });
          } catch (error) {
            if (error?.name === "QuotaExceededError") {
              self.postMessage({ type: "error", text: "OPFS is full; the guest disk write failed. Free browser storage before continuing." });
              throw new FS.ErrnoError(28);
            }
            throw error;
          }
        },
        llseek(stream, offset, whence) {
          let position = offset;
          if (whence === 1) position += stream.position;
          else if (whence === 2) position += stream.node.opfsFile.virtualSize ?? stream.node.opfsFile.access.getSize();
          if (!Number.isSafeInteger(position) || position < 0) throw new FS.ErrnoError(22);
          return position;
        },
        allocate(stream, offset, length) {
          if (stream.node.opfsFile.readOnly) throw new FS.ErrnoError(13);
          if (offset + length > stream.node.opfsFile.virtualSize) throw new FS.ErrnoError(28);
        },
        flush(stream) {
          stream.node.opfsFile.access.flush();
        },
        close(stream) {
          if (!stream.node.opfsFile.readOnly) stream.node.opfsFile.access.flush();
        }
      };
      return node;
    },
    getattr() {
      const now = new Date();
      return { dev: 1, ino: 1, mode: directoryMode, nlink: 2, uid: 0, gid: 0, rdev: 0, size: 4096, atime: now, mtime: now, ctime: now, blksize: 4096, blocks: 1 };
    },
    readdir() { return [".", "..", ...files.keys()]; }
  };
  return root;
}

async function openFile(root, name, create = false) {
  const handle = await root.getFileHandle(name, { create });
  return { handle, access: await handle.createSyncAccessHandle() };
}

async function loadBios() {
  const names = ["bios-256k.bin", "vgabios-stdvga.bin", "kvmvapic.bin", "linuxboot_dma.bin", "efi-virtio.rom"];
  const files = [];
  for (const name of names) {
    const response = await fetch(new URL(`./qemu/bios/${name}`, self.location.href));
    if (!response.ok) throw new Error(`QEMU BIOS component ${name} is missing.`);
    files.push([name, new Uint8Array(await response.arrayBuffer())]);
  }
  return files;
}

function makeArguments(vm) {
  const args = [
    "-nographic", "-machine", "pc", "-accel", "tcg,tb-size=500", "-m", `${vm.ram}M`,
    "-cpu", "qemu64", "-L", "/pack"
  ];
  if (/\.iso$/i.test(vm.image)) {
    args.push("-drive", `file=/opfs/${vm.image},media=cdrom,if=ide,readonly=on`);
    args.push("-drive", `file=/opfs/${vm.disk},format=raw,if=virtio`);
    args.push("-boot", "order=d");
  } else {
    args.push("-drive", `file=/opfs/${vm.image},format=raw,if=virtio,readonly=on`);
    args.push("-drive", `file=/opfs/${vm.disk},format=raw,if=ide`);
    args.push("-boot", "order=c");
  }
  args.push(
    "-virtfs", "local,path=/.wasmenv,mount_tag=wasm0,security_model=passthrough,id=wasm0",
    "-netdev", "socket,id=vmnic,connect=localhost:8888",
    "-device", "virtio-net-pci,netdev=vmnic"
  );
  return args;
}

function installC2wWebSocket(networkPort) {
  let nextSocketId = 0;
  class C2wWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      this.url = String(url);
      this.protocol = Array.isArray(protocols) ? protocols[0] || "" : protocols || "";
      this.extensions = "";
      this.binaryType = "arraybuffer";
      this.bufferedAmount = 0;
      this.readyState = C2wWebSocket.CONNECTING;
      this.socketId = ++nextSocketId;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.portListener = ({ data }) => {
        if (data.socketId !== this.socketId) return;
        if (data.type === "open") {
          this.readyState = C2wWebSocket.OPEN;
          this.dispatch(new Event("open"));
        } else if (data.type === "message") {
          this.dispatch(new MessageEvent("message", { data: data.data }));
        } else if (data.type === "error") {
          this.dispatch(new ErrorEvent("error", { message: data.text }));
        } else if (data.type === "close") {
          this.readyState = C2wWebSocket.CLOSED;
          this.dispatch(new CloseEvent("close", { wasClean: true }));
          networkPort.removeEventListener("message", this.portListener);
        }
      };
      networkPort.addEventListener("message", this.portListener);
      networkPort.postMessage({ type: "connect", socketId: this.socketId, url: this.url });
    }

    dispatch(event) {
      this[`on${event.type}`]?.call(this, event);
      super.dispatchEvent(event);
    }

    send(value) {
      if (this.readyState !== C2wWebSocket.OPEN) throw new DOMException("WebSocket is not open.", "InvalidStateError");
      if (typeof value === "string") {
        const data = new TextEncoder().encode(value).buffer;
        networkPort.postMessage({ type: "send", socketId: this.socketId, data }, [data]);
      } else if (value instanceof ArrayBuffer) {
        const data = value.slice(0);
        networkPort.postMessage({ type: "send", socketId: this.socketId, data }, [data]);
      } else if (ArrayBuffer.isView(value)) {
        const data = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        networkPort.postMessage({ type: "send", socketId: this.socketId, data }, [data]);
      } else if (value instanceof Blob) {
        value.arrayBuffer().then((data) => networkPort.postMessage({ type: "send", socketId: this.socketId, data }, [data]));
      } else {
        throw new TypeError("Unsupported c2w-net WebSocket message type.");
      }
    }

    close(code = 1000, reason = "") {
      if (this.readyState >= C2wWebSocket.CLOSING) return;
      this.readyState = C2wWebSocket.CLOSING;
      networkPort.postMessage({ type: "close", socketId: this.socketId, code, reason });
    }
  }
  C2wWebSocket.CONNECTING = 0;
  C2wWebSocket.OPEN = 1;
  C2wWebSocket.CLOSING = 2;
  C2wWebSocket.CLOSED = 3;
  Object.assign(C2wWebSocket.prototype, {
    CONNECTING: C2wWebSocket.CONNECTING,
    OPEN: C2wWebSocket.OPEN,
    CLOSING: C2wWebSocket.CLOSING,
    CLOSED: C2wWebSocket.CLOSED
  });
  globalThis.WebSocket = C2wWebSocket;
  networkPort.start();
}

async function start({ vm, inputBuffer, networkPort, proxyCertificate }) {
  if (!crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
    throw new Error("QEMU-WASM needs cross-origin isolation and SharedArrayBuffer. Reload this site over HTTPS.");
  }
  if (!networkPort || !(proxyCertificate instanceof Uint8Array)) throw new Error("The c2w-net proxy did not provide its guest certificate.");
  const directory = await navigator.storage.getDirectory();
  const image = await openFile(directory, vm.image);
  const disk = await openFile(directory, vm.disk, true);
  disk.virtualSize = vm.diskSize;
  const bios = await loadBios();
  const qemuUrl = new URL("./qemu/qemu-system-x86_64.js", self.location.href);
  installC2wWebSocket(networkPort);
  const factoryModule = await import(qemuUrl.href);
  const inputControl = new Int32Array(inputBuffer, 0, 2);
  const inputBytes = new Uint8Array(inputBuffer, 8);
  const moduleConfig = {
    arguments: makeArguments(vm),
    noInitialRun: true,
    noExitRuntime: true,
    mainScriptUrlOrBlob: qemuUrl.href,
    locateFile(path) { return new URL(`./qemu/${path}`, self.location.href).href; },
    websocket: { url: c2wSocketUrl },
    print(text) { self.postMessage({ type: "output", text: `${text}\n` }); },
    printErr(text) { self.postMessage({ type: "output", text: `${text}\n` }); },
    stdin() {
      while (Atomics.load(inputControl, 0) === Atomics.load(inputControl, 1)) {
        const tail = Atomics.load(inputControl, 1);
        Atomics.wait(inputControl, 1, tail);
      }
      const tail = Atomics.load(inputControl, 1);
      const value = inputBytes[tail];
      Atomics.store(inputControl, 1, (tail + 1) % inputBytes.length);
      return value;
    },
    preRun: [({ FS }) => {
      FS.mkdir("/pack");
      for (const [name, bytes] of bios) FS.writeFile(`/pack/${name}`, bytes);
      FS.mkdir("/.wasmenv");
      FS.writeFile("/.wasmenv/proxy.crt", proxyCertificate);
      FS.mkdir("/opfs");
      FS.mount({
        mount() { return createOpfsFileSystem(FS, new Map([[vm.image, { access: image.access, readOnly: true }], [vm.disk, { access: disk.access, readOnly: false }]])); }
      }, {}, "/opfs");
    }],
    onAbort(reason) { self.postMessage({ type: "error", text: `QEMU-WASM aborted: ${reason}` }); }
  };
  self.postMessage({ type: "status", text: "c2w-net is ready; the proxy certificate is shared with the guest on 9p tag wasm0." });
  const qemu = await factoryModule.default(moduleConfig);
  self.postMessage({ type: "ready" });
  self.postMessage({
    type: "status",
    text: "QEMU-WASM started in serial-console mode. Configure the guest HTTP(S) proxy at 192.168.127.253:80 and trust the certificate from 9p tag wasm0; browser CORS rules apply."
  });
  try {
    qemu.callMain(moduleConfig.arguments);
    self.postMessage({ type: "status", text: "QEMU-WASM stopped." });
  } catch (error) {
    if (error?.name !== "ExitStatus") self.postMessage({ type: "error", text: error.message || String(error) });
  }
}
