// Review mode only: the pin overlay jumps to another page's comment by changing location.hash.
// ControlPilot follows a hash change only for #loras/…, so open the other sections here, the bare #loras list too.
window.addEventListener("hashchange", () => {
  const section = location.hash.slice(1).split(/[/?]/)[0];
  if (!section || /^#loras\//.test(location.hash) || typeof window.loadSection !== "function") return;
  if (document.querySelector(`.nav a[data-section="${CSS.escape(section)}"][aria-current="page"]`)) return;
  window.loadSection(section);
});
