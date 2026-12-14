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
    const C = {runId: "", state: null, error: "", msg: "", busy: false, writes: 0};
    const api = (id, tail = "") => `/api/training/runs/${id}/samples${tail}`;
    const alive = () => core.P === page && page.screen.active;
    const active = () => !!C.state && F().SAMPLE_ACTIVE.includes(C.state.status);

    function setRun(run) {
      const id = run?.id || "";
      if (id === C.runId) return;
      C.runId = id; C.state = null; C.error = ""; C.msg = ""; C.busy = false; C.writes++;
      if (id) load();
    }
    async function load() {
      const id = C.runId, seq = C.writes;
      if (!id) return;
      try {
        const next = await page.screen.json(api(id));
        if (!alive() || id !== C.runId || seq !== C.writes) return;
        C.state = next; C.error = "";
      } catch (error) {
        if (!alive() || id !== C.runId || seq !== C.writes) return;
        C.error = `The samples did not load. ${P.sh.errorText(error)}`;
      }
      opts.redraw();
    }
    async function poll() {
      if (!alive() || !C.runId || C.busy || !active()) return;
      await load();
    }
    async function make() {
      const id = C.runId;
      if (!id || C.busy) return;
      C.busy = true; C.msg = ""; C.error = ""; C.writes++;
      C.state = {status: "submitting", images: []};
      opts.redraw();
      let failed = false;
      try { C.state = await send(page.screen, api(id), "POST", F().samplesBody(core.P.item.trigger)); }
      catch (error) { if (!alive() || id !== C.runId) return; C.msg = P.sh.errorText(error); C.state = null; failed = true; }
      if (!alive() || id !== C.runId) return;
      C.busy = false; C.writes++;
      opts.redraw();
      if (failed) await load();  // The server may hold a failed or unconfirmed job: show what it says.
    }
    async function reset() {
      const id = C.runId;
      C.writes++; C.msg = "";
      try { C.state = await send(page.screen, api(id, "/reset"), "POST", {}); C.error = ""; }
      catch (error) { if (!alive() || id !== C.runId) return; C.msg = P.sh.errorText(error); }
      if (!alive() || id !== C.runId) return;
      C.writes++;
      opts.redraw();
    }

    const retry = () => { C.error = ""; opts.redraw(); load(); };
    const errorBox = (title, text, label, click) => h("div", {class: "lp-box lp-box-err", role: "alert"}, title ? h("strong", {text: title}) : null, h("p", {text}),
      h("button", {type: "button", class: "btn", text: label, on: {click}}));
    function makeCard(artifacts) {
      const n = F().sampleCount(artifacts);
      return h("div", {class: "lw-card lw-mk"}, h("strong", {text: "No samples yet"}),
        h("p", {text: "Samples are made in ComfyUI from 3 prompts that use your trigger word, for each checkpoint. It takes a few minutes."}),
        C.msg ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        h("button", {type: "button", class: "btn primary", id: "lw-make-samples", disabled: C.busy || !n, text: `Make ${n} sample images`, on: {click: make}}));
    }
    // What stands in place of the images, or null when they can show. A read error is never "no samples".
    function gate(artifacts) {
      const st = C.state;
      if (C.error) return errorBox("The samples did not load.", C.error, "Retry", retry);
      if (!st) return C.msg ? makeCard(artifacts) : h("p", {class: "lp-note", text: "Loading samples…"});
      if (["failed", "unknown", "unavailable"].includes(st.status))
        return errorBox("The samples did not finish.", st.error || "ComfyUI did not return the images.", st.status === "failed" ? "Retry" : "Reset", () => st.status === "failed" ? make() : reset());
      if (st.status === "none") return makeCard(artifacts);
      return null;
    }
    const chosenName = (run, it) => it.checkpoint?.chosen && it.checkpoint.run_id === run.id ? it.checkpoint.name : "";
    const miss = cls => h("span", {class: active() ? `lw-skel ${cls}` : `${cls} lw-miss`, "aria-hidden": "true"});

    function finished(run, detail) {
      const it = core.P.item, arts = F().sortCheckpoints(detail.artifacts || []);
      const chosen = !!it.checkpoint?.chosen, cmp = F().routeHash(it.id, "train", "compare");
      const gated = gate(detail.artifacts || []);
      const cards = gated ? null : h("div", {class: "lw-cks"}, arts.slice(0, F().CARD_MAX).map(art => {
        const on = chosenName(run, it) === art.name, label = F().checkpointLabel(art.name);
        return h("div", {class: `lw-ck${on ? " is-chosen" : ""}`, "data-checkpoint": art.name},
          h("div", {class: "lw-ck-h"}, h("strong", {text: label}), on ? h("span", {class: "lp-status ok", text: "Chosen"}) : null),
          h("div", {class: "lw-ck-ims"}, F().sampleImages(C.state, art.name).map((m, i) => m
            ? h("a", {class: "lw-ck-im", href: m.url, target: "_blank", rel: "noopener"}, h("img", {src: m.url, alt: `${label}, prompt ${i + 1}`, loading: "lazy"}))
            : miss("lw-ck-im"))),
          h("div", {class: "lw-ck-a"},
            detail.comparison_unavailable ? null : h("button", {type: "button", class: "btn", text: "Test this checkpoint", "aria-label": `Test ${label}`, on: {click: () => opts.testIt(run, art)}}),
            on ? null : h("button", {type: "button", class: "btn lp-quiet", text: "Use this checkpoint", "aria-label": `Use ${label}`, on: {click: () => opts.pick(run, art)}})));
      }));
      const sub = [F().profileLabel(run.spec?.profile), F().tookText(detail)].filter(Boolean).join(" · ");
      return [
        h("div", {class: "lw-sechead"}, h("h2", {text: "Training finished"}),
          h("div", {class: "lw-actions"}, h("a", {class: "btn", href: cmp, text: "Compare checkpoints"}),
            chosen ? h("a", {class: "btn primary", href: F().routeHash(it.id, "test"), text: "Test it"}) : h("a", {class: "btn primary", href: cmp, text: "Pick a checkpoint"}))),
        chosen ? null : h("div", {class: "lp-box lw-note", role: "status", text: "Training is done. The last checkpoint is not always the best one: compare a few and mark the one to keep."}),
        h("div", {class: "lw-card lw-sum"}, h("strong", {text: `${P.sh.plural(arts.length, "checkpoint", "checkpoints")} saved`}), sub ? h("small", {text: sub}) : null),
        h("h2", {class: "lw-runs-h", text: "Checkpoint samples"}),
        C.msg && !gated ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        gated, cards];
    }

    function compare(run, detail) {
      const it = core.P.item, label = F().checkpointLabel, chosen = chosenName(run, it);
      const cks = F().sampleCheckpoints(detail.artifacts || []).reverse();  // oldest left
      const gated = gate(detail.artifacts || []);
      const prompts = C.state?.request?.prompts || F().samplePrompts(it.trigger);
      let table = null;
      if (!gated) {
        const on = a => chosen === a.name ? "is-chosen" : "";
        const head = h("tr", {}, h("td", {}), cks.map(a => h("th", {scope: "col", class: on(a)}, label(a.name), chosen === a.name ? [" ", h("span", {class: "lp-status ok", text: "Chosen"})] : null)));
        const rows = prompts.map((text, pi) => h("tr", {}, h("th", {scope: "row", class: "lw-cmp-pr"}, h("span", {class: "mono", text})),
          cks.map(a => { const m = F().sampleImages(C.state, a.name, prompts.length)[pi]; return h("td", {class: on(a)}, m
            ? h("a", {href: m.url, target: "_blank", rel: "noopener"}, h("img", {src: m.url, alt: `${label(a.name)}, prompt ${pi + 1}`, loading: "lazy"}))
            : miss("lw-cmp-im")); })));
        const foot = h("tr", {}, h("td", {}), cks.map(a => h("td", {class: on(a)}, h("button", {type: "button", class: "btn", disabled: chosen === a.name, text: chosen === a.name ? "Chosen" : "Use this checkpoint", "aria-label": `Use ${label(a.name)}`, on: {click: () => opts.pick(run, a)}}))));
        table = h("div", {class: "lw-cmpwrap"}, h("table", {class: "lw-cmp"}, h("thead", {}, head), h("tbody", {}, rows), h("tfoot", {}, foot)));
      }
      return [
        h("nav", {class: "lw-crumb", "aria-label": "Back"}, h("a", {href: F().routeHash(it.id, "train"), text: "‹ Back to the run"})),
        h("div", {class: "lw-sechead"}, h("h2", {text: "Compare checkpoints"}),
          chosen ? h("a", {class: "btn primary", href: F().routeHash(it.id, "test"), text: `Test ${label(chosen)}`}) : null),
        h("p", {class: "lw-lead", text: `Same 3 prompts and seeds on each checkpoint. Early ones are loose; later ones follow your subject more tightly but can overcook. Pick where it looks like ${it.kind === "style" ? "the style" : "your subject"} without losing variety.`}),
        C.msg && !gated ? h("p", {class: "lp-err", role: "alert", text: C.msg}) : null,
        gated, table];
    }
    return {setRun, poll, finished, compare};
  }
  return {controller};
};
