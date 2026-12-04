// When the server mirrors this page under /admin/remote/<clientId>/, every
// fetch and relative asset must stay inside that prefix. The local workbench
// loads this file too and leaves both globals unset.
(() => {
  const match = /^\/admin\/remote\/([^/]+)\/?$/.exec(window.location.pathname);
  if (!match) return;
  window.__CUEKEEPER_REMOTE__ = true;
  window.__CUEKEEPER_API_BASE__ = `/admin/remote/${match[1]}`;
})();
