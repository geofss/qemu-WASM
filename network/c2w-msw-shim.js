let connectionHandler;

export const ws = {
  link() {
    return {
      addEventListener(type, listener) {
        if (type === "connection") connectionHandler = listener;
      }
    };
  }
};

export function setupWorker() {
  let port;
  let portListener;
  let client;

  return {
    start() {
      port = window.__qemuNetworkPort;
      if (!port || !connectionHandler) throw new Error("The c2w-net socket bridge was not initialized.");
      portListener = ({ data }) => {
        if (data.type === "connect") {
          if (client) {
            port.postMessage({ type: "error", socketId: data.socketId, text: "c2w-net accepts one QEMU socket at a time." });
            return;
          }
          const listeners = new Map();
          client = {
            addEventListener(type, listener) { listeners.set(type, listener); },
            send(value) {
              const buffer = value instanceof ArrayBuffer
                ? value.slice(0)
                : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
              port.postMessage({ type: "message", socketId: data.socketId, data: buffer }, [buffer]);
            },
            close() {
              port.postMessage({ type: "close", socketId: data.socketId });
            }
          };
          client.receive = (buffer) => listeners.get("message")?.({ data: buffer });
          connectionHandler({ client });
          port.postMessage({ type: "open", socketId: data.socketId });
        } else if (data.type === "send" && client) {
          client.receive(data.data);
        } else if (data.type === "close" && client) {
          port.postMessage({ type: "close", socketId: data.socketId });
          client = null;
        }
      };
      port.addEventListener("message", portListener);
      port.start();
    },
    stop() {
      if (port && portListener) port.removeEventListener("message", portListener);
      client?.close();
      client = null;
    }
  };
}
