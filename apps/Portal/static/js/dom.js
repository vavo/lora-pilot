(() => {
  // Shared DOM helpers for the ControlPilot pages (textContent only: user text never becomes HTML).
  const PROPS = new Set(["id", "type", "href", "src", "alt", "value", "disabled", "hidden", "min", "max", "step", "rows", "placeholder", "loading", "title", "htmlFor", "checked", "autocomplete", "download", "muted", "loop", "controls", "autoplay", "playsInline", "draggable"]);
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (name === "class") el.className = value;
      else if (name === "text") el.textContent = value;
      else if (name === "key") el.dataset.key = value;
      else if (name === "on") for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn);
      else if (PROPS.has(name)) el[name] = value;
      else el.setAttribute(name, value === true ? "" : String(value));
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }
  const btn = (text, onclick, props = {}) => h("button", {type: "button", class: "btn", ...props, text, on: {click: onclick}});
  // FastAPI's error text: the "detail" string, or the messages of a validation list. null when the error is no API answer.
  function apiDetail(error) {
    try {
      const detail = JSON.parse(String(error?.message || error)).detail;
      if (typeof detail === "string") return detail;
      if (Array.isArray(detail)) return detail.map(item => item.msg || item).join(" ");
    } catch { /* not an API answer */ }
    return null;
  }
  // Models and LoRAs show the raw text when the answer is no API error.
  const errorText = error => apiDetail(error) ?? String(error?.message || error);
  // Gallery and Generate show a fixed message instead, and tell the caller whether the server really answered.
  function apiError(error) {
    const text = apiDetail(error);
    return text == null ? {text: "ControlPilot did not answer. Check the connection and try again.", definite: false} : {text, definite: true};
  }
  window.dom = {h, btn, errorText, apiError};
})();
