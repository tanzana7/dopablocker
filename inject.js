// inject.js - runs in MAIN world at document_start.
// Hooks HTMLCanvasElement.prototype.getContext to disable WebGL when level >= 3.
(function () {
  try {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      try {
        let level = 0;
        try {
          const v = document.documentElement && document.documentElement.getAttribute("data-dopamine-level");
          if (v) level = parseInt(v, 10) || 0;
        try {
          const w = document.documentElement && document.documentElement.getAttribute("data-dopamine-webgl");
          if (w === "1") level = 3;
        } catch (e2) {}
        } catch (e) {}
        if (level >= 3 && (type === "webgl" || type === "webgl2" || type === "experimental-webgl")) {
          return null;
        }
      } catch (e) {}
      return orig.call(this, type, attrs);
    };
  } catch (e) {}
})();
