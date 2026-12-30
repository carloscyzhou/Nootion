// Run before Vite's entry script and styles, even when the entry itself is gone.
(() => {
  function recover() {
    if (!navigator.onLine) return;
    try {
      const key = "nootion-asset-reload";
      if (Date.now() - Number(sessionStorage.getItem(key)) < 60000) return;
      sessionStorage.setItem(key, String(Date.now()));
    } catch {
      return;
    }
    location.reload();
  }
  window.addEventListener("error", (event) => {
    const el = event.target;
    const src = el?.tagName === "SCRIPT" ? el.src : el?.rel === "stylesheet" ? el.href : "";
    if (src?.startsWith(location.origin + "/assets/")) recover();
  }, true);
  window.addEventListener("vite:preloadError", recover);
})();
