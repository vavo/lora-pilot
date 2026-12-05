// Info tips: <span class="tipw"><button class="tip" aria-describedby="id"></button><span class="tipp" id="id" role="tooltip">text</span></span>.
// One set of delegated listeners serves every tip on the page, including views loaded later.
(() => {
  if (window.infoTipInstalled) return;
  window.infoTipInstalled = true;
  const open = () => document.querySelectorAll(".tipw[data-open]");
  function place(wrap) {
    const button = wrap.querySelector(".tip"), tip = wrap.querySelector(".tipp");
    if (!button || !tip) return;
    const rect = button.getBoundingClientRect(), width = Math.min(268, innerWidth - 24);
    tip.style.width = width + "px";
    tip.style.left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, innerWidth - width - 12)) + "px";
    const below = rect.bottom + 8 + tip.offsetHeight <= innerHeight - 8;
    tip.style.top = (below ? rect.bottom + 8 : Math.max(8, rect.top - tip.offsetHeight - 8)) + "px";
    tip.dataset.dir = below ? "down" : "up";
    tip.style.setProperty("--ax", Math.max(14, Math.min(rect.left + rect.width / 2 - parseFloat(tip.style.left), width - 14)) + "px");
  }
  // Close open tips. A tip shown by hover or focus is hidden until the pointer or focus leaves it.
  function close() {
    const wraps = [...new Set([...open(), ...document.querySelectorAll(".tipw:hover, .tipw:focus-within")])];
    wraps.forEach(wrap => { wrap.removeAttribute("data-open"); wrap.setAttribute("data-dismissed", ""); });
    return wraps.length > 0;
  }
  const wrapOf = event => event.target.closest && event.target.closest(".tipw");
  document.addEventListener("mouseover", event => { const wrap = wrapOf(event); if (wrap) place(wrap); });
  document.addEventListener("focusin", event => { const wrap = wrapOf(event); if (wrap) place(wrap); });
  const leave = event => {
    const wrap = wrapOf(event);
    if (wrap && !wrap.contains(event.relatedTarget)) wrap.removeAttribute("data-dismissed");
  };
  document.addEventListener("mouseout", leave);
  document.addEventListener("focusout", leave);
  // A tap or click on the button toggles the tip; any other click closes open tips.
  document.addEventListener("click", event => {
    const button = event.target.closest && event.target.closest(".tip");
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      const wrap = button.closest(".tipw"), wasOpen = wrap.hasAttribute("data-open");
      close();
      if (!wasOpen) { wrap.removeAttribute("data-dismissed"); wrap.setAttribute("data-open", ""); place(wrap); }
      return;
    }
    if (!event.target.closest || !event.target.closest(".tipp")) close();
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    if (close()) event.stopPropagation();
  }, true);
  addEventListener("scroll", () => close(), true);
  addEventListener("resize", () => open().forEach(place));
})();
