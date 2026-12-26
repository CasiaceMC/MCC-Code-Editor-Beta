(function() {
  function show(text) {
    var box = document.getElementById("debug-box");
    if (!box) {
      box = document.createElement("div");
      box.id = "debug-box";
      box.style.cssText = "position:fixed;left:0;right:0;bottom:0;max-height:40%;overflow:auto;z-index:99999;background:#000;color:#f66;font:11px monospace;padding:8px;white-space:pre-wrap;";
      box.onclick = function() { box.remove(); };
      document.documentElement.appendChild(box);
    }
    box.textContent += text + "\n\n";
  }
  window.addEventListener("error", function(e) {
    var file = e.filename || (e.target && (e.target.src || e.target.href)) || "";
    show((e.message || "Failed to load") + "\n" + file + (e.lineno ? " line " + e.lineno + ":" + e.colno : ""));
  }, true);
  window.addEventListener("unhandledrejection", function(e) {
    show("Promise: " + (e.reason && e.reason.stack || e.reason));
  });
  [ "error", "warn" ].forEach(function(type) {
    var original = console[ type ];
    console[ type ] = function() {
      show(type + ": " + Array.from(arguments).map(function(a) { return a && a.stack || String(a); }).join(" "));
      original.apply(console, arguments);
    };
  });
})();