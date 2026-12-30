// LoRA page (v6): the Test stage, which makes the same image with and without the LoRA. Loaded before lora-page.js.
// lora-page.js calls window.loraTestStage(core) with its page state. It reads the page through core.P, never a copy.
window.loraTestStage = function (core) {
  const {send, fill, F, refresh} = core;
  const P = new Proxy({}, {get: (_, key) => core.P?.[key], set: (_, key, value) => { core.P[key] = value; return true; }});
  // "cur() !== page" compares the page object: use the real one.
  const cur = () => core.P;
  // ---- Test stage ----
  function testStage() {
    const page = cur();  // An answer for an older page must not write into the page shown now.
    const {h, svg} = P.sh;
    const cp = P.testPick || window.loraTestPick || null;
    window.loraTestPick = null;
    const base = P.item.checkpoint || {};
    const runId = cp?.run_id || base.run_id;
    const S = {detail: null, error: "", artifact: cp?.name || base.name || "", prompt: F().defaultPrompt(P.item.trigger, "portrait, soft window light"), seed: 31337, strength: 0.9, state: {status: "none", images: []}, stateError: "", writes: 0, busy: false, msg: "",
      saving: {}, saved: {}, opening: false, openSeq: 0, useMsg: ""};
    const el = h("div", {class: "lw-test"});
    const formEl = h("section", {class: "lw-card lw-form", "aria-label": "Test settings"}), outEl = h("div", {class: "lw-out"});
    el.append(formEl, outEl);
    const api = path => `/api/training/runs/${runId}/comparison${path || ""}`;
    const active = () => ["submitting", "queued", "running"].includes(S.state.status);

    async function load() {
      try {
        S.detail = await P.screen.json(`/api/training/runs/${runId}`);
        const names = (S.detail.artifacts || []).map(a => a.name);
        if (!names.includes(S.artifact)) S.artifact = F().sortCheckpoints(S.detail.artifacts || [])[0]?.name || "";
      } catch (error) { if (cur() !== page || !page.screen.active) return; S.error = P.sh.errorText(error); }
      await loadState();
      drawAll();
    }
    // The saved test. A read error shows with Retry, never as "No test yet". A read that started before a write is dropped.
    async function loadState() {
      const seq = S.writes;
      try { const next = await P.screen.json(api()); if (seq === S.writes) { S.state = next; S.stateError = ""; } }
      catch (error) { if (cur() !== page || !page.screen.active) return; if (seq === S.writes) S.stateError = `The saved test did not load. ${P.sh.errorText(error)}`; }
    }
    async function generate() {
      const body = {artifact: S.artifact, prompt: S.prompt, seed: S.seed, strength: S.strength};
      const problem = F().testProblem(body);
      if (problem) { S.msg = problem; drawAll(); return; }
      S.busy = true; S.msg = ""; S.useMsg = ""; S.error = ""; S.stateError = ""; S.state = {status: "submitting", images: []}; S.writes++; drawAll();
      try { S.state = await send(P.screen, api(), "POST", F().testBody(body)); }
      catch (error) { if (cur() !== page || !page.screen.active) return; S.state = {status: "failed", images: [], error: P.sh.errorText(error)}; }
      S.writes++; S.busy = false; drawAll();
    }
    async function poll() {
      if (!cur() || !active() || S.busy) return;
      const seq = S.writes;
      try {
        const next = await P.screen.json(api()); if (seq !== S.writes) return;
        if (cur() !== page) return;
        S.state = next;
        if (active()) return drawOut();
        drawAll();
        await refresh().catch(() => {});
      } catch (error) { /* try again on the next tick */ }
    }
    async function reset() {
      S.writes++; S.useMsg = "";
      try { S.state = await send(P.screen, api("/reset"), "POST", {}); S.msg = ""; S.stateError = ""; }
      catch (error) { if (cur() !== page || !page.screen.active) return; S.msg = P.sh.errorText(error); }
      S.writes++; drawAll();
    }

    // Save to Gallery: the image with the LoRA, when ComfyUI wrote it into this run's output folder.
    const savable = () => S.state.status === "succeeded" ? F().testImagePath((S.state.images || []).filter(i => i && i.label !== "Without LoRA").pop()?.url, runId) : "";
    async function saveToGallery() {
      const path = savable();
      if (!path || S.saving[path] || S.saved[path]) return;
      S.saving[path] = true; S.useMsg = ""; drawOut();
      try { await send(P.screen, "/api/gallery/save", "POST", {path}); if (cur() !== page || !page.screen.active) return; S.saved[path] = true; }
      // An error for an image that a new test replaced is not shown under the new one.
      catch (error) { if (cur() !== page || !page.screen.active) return; if (path === savable()) S.useMsg = F().gallerySaveError(String(error?.message || error)); }
      delete S.saving[path]; drawOut();
    }
    // Open in ComfyUI: the same graph as Test, prepared on the server, loaded into ComfyUI without queueing it.
    async function openInComfy() {
      const body = {artifact: S.artifact, prompt: S.prompt, seed: S.seed, strength: S.strength};
      const problem = F().testProblem(body);
      if (problem) { S.useMsg = problem; drawOut(); return; }
      if (S.opening) return;
      const seq = ++S.openSeq;
      S.opening = true; S.useMsg = ""; drawOut();
      try {
        const result = await send(P.screen, api("/prepare"), "POST", F().testBody(body));
        // Another checkpoint was picked meanwhile: this graph is for the old one, so nothing opens.
        if (cur() !== page || !page.screen.active || seq !== S.openSeq) return;
        if (!result || typeof result.workflow !== "object" || result.workflow === null || Array.isArray(result.workflow)) throw new Error("ControlPilot did not return a workflow. Try again.");
        window.pendingComfyWorkflow = {workflow: result.workflow, kind: "comparison", download: api("/workflow"), token: window.randomHexId()};
        window.loadSection("comfyui");
      } catch (error) { if (cur() !== page || !page.screen.active || seq !== S.openSeq) return; S.useMsg = P.sh.errorText(error); }
      S.opening = false;
      if (cur() === page && page.screen.active) drawOut();
    }

    function drawForm() {
      const arts = F().sortCheckpoints(S.detail?.artifacts || []);
      const prompt = h("textarea", {class: "lw-input lw-prompt", rows: "3", id: "lw-prompt", maxlength: "2000", "aria-label": "Prompt", on: {input: () => { S.prompt = prompt.value; }}});
      prompt.value = S.prompt;
      const seed = h("input", {type: "number", class: "lw-input", id: "lw-seed", min: "0", max: "4294967295", step: "1", "aria-label": "Seed", on: {input: () => { S.seed = seed.value; }}});
      seed.value = S.seed;
      const out = h("output", {class: "lw-strength-v", text: Number(S.strength).toFixed(2)});
      const range = h("input", {type: "range", min: "0", max: "2", step: "0.05", id: "lw-strength", "aria-label": "Strength", on: {input: () => { S.strength = Number(range.value); out.textContent = S.strength.toFixed(2); }}});
      range.value = S.strength;
      const unavailable = S.detail?.comparison_unavailable;
      const go = h("button", {type: "button", class: "btn primary lw-go", id: "lw-generate", disabled: S.busy || active() || !!unavailable || !S.artifact, text: active() || S.busy ? "Generating…" : "Generate: same seed, with and without", on: {click: generate}});
      fill(formEl, 
        h("div", {class: "lw-field"}, h("span", {class: "lw-label", text: "Checkpoint"}), !S.detail ? h("p", {class: "lp-note", text: S.error || "Loading checkpoints…"}) : h("div", {class: "lw-chips", role: "radiogroup", "aria-label": "Checkpoint"}, arts.map(a => {
          const on = S.artifact === a.name, chosen = base.chosen && base.run_id === runId && base.name === a.name;
          return h("button", {type: "button", role: "radio", class: `lw-chip${on ? " is-on" : ""}`, "aria-checked": String(on), "data-artifact": a.name, title: a.name, on: {click: () => { S.artifact = a.name; if (S.opening) { S.openSeq++; S.opening = false; drawOut(); } drawForm(); }}}, h("strong", {text: F().checkpointLabel(a).replace(/^(Epoch|Step) /, "")}), h("small", {text: chosen ? "Chosen" : F().checkpointLabel(a) === "Final" ? "Last" : F().checkpointLabel(a).split(" ")[0]}));
        }))),
        h("div", {class: "lw-field"}, h("label", {for: "lw-prompt", class: "lw-label", text: "Prompt"}), prompt,
          h("div", {class: "lw-sugg"}, F().SUGGESTIONS.map(s => h("button", {type: "button", class: "lw-sg", text: s, on: {click: () => { S.prompt = F().suggestionPrompt(P.item.trigger, s); drawForm(); }}})))),
        h("div", {class: "lw-row2"}, h("div", {class: "lw-field"}, h("label", {for: "lw-seed", class: "lw-label", text: "Seed"}), h("div", {class: "lw-seedrow"}, seed, h("button", {type: "button", class: "btn", text: "New seed", on: {click: () => { S.seed = Math.floor(Math.random() * 4294967295); drawForm(); }}}))),
          h("div", {class: "lw-field"}, h("div", {class: "lw-strength-h"}, h("label", {for: "lw-strength", class: "lw-label", text: "Strength"}), out), range, h("small", {class: "lw-faint", text: "1.0 is full. Lower it if faces look burnt."}))),
        unavailable ? h("div", {class: "lp-box lp-box-warn", role: "status", text: unavailable}) : null,
        S.msg ? h("p", {class: "lp-err", role: "alert", text: S.msg}) : null,
        go);
    }
    function drawOut() {
      const st = S.state, it = P.item;
      let main;
      if (S.stateError) main = h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The test result is not known."}), h("p", {text: S.stateError}),
        h("button", {type: "button", class: "btn", text: "Retry", on: {click: async () => { S.stateError = ""; drawOut(); await loadState(); drawAll(); }}}));
      else if (st.status === "succeeded" && st.images?.length) {
        const shown = st.images.filter(img => img && typeof img.url === "string");
        const labelOf = img => typeof img.label === "string" && img.label ? img.label : "Test image";
        const items = shown.map((img, n) => ({id: `test#${n}`, name: `${labelOf(img).replace(/\s+/g, "-")}-${n + 1}.png`, file_url: img.url, label: labelOf(img)}));
        // The Gallery viewer opens over the test images. Without it (the Gallery page is open), the link opens the file.
        const view = n => event => {
          const link = event.currentTarget;
          const ok = window.galleryPage?.openViewer?.(items, {screen: P.screen, index: n, back: () => link.isConnected ? link : document.querySelectorAll(".lw-fig a")[n] || document.querySelector(".lw-fig a")});
          if (ok) event.preventDefault();
        };
        main = h("div", {class: "lw-result"}, h("div", {class: "lw-pair"}, shown.map((img, n) => h("figure", {class: "lw-fig"}, h("a", {href: img.url, on: {click: view(n)}}, h("img", {src: img.url, alt: img.label || "Test image"})), h("figcaption", {text: img.label || ""})))),
          h("p", {class: "lw-faint", text: "Same seed and prompt. Only the LoRA differs."}));
      }
      else if (active()) main = h("div", {class: "lw-wait", role: "status"}, h("div", {class: "lw-pair"}, [0, 1].map(() => h("div", {class: "lw-skel"}))), h("p", {text: st.status === "queued" ? "Waiting in the ComfyUI queue…" : st.status === "running" ? "Generating both images…" : "Sending to ComfyUI…"}));
      else if (st.status === "failed" || st.status === "unavailable" || st.status === "unknown") main = h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The test did not finish."}), h("p", {text: st.error || "ComfyUI did not return the images."}),
        h("button", {type: "button", class: "btn", text: "Try again", on: {click: () => st.status === "failed" ? generate() : reset()}}));
      else main = h("div", {class: "lw-empty lw-empty-box"}, h("h2", {text: "No test yet"}), h("p", {text: "Generate once to see the base model next to your LoRA."}));
      const path = savable(), saved = !!(path && S.saved[path]);
      const unavailable = S.detail?.comparison_unavailable;
      const save = h("button", {type: "button", class: "btn", id: "lw-save-gallery", disabled: !path || !!S.saving[path] || saved, "aria-pressed": saved ? "true" : null,
        title: path ? null : "Generate a test first", on: {click: saveToGallery}}, P.sh.svg(saved ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : P.sh.ICON.image), h("span", {text: saved ? "Saved to Gallery" : S.saving[path] ? "Saving…" : "Save to Gallery"}));
      const comfy = unavailable ? null : h("button", {type: "button", class: "btn", id: "lw-open-comfy", disabled: S.opening || !S.artifact,
        on: {click: openInComfy}}, P.sh.svg(P.sh.ICON.external), h("span", {text: S.opening ? "Preparing…" : "Open in ComfyUI with this LoRA loaded"}));
      const use = h("section", {class: "lw-card lw-use", "aria-label": "Use it"}, h("h2", {text: "Use it"}),
        h("div", {class: "lw-actions"}, save, P.sh.canGenerate(it) ? h("button", {type: "button", class: "btn primary", on: {click: () => P.sh.generateWith(it)}}, P.sh.svg(P.sh.ICON.spark), h("span", {text: "Generate with this LoRA"})) : null,
          comfy, P.sh.hasFile(it) ? h("button", {type: "button", class: "btn", on: {click: () => P.sh.download(it)}}, P.sh.svg(P.sh.ICON.down), h("span", {text: "Download LoRA file"})) : null),
        S.useMsg ? h("p", {class: "lp-err", role: "alert", text: S.useMsg}) : saved ? h("p", {class: "lw-faint", role: "status"}, "The image is in your Gallery, under Liked. ", h("a", {href: "#gallery", "data-open-section": "gallery", text: "Open Gallery"})) : null,
        !P.sh.canGenerate(it) ? h("p", {class: "lp-note", text: "This checkpoint is not in your LoRA library yet. Use it in Runs first."}) : it.checkpoint?.file ? h("p", {class: "lw-faint mono", text: it.checkpoint.file.split("/").pop()}) : null);
      const focused = outEl.contains(document.activeElement) ? document.activeElement.id : "";
      fill(outEl, main, use);
      if (focused) document.getElementById(focused)?.focus();
    }
    // A load or Retry can end after the page was left (Open in ComfyUI leaves it at once): then nothing draws.
    function drawAll() { if (cur() !== page || !page.screen.active) return; drawForm(); drawOut(); }
    return {el, start: () => { drawAll(); load(); P.screen.poll(poll, 2500); }, update: () => drawOut()};
  }
  return {testStage};
};
