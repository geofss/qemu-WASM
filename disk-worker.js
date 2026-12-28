const handles = new Map();

self.addEventListener("message", async ({ data }) => {
  const { id, op } = data;
  try {
    if (op === "open") {
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle(data.name, { create: true });
      const access = await file.createSyncAccessHandle();
      if (data.size && access.getSize() < data.size) access.truncate(data.size);
      handles.set(data.handleId, access);
      self.postMessage({ id, ok: true, size: access.getSize() });
    } else {
      const access = handles.get(data.handleId);
      if (!access) throw new Error("Disk handle is not open.");
      if (op === "read") {
        const buffer = new ArrayBuffer(data.length);
        const read = access.read(new Uint8Array(buffer), { at: data.at });
        self.postMessage({ id, ok: true, buffer, bytesRead: read }, [buffer]);
      } else if (op === "write") {
        const written = access.write(new Uint8Array(data.buffer), { at: data.at });
        self.postMessage({ id, ok: true, bytesWritten: written });
      } else if (op === "flush") {
        access.flush();
        self.postMessage({ id, ok: true });
      } else if (op === "close") {
        access.flush();
        access.close();
        handles.delete(data.handleId);
        self.postMessage({ id, ok: true });
      }
    }
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message || String(error), name: error?.name });
  }
});
