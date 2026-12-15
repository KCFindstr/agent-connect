(() => {
  const token = document.currentScript.dataset.heightToken;
  let lastHeight = -1;

  function report() {
    const body = document.body;
    if (!body) return;
    // The root scrollHeight has a viewport-sized minimum, even when the content shrinks.
    const height = Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight));
    if (height === lastHeight) return;
    lastHeight = height;
    window.parent.postMessage({ type: "acr:artifact-height", token, height }, "*");
  }

  function start() {
    if (document.body && typeof ResizeObserver === "function") {
      new ResizeObserver(report).observe(document.body);
    }
    report();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
  window.addEventListener("load", report, { once: true });
})();
