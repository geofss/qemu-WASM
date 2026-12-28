/* Service worker and page bootstrap for cross-origin isolation on static hosts. */
(() => {
  if ("serviceWorker" in navigator && !window.crossOriginIsolated) {
    const key = "qemu-wasm-coi-reload";
    const workerUrl = new URL("./coi-serviceworker.js", document.currentScript.src);
    const scopeUrl = new URL("./", workerUrl);
    const credentiallessSupported = typeof HTMLIFrameElement !== "undefined" && "credentialless" in HTMLIFrameElement.prototype;

    navigator.serviceWorker.register(workerUrl, { scope: scopeUrl.pathname, updateViaCache: "none" })
      .then(async (registration) => {
        await navigator.serviceWorker.ready;
        const worker = registration.active || registration.waiting || registration.installing;
        if (worker) {
          const policy = credentiallessSupported ? "credentialless" : "require-corp";
          const acknowledged = new Promise((resolve) => {
            const timeout = setTimeout(resolve, 1000);
            navigator.serviceWorker.addEventListener("message", (event) => {
              if (event.data?.type === "coi-policy-set") {
                clearTimeout(timeout);
                resolve();
              }
            }, { once: true });
          });
          worker.postMessage({ type: "coi-policy", policy });
          await acknowledged;
        }
        if (!navigator.serviceWorker.controller && !sessionStorage.getItem(key)) {
          sessionStorage.setItem(key, "1");
          location.reload();
        } else if (!window.crossOriginIsolated && !credentiallessSupported && navigator.serviceWorker.controller && sessionStorage.getItem(key) === "1") {
          sessionStorage.setItem(key, "fallback");
          location.reload();
        }
      })
      .catch((error) => console.warn("Cross-origin isolation service worker could not be registered:", error));

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, "1");
        location.reload();
      }
    });
  } else if (typeof window !== "undefined" && window.crossOriginIsolated) {
    sessionStorage.removeItem("qemu-wasm-coi-reload");
  }
})();

if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) {
  let embedderPolicy = "credentialless";

  self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("message", (event) => {
    if (event.data?.type === "coi-policy" && ["credentialless", "require-corp"].includes(event.data.policy)) {
      embedderPolicy = event.data.policy;
      event.source?.postMessage({ type: "coi-policy-set", policy: embedderPolicy });
    }
  });
  self.addEventListener("fetch", (event) => {
    const navigation = event.request.mode === "navigate";
    if (!navigation && new URL(event.request.url).origin !== self.location.origin) return;
    event.respondWith((async () => {
      const response = await fetch(event.request);
      if (response.type === "opaque" || response.status === 0) return response;
      const headers = new Headers(response.headers);
      if (navigation) {
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
        headers.set("Cross-Origin-Embedder-Policy", embedderPolicy);
      } else {
        headers.set("Cross-Origin-Embedder-Policy", embedderPolicy);
        headers.set("Cross-Origin-Resource-Policy", "same-origin");
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    })());
  });
}
