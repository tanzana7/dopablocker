// inject.js - runs in MAIN world at document_start.
// Hooks HTMLCanvasElement.prototype.getContext to disable WebGL when the
// webgl flag is on. Only the data-dopamine-webgl attribute is consulted: the
// synthetic level (data-dopamine-level) is not used, so turning on imageRemove
// alone does not block WebGL.
(function () {
  try {
    // Wrap once per page, however many times this file is injected.
    if (window.__dbWebglHookInstalled) return;
    window.__dbWebglHookInstalled = true;
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      try {
        const w = document.documentElement && document.documentElement.getAttribute("data-dopamine-webgl");
        if (w === "1" && (type === "webgl" || type === "webgl2" || type === "experimental-webgl")) {
          return null;
        }
      } catch (e) {}
      return orig.call(this, type, attrs);
    };
  } catch (e) {}
})();