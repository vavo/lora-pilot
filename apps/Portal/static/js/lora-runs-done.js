// LoRA page (v6): the finished view of the Runs stage, with checkpoint samples and the compare grid.
// lora-page.js calls window.loraRunsDone(core) with its page state. Loaded before lora-page.js.
window.loraRunsDone = function (core) {
  const {send, F} = core;
  const P = new Proxy({}, {get: (_, key) => core.P?.[key], set: (_, key, value) => { core.P[key] = value; return true; }});
  const h = (...args) => P.sh.h(...args);

  // One controller for one Runs stage. opts: page, redraw(), pick(run, art), testIt(run, art).
  // The samples state belongs to the newest finished run. An answer for another run or page is dropped.
  function controller(opts) {
    const {page} = opts;
    const C = {runId: "", state: null, error: "", msg: "", busy: false, writes: 0, reads: 0};
    const api = (id, tail = "") => `/api/training/runs/${id}/samples${tail}`;
    const alive = () => core.P === page && page.screen.active;
    const active = () => !!C.state && F().SAMPLE_ACTIVE.includes(C.state.status);

    function setRun(run) {
      const id = run?.id || "";
      if (id === C.runId) return;
      C.runId = id; C.state = null; C.error = ""; C.msg = ""; C.busy = false; C.writes++; C.reads++;
      if (id) load();
    }
    // A read counts only while it is the newest read, for the same run, page and write count.
    async function load() {
      const id = C.runId, seq = C.writes, read = ++C.reads;
      if (!id) return;
      let next = null, error = "";
      try {
        next = await page.screen.json(api(id));
        if (!F().samplesValid(next)) { next = null; error = "The samples did not load. ControlPilot sent an answer it cannot read."; }
      } catch (e) { error = e; }
      if (!alive() || id !== C.runId || seq !== C.writes || read !== C.reads) return;
      if (error && typeof error !== "string") error = `The samples did not load. ${P.sh.errorText(error)}`;
      const changed = error ? error !== C.error : JSON.stringify(next) !== JSON.stringify(C.state) || C.error;
      if (!error) { C.state = next; C.error = ""; } else C.error = error;
      if (changed) opts.redraw();
    }
    async function poll() {
      if (!alive() || !C.runId || C.busy || !active()) return;
      await load();
    }
    async function make() {
      const id = C.runId;
      if (!id || C.busy) return;
      C.busy = true; C.msg = ""; C.error = ""; C.writes++; C.reads++;
      C.state = {status: "submitting", images: []};
      opts.redraw();
      let next = null, failed = "";
      try { next = await send(page.screen, api(id), "POST", F().samplesBody(core.P.item.trigger)); }
      catch (error) { failed = error; }
      if (!alive() || id !== C.runId) return;
      if (failed) failed = P.sh.errorText(failed);
      C.busy = false; C.writes++;
      if (failed) { C.msg = failed; C.state = null; }
      else if (F().samplesValid(next)) C.state = next;
      else { C.state = null; C.msg = "ControlPilot sent an answer it cannot read."; failed = C.msg; }
      opts.redraw();
      if (failed) await load();  // The server may hold a failed or unconfirmed job: show what it says.
    }
    async function reset() {
      const id = C.runId;
      if (!id || C.busy) return;
      C.busy = true; C.writes++; C.reads++; C.msg = "";
      opts.redraw();
      let next = null, failed = "";
      try { next = await send(page.screen, api(id, "/reset"), "POST", {}); }
      catch (error) { failed = error; }
      if (!alive() || id !== C.runId) return;
      if (failed) failed = P.sh.errorText(failed);
      C.busy = false; C.writes++;
      if (failed) C.msg = failed;
      else if (F().samplesValid(next)) { C.state = next; C.error = ""; }
      else C.msg = "ControlPilot sent an answer it cannot read.";
      opts.redraw();
    }

    const retry = () => { C.error = ""; opts.redraw(); load(); };
    const errorBox = (title, text, label, click, key) => h("div", {class: "lp-box lp-box-err", role: "alert"}, title ? h("strong", {text: title}) : null, h("p", {text}),
      C.msg ? h("p", {text: C.msg}) : null,
      h("button", {type: "button", class: "btn", text: label, disabled: C.busy, "data-focus": key, on: {click}}));
    function makeCard(detail) {
      const n = F().sampleCount(detail.artifacts || []), why = detail.comparison_unavailable;
      return h("div", {class: "lw-card lw-mk"}, h("strong", {text: "No samples yet"}),
        h("p", {text: why || "Samples are made in ComfyUI from 3 prompts that use your trigger word, for each checkpoint. It takes a few minutes."}),
        C.msg && !why ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        why ? null : h("button", {type: "button", class: "btn primary", id: "lw-make-samples", "data-focus": "make", disabled: C.busy || !n, text: `Make ${n} sample images`, on: {click: make}}));
    }
    // What stands in place of the images, or null when they can show. A read error is never "no samples".
    function gate(detail) {
      const st = C.state;
      if (C.error) return errorBox("", C.error, "Retry", retry, "retry");
      if (!st) return C.msg ? makeCard(detail) : h("p", {class: "lp-note", text: "Loading samples…"});
      if (st.status === "unreadable") return errorBox("The saved samples are unreadable.", st.error || "Reset them, then make the samples again.", "Reset", reset, "reset");
      if (["failed", "unknown", "unavailable"].includes(st.status))
        return errorBox("The samples did not finish.", st.error || "ComfyUI did not return the images.", st.status === "failed" ? "Retry" : "Reset", () => st.status === "failed" ? make() : reset(), "retry");
      if (st.status === "none") return makeCard(detail);
      return null;
    }
    const chosenName = (run, it) => it.checkpoint?.chosen && it.checkpoint.run_id === run.id ? it.checkpoint.name : "";
    // Open the Gallery viewer over a list of samples. Without it (the Gallery page is open), the link opens the file.
    const sampleItem = (m, art, label, n, prompt) => ({id: `${art.name}#${n}`, name: `${label.replace(/\s+/g, "-")}-prompt-${n}.png`, file_url: m.url, label: `${label} · prompt ${n}`, prompt});
    // The prompts the samples were made with, or the defaults.
    const promptsOf = it => { const asked = C.state?.request?.prompts; return Array.isArray(asked) && asked.length && asked.every(t => typeof t === "string") ? asked.slice(0, 3) : F().samplePrompts(it.trigger); };
    const viewer = (items, id) => event => {
      const at = items.findIndex(x => x.id === id);
      const link = event.currentTarget;
      const ok = window.galleryPage?.openViewer?.(items, {screen: page.screen, index: at, back: () => link.isConnected ? link : document.querySelector(`[data-sample="${CSS.escape(id)}"]`) || document.querySelector("[data-focus='cmpwrap'], .lw-cks")});
      if (ok) event.preventDefault();
    };
    const miss = cls => h("span", {class: active() ? `lw-skel ${cls}` : `${cls} lw-miss`, "aria-hidden": "true"});

    function finished(run, detail) {
      const it = core.P.item, arts = F().sortCheckpoints(detail.artifacts || []);
      const chosen = !!it.checkpoint?.chosen, cmp = F().routeHash(it.id, "train", "compare");
      const gated = gate(detail);
      const shown = arts.slice(0, F().CARD_MAX), prompts = promptsOf(it), list = [];
      if (!gated) for (const art of shown) F().sampleImages(C.state, art.name).forEach((m, i) => { if (m) list.push(sampleItem(m, art, F().checkpointLabel(art), i + 1, prompts[i])); });
      const cards = gated ? null : h("div", {class: "lw-cks", tabindex: "-1"}, shown.map(art => {
        const on = chosenName(run, it) === art.name, label = F().checkpointLabel(art);
        return h("div", {class: `lw-ck${on ? " is-chosen" : ""}`, "data-checkpoint": art.name},
          h("div", {class: "lw-ck-h"}, h("strong", {text: label}), on ? h("span", {class: "lp-status ok", text: "Chosen"}) : null),
          h("div", {class: "lw-ck-ims"}, F().sampleImages(C.state, art.name).map((m, i) => m
            ? h("a", {class: "lw-ck-im", href: m.url, "data-sample": `${art.name}#${i + 1}`, "aria-label": `Open ${label}, prompt ${i + 1}`, on: {click: viewer(list, `${art.name}#${i + 1}`)}}, h("img", {src: m.url, alt: `${label}, prompt ${i + 1}`, loading: "lazy"}))
            : miss("lw-ck-im"))),
          h("div", {class: "lw-ck-a"},
            detail.comparison_unavailable ? null : h("button", {type: "button", class: "btn", "data-focus": `test-${art.name}`, text: "Test this checkpoint", "aria-label": `Test ${label}`, on: {click: () => opts.testIt(run, art)}}),
            on ? null : h("button", {type: "button", class: "btn lp-quiet", "data-focus": `use-${art.name}`, text: "Use this checkpoint", "aria-label": `Use ${label}`, on: {click: () => opts.pick(run, art)}})));
      }));
      const sub = [F().profileLabel(run.spec?.profile), F().tookText(detail)].filter(Boolean).join(" · ");
      return [
        h("div", {class: "lw-sechead"}, h("h2", {text: "Training finished"}),
          h("div", {class: "lw-actions"}, h("a", {class: "btn", href: cmp, "data-focus": "compare", text: "Compare checkpoints"}),
            chosen ? h("a", {class: "btn primary", href: F().routeHash(it.id, "test"), text: "Test it"}) : h("a", {class: "btn primary", href: cmp, text: "Pick a checkpoint"}))),
        chosen ? null : h("div", {class: "lp-box lw-note", role: "status", text: "Training is done. The last checkpoint is not always the best one: compare a few and mark the one to keep."}),
        h("div", {class: "lw-card lw-sum"}, h("strong", {text: `${P.sh.plural(arts.length, "checkpoint", "checkpoints")} saved`}), sub ? h("small", {text: sub}) : null),
        h("h2", {class: "lw-runs-h", text: "Checkpoint samples"}),
        C.msg && !gated ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        gated, cards];
    }

    // Without samples: every checkpoint in a plain list. Making samples is optional help above it.
    function plainList(run, detail) {
      const it = core.P.item, label = F().checkpointLabel, chosen = chosenName(run, it);
      const arts = F().sortCheckpoints(detail.artifacts || []);
      return h("div", {class: "lw-cks lw-cks-plain"}, arts.map(art => h("div", {class: `lw-ck${chosen === art.name ? " is-chosen" : ""}`, "data-checkpoint": art.name},
        h("div", {class: "lw-ck-h"}, h("strong", {text: label(art)}), chosen === art.name ? h("span", {class: "lp-status ok", text: "Chosen"}) : null),
        h("div", {class: "lw-ck-a"},
          detail.comparison_unavailable ? null : h("button", {type: "button", class: "btn", "data-focus": `test-${art.name}`, text: "Test this checkpoint", "aria-label": `Test ${label(art)}`, on: {click: () => opts.testIt(run, art)}}),
          chosen === art.name ? null : h("button", {type: "button", class: "btn lp-quiet", "data-focus": `use-${art.name}`, text: "Use this checkpoint", "aria-label": `Use ${label(art)}`, on: {click: () => opts.pick(run, art)}})))));
    }

    function compare(run, detail) {
      const it = core.P.item, label = F().checkpointLabel, chosen = chosenName(run, it);
      const cks = F().sampleCheckpoints(detail.artifacts || []).reverse();  // oldest left
      const gated = gate(detail);
      const prompts = promptsOf(it);
      let table = null;
      if (!gated) {
        const on = a => chosen === a.name ? "is-chosen" : "";
        const list = [];
        for (const a of cks) F().sampleImages(C.state, a.name, prompts.length).forEach((m, pi) => { if (m) list.push(sampleItem(m, a, label(a), pi + 1, prompts[pi])); });
        const head = h("tr", {}, h("th", {scope: "col", class: "lw-cmp-corner", text: "Checkpoint"}), prompts.map((text, pi) => h("th", {scope: "col", class: "lw-cmp-pr", title: text}, h("span", {class: "lw-cmp-n", text: `Prompt ${pi + 1}`}), h("span", {class: "mono", text}))));
        const rows = cks.map(a => h("tr", {class: on(a)}, h("th", {scope: "row", class: "lw-cmp-ck"}, h("strong", {text: label(a)}), chosen === a.name ? h("span", {class: "lp-status ok", text: "Chosen"}) : null,
          h("button", {type: "button", class: "btn", "data-focus": `use-${a.name}`, disabled: chosen === a.name, text: chosen === a.name ? "Chosen" : "Use this", "aria-label": `Use ${label(a)}`, on: {click: () => opts.pick(run, a)}})),
          F().sampleImages(C.state, a.name, prompts.length).map((m, pi) => h("td", {}, m
            ? h("a", {href: m.url, "data-sample": `${a.name}#${pi + 1}`, "aria-label": `Open ${label(a)}, prompt ${pi + 1}`, on: {click: viewer(list, `${a.name}#${pi + 1}`)}}, h("img", {src: m.url, alt: `${label(a)}, prompt ${pi + 1}`, loading: "lazy"}))
            : miss("lw-cmp-im")))));
        table = h("div", {class: "lw-cmpwrap", "data-focus": "cmpwrap", tabindex: "0", role: "region", "aria-label": "Checkpoint comparison"}, h("table", {class: "lw-cmp"}, h("thead", {}, head), h("tbody", {}, rows)));
      }
      return [
        h("nav", {class: "lw-crumb", "aria-label": "Back"}, h("a", {href: F().routeHash(it.id, "train"), text: "‹ Back to the run"})),
        h("div", {class: "lw-sechead"}, h("h2", {text: "Compare checkpoints"}),
          chosen ? h("a", {class: "btn primary", href: F().routeHash(it.id, "test"), text: `Test ${label((detail.artifacts || []).find(a => a && a.name === chosen) || chosen)}`}) : null),
        h("p", {class: "lw-lead", text: `Each row is one checkpoint; each column is one prompt with the same seed. Early ones are loose; later ones follow your subject more tightly but can overcook. Pick where it looks like ${it.kind === "style" ? "the style" : "your subject"} without losing variety.`}),
        C.msg && !gated ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        gated, gated ? plainList(run, detail) : table];
    }
    return {setRun, poll, finished, compare};
  }
  return {controller};
};
