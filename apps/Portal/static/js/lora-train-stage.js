// LoRA page (v6): the Train stage, with the start form, the checks and the list of runs. Loaded before lora-page.js.
// lora-page.js calls window.loraTrainStage(core) with its page state. It reads the page through core.P, never a copy.
window.loraTrainStage = function (core) {
  const {send, fill, F, refresh, patch, confirmDialog, runsDone, bounded, startPull, getBases, defaultBase, PULL_LIVE} = core;
  const P = new Proxy({}, {get: (_, key) => core.P?.[key], set: (_, key, value) => { core.P[key] = value; return true; }});
  // "cur() !== page" compares the page object: use the real one.
  const cur = () => core.P;
  const ago = iso => {
    const t = Date.parse(iso || "");
    if (!t) return "";
    const s = Math.max(0, (Date.now() - t) / 1000);
    for (const [size, name] of [[31536000, "year"], [2592000, "month"], [86400, "day"], [3600, "hour"], [60, "minute"]]) if (s >= size) { const n = Math.floor(s / size); return `${n} ${name}${n === 1 ? "" : "s"} ago`; }
    return "just now";
  };
  // The last line of a run's log: the real reason when the run has no error text.
  const lastLine = detail => [...(detail?.lines || [])].reverse().find(l => String(l).trim() && String(l).length < 300) || "";

  // ---- Train stage ----
  function trainStage() {
    const page = cur();  // An answer for an older page must not write into the page shown now.
    const {h, svg} = P.sh;
    const S = {profile: "regular", base: P.item.base_model || "", bases: P.bases || [], pf: null, pfError: "", gpu: null, runs: null, runsError: "", details: {}, open: {}, error: "", msg: "", starting: false, lastKey: "",
      est: null, estFor: "", estError: "", estErrorFor: "", hw: {}, sug: null, sugNote: "", timer: 0, estSeq: 0, estSent: "", pfSeq: 0, pull: null, pullSeq: 0};
    if (!S.base) S.base = (defaultBase(S.bases) || {}).id || "";
    const startEl = h("div", {class: "lw-start"}), activeEl = h("div", {class: "lw-active"}), runsEl = h("div", {class: "lw-runs"});
    const el = h("div", {class: "lw-train"}, activeEl, startEl, runsEl);
    const done = runsDone({page, redraw: () => drawAll(), pick: (run, art) => pick(run, art), testIt: (run, art) => testIt(run, art)});
    const finishedRun = () => F().finishedRun(S.runs, item());
    const item = () => P.item;
    const family = () => item().family || "sdxl";
    const hardware = () => F().hardwareBody(family(), S.hw);
    const problems = () => F().hardwareProblems(family(), S.hw);
    const spec = () => F().startRunBody({...item(), base_model: S.base}, {profile: S.profile, base_model: S.base, hardware: hardware()});
    const estBody = () => F().estimateBody({...item(), base_model: S.base}, {profile: S.profile, base_model: S.base, hardware: hardware()});
    const estKey = () => F().estimateKey(estBody());
    // The estimate state for the card now on screen. An answer counts only when it was asked for the same body.
    const estState = () => Object.keys(problems()).length ? "invalid" : S.estErrorFor === estKey() && S.estError ? "error" : S.est && S.estFor === estKey() ? "ok" : "pending";
    async function estimate() {
      const page = cur();
      if (Object.keys(problems()).length || !F().captionsDone(item())) return;
      // The same body can be asked twice (base A, B, A): only the newest answer counts.
      const key = estKey(), body = estBody(), seq = ++S.estSeq;
      S.estSent = key;
      try {
        const answer = await send(P.screen, "/api/training/estimate", "POST", body);
        if (cur() !== page || !page.screen.active || key !== estKey() || seq !== S.estSeq) return;
        S.est = answer; S.estFor = key; S.estError = ""; S.estErrorFor = "";
      } catch (error) {
        if (cur() !== page || !page.screen.active || key !== estKey() || seq !== S.estSeq) return;
        S.est = null; S.estFor = ""; S.estError = P.sh.errorText(error); S.estErrorFor = key;
      }
      drawStart();
    }
    async function suggest() {
      const page = cur(), profile = S.profile, base = S.base;
      if (!F().captionsDone(item())) return;
      try {
        const out = await send(P.screen, "/api/training/recommendation", "POST", F().startRunBody({...item(), base_model: base}, {profile, base_model: base}));
        if (cur() !== page || !page.screen.active || profile !== S.profile || base !== S.base) return;
        S.gpu = out.gpu; S.sug = out.settings; S.sugNote = out.measured ? "Suggested from a run measured on this GPU." : "Suggested for this GPU.";
      } catch (e) { if (cur() !== page || !page.screen.active) return; S.sug = null; S.sugNote = ""; }
      drawAdvanced(); drawStart();
    }
    const advBox = h("details", {class: "lw-adv"});
    const advInputs = {}, advErrors = {};
    function buildAdvanced() {
      const fields = F().hardwareFields(family());
      const note = h("p", {class: "lw-adv-note"}), reset = h("button", {type: "button", class: "btn lp-quiet", text: "Reset", hidden: true, on: {click: () => { S.hw = {}; drawAdvanced(); drawStart(); estimate(); }}});
      advBox.noteEl = note; advBox.resetEl = reset;
      advBox.append(h("summary", {}, "Advanced"), h("div", {class: "lw-adv-b"},
        h("div", {class: "lw-adv-f"}, fields.map(f => {
          const id = `lw-hw-${f.key}`;
          const input = h("input", {class: "lw-input", id, type: "number", inputmode: "numeric", min: String(f.min), max: String(f.max), step: "1", "aria-describedby": `${id}-e`, on: {input: () => {
            S.hw[f.key] = input.value; drawAdvanced(); drawStart(); clearTimeout(S.timer); S.timer = page.screen.timeout(estimate, 300); }}});
          const err = h("small", {class: "lp-err", id: `${id}-e`, role: "alert"});
          advInputs[f.key] = input; advErrors[f.key] = err;
          return h("div", {class: "lw-field lw-adv-i"}, h("label", {for: id, class: "lw-label"}, f.label, h("span", {class: "tipw"}, h("button", {type: "button", class: "tip", "aria-label": `About ${f.label}`, "aria-describedby": `${id}-t`}), h("span", {class: "tipp", id: `${id}-t`, role: "tooltip", text: f.tip}))), input, err);
        })), note, reset));
    }
    function drawAdvanced() {
      const bad = problems();
      for (const f of F().hardwareFields(family())) {
        const input = advInputs[f.key];
        // The suggestion is a hint, never a value: an empty field runs with the preset's own setting.
        if (S.hw[f.key] === undefined) input.value = "";
        input.placeholder = S.sug?.[f.key] != null ? `${S.sug[f.key]} suggested` : "Preset";
        input.setAttribute("aria-invalid", bad[f.key] ? "true" : "false");
        advErrors[f.key].textContent = bad[f.key] || "";
      }
      const custom = Object.keys(hardware()).length > 0;
      advBox.noteEl.textContent = custom ? "Your values make a custom run. Empty fields use the preset." : S.sug ? `Empty fields use the preset. ${S.sugNote} Type a value to make a custom run.` : "Empty fields use the preset. Suggested values did not load.";
      advBox.resetEl.hidden = !Object.values(S.hw).some(v => String(v).trim() !== "");
      advBox.classList.toggle("is-custom", custom);
    }
    buildAdvanced();
    const activeRun = () => (S.runs || []).find(r => ["queued", "running", "stopping"].includes(r.status));

    // The running download of the base model, from GET /api/models/pulls. A failed read means no download is shown.
    // The newest job of the base model, any state. null: no job, or the read failed or timed out.
    async function basePull(id) {
      if (!id || (S.bases || []).find(b => b.id === id)?.installed !== false) return null;
      try {
        const jobs = (await bounded(page.screen, "base-pull", 8000, "/api/models/pulls")).jobs;
        return (Array.isArray(jobs) ? jobs : []).find(j => j && typeof j === "object" && j.name === id) || null;
      } catch (error) { return null; }
    }
    const pullLive = () => !!S.pull && PULL_LIVE.includes(S.pull.state);
    // Reads the pull again. When it ended, the base models are read again and the checks run again, so Start unlocks.
    async function pullTick() {
      const seq = ++S.pullSeq, base = S.base, was = pullLive();
      const job = await basePull(base);
      if (cur() !== page || !page.screen.active || seq !== S.pullSeq || base !== S.base) return;
      const same = JSON.stringify(job) === JSON.stringify(S.pull);
      S.pull = job;
      if (was && (!job || job.state === "done")) {
        const fresh = await getBases(page.screen, item().family);
        if (cur() !== page || !page.screen.active || base !== S.base) return;
        if (fresh) S.bases = fresh;
        drawStart(); checks(); return;
      }
      if (!same) drawStart();
    }
    let pulling = "", pullMessage = "";
    async function getRequired(id) {
      if (pulling) return;
      pulling = id; pullMessage = ""; drawStart();
      try {
        let job = await startPull(page.screen, id);
        while (PULL_LIVE.includes(job.state)) {
          if (cur() !== page || !page.screen.active) return;
          pullMessage = `Downloading ${id}${Number.isFinite(job.progress_pct) ? " · " + job.progress_pct + "%" : "…"}`;
          drawStart();
          await new Promise(resolve => page.screen.timeout(resolve, 3000));
          job = await bounded(page.screen, "required-pull", 8000, `/api/models/${encodeURIComponent(id)}/pull/status`);
        }
        if (job.state !== "done") throw new Error(job.error || job.last_line || "Download stopped. Try again.");
        pullMessage = "";
        if (cur() !== page || !page.screen.active) return;
        const bases = await getBases(page.screen, family());
        if (bases) S.bases = bases;
      } catch (error) { pullMessage = page.sh.errorText(error); }
      if (cur() !== page || !page.screen.active) return;
      pulling = ""; checks(); estimate(); drawStart();
    }
    async function checks() {
      if (!F().captionsDone(item())) return;
      const seq = ++S.pfSeq;  // A preflight for an older base model must not show on the new one.
      try {
        const pf = await send(P.screen, "/api/training/preflight", "POST", spec());
        if (cur() !== page || !page.screen.active || seq !== S.pfSeq) return;
        S.pf = pf; S.pfError = "";
      } catch (error) { if (cur() !== page || !page.screen.active || seq !== S.pfSeq) return; S.pf = null; S.pfError = P.sh.errorText(error); S.pull = null; }
      drawStart();
      suggest();
      if (S.pf) pullTick();
    }
    async function loadRuns() {
      try {
        const out = item().output_names[0];
        const all = (await P.screen.json(`/api/training/runs?search=${encodeURIComponent(out)}&limit=100`)).runs || [];
        S.runs = F().numberRuns(all, out).reverse(); S.runsError = "";
        const act = S.runs.find(r => ["queued", "running", "stopping"].includes(r.status));
        const open = S.runs.find(r => r.status === "succeeded");
        const failed = S.runs.find(r => r.status === "failed" && !r.error);
        for (const run of [failed, act, open && S.open[open.id] !== false ? open : null, ...S.runs.filter(r => S.open[r.id])]) if (run && (run === act || !S.details[run.id])) await loadDetail(run.id);
      } catch (error) { if (cur() !== page || !page.screen.active) return; S.runsError = P.sh.errorText(error); if (!S.runs) S.runs = []; }
      if (cur() !== page || !page.screen.active) return;
      drawAll();
    }
    async function loadDetail(id) {
      try { S.details[id] = await P.screen.json(`/api/training/runs/${id}`); } catch (error) { if (cur() !== page || !page.screen.active) return; S.details[id] = {error: P.sh.errorText(error)}; }
    }

    function presets() {
      const state = estState();
      return h("div", {class: "lw-presets", role: "radiogroup", "aria-label": "Preset"}, F().PROFILES.map(p => {
        const on = S.profile === p.id, v = F().presetView(p.id, S.est, state, S.estError);
        const pick = () => { if (S.profile === p.id) return; S.profile = p.id; S.sug = null; drawAdvanced(); drawStart(); suggest(); };
        const tipId = `lw-pt-${p.id}`;
        return h("div", {role: "radio", tabindex: "0", class: `lw-preset${on ? " is-on" : ""}`, "aria-checked": String(on), "data-profile": p.id, on: {click: pick, keydown: e => { if (e.target === e.currentTarget && (e.key === " " || e.key === "Enter")) { e.preventDefault(); pick(); } }}},
          h("div", {class: "lw-preset-n"}, h("strong", {text: p.label}), p.badge ? h("span", {class: "lw-badge", text: p.badge}) : null),
          v.time ? h("div", {class: "lw-preset-t", text: v.time}) : h("div", {class: "lw-preset-q", text: v.quiet}),
          v.detail ? h("small", {class: "lw-preset-d", text: v.detail}) : null,
          h("small", {text: p.note}),
          v.tip ? h("span", {class: "tipw lw-preset-i", on: {click: e => e.stopPropagation(), keydown: e => e.stopPropagation()}}, h("button", {type: "button", class: "tip", "aria-label": `About the ${p.label} estimate`, "aria-describedby": tipId}), h("span", {class: "tipp", id: tipId, role: "tooltip", text: v.tip})) : null);
      }));
    }
    function baseSelect() {
      if (!S.bases.length) return null;
      const select = h("select", {class: "lw-select", id: "lw-base", "aria-label": "Base model", on: {change: () => { S.base = select.value; S.pf = null; S.pull = null; S.pullSeq++; S.sug = null; drawAdvanced(); drawStart(); checks(); estimate(); }}},
        S.bases.map(b => h("option", {value: b.id, text: `${b.label}${b.installed ? "" : " (not installed)"}`, selected: b.id === S.base})));
      select.value = S.base;
      return h("div", {class: "lw-field"}, h("label", {for: "lw-base", class: "lw-label", text: "Base model"}), select);
    }
    function drawStart() {
      const it = item();
      if (!F().captionsDone(it) && !F().hasCheckpoint(it)) { startEl.replaceChildren(); return; }
      if (activeRun() || F().runActive(it)) { startEl.replaceChildren(); return; }
      if (finishedRun() && !S.showStart) {
        fill(startEl, h("div", {class: "lw-sechead"}, h("h2", {text: "Start another run"}), h("button", {type: "button", class: "btn", id: "lw-start-another", text: "Start another run", on: {click: () => { S.showStart = true; drawStart(); document.getElementById("lw-start")?.focus(); }}})));
        return;
      }
      const state = estState();
      const order = {gpu: 0, base: 1, captions: 2, trigger: 3, disk: 4};
      const estCards = F().estimateCards(it, state === "ok" ? S.est : null, state === "error" ? S.estError : "", S.profile);
      const cards = [...F().checkCards({...it, base_model: S.base}, S.pf, S.bases, S.gpu, S.pfError, S.pull), ...(state === "invalid" ? [] : estCards)].sort((a, b) => order[a.id] - order[b.id]);
      const missing = (S.pf?.missing || []).map(m => m.model_name);
      const downloads = [...new Set(missing)].filter(id => id && !(id === S.base && pullLive()));
      const estBlock = F().estimateBlockers(state === "ok" ? S.est : null, problems());
      const blockers = [...F().startBlockers({...it, base_model: S.base}, S.pf, S.bases), ...estBlock];
      const view = F().presetView(S.profile, S.est, state, S.estError);
      const focus = document.activeElement, spot = advBox.contains(focus) && focus.matches("input") ? [focus.id, focus.selectionStart] : null;
      const failed = it.latest_run?.status === "failed";
      const start = h("button", {type: "button", class: "btn primary lw-go", id: "lw-start", disabled: S.starting || estBlock.length > 0 || (blockers.length > 0 && !S.pfError && !!S.pf), text: S.starting ? "Starting…" : F().startLabel(S.profile, view), on: {click: startRun}});
      fill(startEl, 
        h("div", {class: "lw-sechead"}, h("h2", {text: (S.runs || []).length ? "Start another run" : "Start a run"}), start),
        presets(), advBox, baseSelect(),
        h("div", {class: "lw-checks-h"}, h("h3", {class: "lw-sub", text: "Before it starts"}), h("span", {class: "lw-faint", text: S.pf ? "checked just now" : ""})),
        h("div", {class: "lw-checks"}, cards.map(c => h("div", {class: `lw-check is-${c.tone}`, "data-check": c.id}, h("span", {class: "lw-check-i", "aria-hidden": "true"}, c.tone === "ok" ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>') : c.tone === "warn" ? svg('<path d="M12 8v5M12 16.5v.01"/>') : svg('<circle cx="12" cy="12" r="3"/>')), h("div", {}, h("strong", {text: c.title}), h("p", {}, c.word ? h("span", {class: "mono", text: c.word}) : null, c.word ? " " : "", c.text))))),
        ...downloads.map(id =>
          h("button", {type: "button", class: "btn", text: `Download ${id}`, disabled: !!pulling, on: {click: () => getRequired(id)}})),
        pullMessage ? h("p", {class: "lp-note", role: "status", text: pullMessage}) : null,
        blockers.length && (S.pf || estBlock.length) ? h("p", {class: "lw-why", text: blockers.join(" ")}) : null,
        S.error ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null,
        failed && !S.error ? null : null);
      if (spot) { const input = document.getElementById(spot[0]); if (input) { input.focus(); try { input.setSelectionRange(spot[1], spot[1]); } catch (e) { /* number inputs have no selection */ } } }
    }
    async function startRun() {
      if (S.starting) return;
      S.starting = true; S.error = ""; drawStart();
      try {
        await send(P.screen, "/api/training/runs", "POST", spec());
        S.starting = false; S.runs = null;
        await refresh();
        await loadRuns();
      } catch (error) { if (cur() !== page || !page.screen.active) return; S.starting = false; S.error = P.sh.errorText(error); drawStart(); }
    }
    async function stopRun(run) {
      const page = cur();
      const ok = await confirmDialog("Stop this run?", "Checkpoints that are saved stay in your workspace.", "Stop run", true);
      if (!ok || cur() !== page || !page.screen.active) return;
      try { await send(P.screen, `/api/training/runs/${run.id}/cancel`, "POST", {}); await refresh(); await loadRuns(); }
      catch (error) { if (cur() !== page || !page.screen.active) return; S.error = P.sh.errorText(error); drawAll(); }
    }
    async function pick(run, art) {
      S.msg = ""; S.error = "";
      try { await patch(F().pickBody(run.id, art.name)); S.msg = `“${F().checkpointLabel(art)}” of run ${run.number} is now the checkpoint of this LoRA.`; }
      catch (error) { if (cur() !== page || !page.screen.active) return; S.error = P.sh.errorText(error); }
      drawAll();
    }
    function testIt(run, art) {
      P.testPick = {run_id: run.id, name: art.name};
      window.loraTestPick = P.testPick;
      P.ctx.go(F().routeHash(P.item.id, "test"));
    }

    function runCard(run) {
      const detail = S.details[run.id], it = item();
      const active = ["queued", "running", "stopping"].includes(run.status);
      const arts = F().sortCheckpoints(detail?.artifacts || []);
      // The finished view shows the newest run's checkpoints already: its row stays closed until opened.
      const isOpen = S.open[run.id] ?? (run.status === "succeeded" && run === (S.runs || []).find(r => r.status === "succeeded") && run !== finishedRun());
      const head = h("div", {class: "lw-run-h"},
        h("span", {class: `lp-status ${F().runTone(run)}`, text: F().runStatusText(run)}),
        h("div", {class: "lw-run-t"}, h("strong", {text: `Run ${run.number} · ${F().profileLabel(run.spec?.profile)}`}),
          h("small", {text: [run.status === "succeeded" ? `${P.sh.plural(arts.length || 0, "checkpoint", "checkpoints")}` : "", run.finished_at ? ago(run.finished_at) : run.created_at ? `started ${ago(run.created_at)}` : ""].filter(Boolean).join(" · ")})),
        active ? h("button", {type: "button", class: "btn", text: "Stop", "aria-label": `Stop run ${run.number}`, on: {click: () => stopRun(run)}}) : null,
        run.status === "succeeded" ? h("button", {type: "button", class: "btn", "aria-expanded": String(isOpen), text: isOpen ? "Hide checkpoints" : "Checkpoints", on: {click: async () => { S.open[run.id] = !isOpen; if (!isOpen && !S.details[run.id]) { drawAll(); await loadDetail(run.id); } drawAll(); }}}) : null);
      const body = [];
      if (active) {
        const pct = run.progress ?? (it.latest_run?.id === run.id ? it.latest_run.progress : null);
        body.push(h("div", {class: "lp-run"}, h("div", {class: "lp-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": pct == null ? null : String(Math.round(pct)), "aria-label": `Run ${run.number} progress`}, h("span", {style: `width:${pct == null ? 4 : Math.max(2, Math.min(100, pct))}%`})),
          h("span", {class: "lp-run-t", text: F().runProgressText({...run, progress: pct}, detail)})));
      }
      if (run.status === "failed") body.push(h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "This run failed."}), h("p", {text: run.error || lastLine(detail) || "The trainer stopped with an error."}), h("p", {class: "lw-faint", text: "Check the captions and the base model, then start again."})));
      if (run.status === "succeeded" && isOpen) {
        if (!detail) body.push(h("p", {class: "lp-note", text: "Loading checkpoints…"}));
        else if (detail.error) body.push(h("p", {class: "lp-err", role: "alert", text: detail.error}));
        else if (!arts.length) body.push(h("p", {class: "lp-note", text: "This run left no checkpoint files."}));
        else body.push(h("ul", {class: "lw-cps"}, arts.map(art => {
          const chosen = it.checkpoint?.chosen && it.checkpoint.run_id === run.id && it.checkpoint.name === art.name;
          return h("li", {class: `lw-cp${chosen ? " is-chosen" : ""}`, "data-checkpoint": art.name},
            h("div", {class: "lw-cp-t"}, h("strong", {text: F().checkpointLabel(art)}), chosen ? h("span", {class: "lp-status ok", text: "Chosen"}) : null, h("small", {class: "mono", text: `${art.name} · ${window.formatBytes(art.size_bytes)}`})),
            h("div", {class: "lw-cp-a"}, chosen ? null : h("button", {type: "button", class: "btn", text: "Use this checkpoint", "aria-label": `Use ${F().checkpointLabel(art)} of run ${run.number}`, on: {click: () => pick(run, art)}}),
              detail.comparison_unavailable ? null : h("button", {type: "button", class: "btn", text: "Test this checkpoint", "aria-label": `Test ${F().checkpointLabel(art)} of run ${run.number}`, on: {click: () => testIt(run, art)}})));
        })));
      }
      return h("div", {class: "lw-run", "data-run": run.id}, head, body);
    }
    function drawRuns() {
      const done = (S.runs || []).find(r => r.status === "succeeded");
      fill(runsEl, 
        h("h2", {class: "lw-runs-h", text: "Runs"}),
        S.msg ? h("div", {class: "lp-box lp-box-ok", role: "status", text: S.msg}) : null,
        S.error && !startEl.childNodes.length ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null,
        S.runs == null ? h("p", {class: "lp-note", text: "Loading runs…"}) : S.runsError ? h("p", {class: "lp-err", role: "alert", text: S.runsError}) : !S.runs.length ? h("p", {class: "lp-note", text: "No runs yet. Your first run shows here."}) : h("div", {class: "lw-runlist"}, S.runs.map(runCard)),
        done && !item().checkpoint?.chosen ? h("p", {class: "lp-note", text: "Pick the checkpoint you like best. Test it first if you are not sure."}) : null);
    }
    function drawAll() {
      if (cur() !== page || !page.screen.active) return;
      const focus = document.activeElement, spot = el.contains(focus) ? [focus.id, focus.getAttribute?.("data-focus")] : [];
      const wrap = el.querySelector?.(".lw-cmpwrap"), scroll = wrap ? wrap.scrollLeft : 0;
      const fin = finishedRun(), detail = fin && S.details[fin.id];
      done.setRun(fin);
      // A failed "Use this checkpoint" shows here: the start form, when open, shows its own S.error.
      const err = S.error && !S.showStart ? h("p", {class: "lp-err", role: "alert", text: S.error}) : null;
      const body = !detail ? h("p", {class: "lp-note", text: "Loading checkpoints…"}) : detail.error ? h("p", {class: "lp-err", role: "alert", text: detail.error}) : null;
      if (!fin) { fill(el, activeEl, startEl, runsEl); activeEl.replaceChildren(); drawStart(); drawRuns(); }
      else if (P.route.sub === "compare") { fill(el, activeEl); fill(activeEl, err, body || done.compare(fin, detail)); }
      else { fill(el, activeEl, runsEl, startEl); fill(activeEl, err, body || done.finished(fin, detail)); drawStart(); drawRuns(); }
      const again = (spot[0] && document.getElementById(spot[0])) || (spot[1] && el.querySelector?.(`[data-focus="${spot[1]}"]`));
      if (again && again !== document.activeElement) again.focus({preventScroll: true});
      const fresh = el.querySelector?.(".lw-cmpwrap");
      if (fresh && scroll) fresh.scrollLeft = scroll;
    }
    return {el, start: () => { drawAdvanced(); drawAll(); checks(); estimate(); loadRuns(); P.screen.poll(() => done.poll(), 2500); P.screen.poll(() => pullLive() ? pullTick() : null, 3000); }, update: it => {
      const key = `${it.latest_run?.id}:${it.latest_run?.status}:${it.latest_run?.progress}:${it.checkpoint?.name}:${it.checkpoint?.chosen}`;
      if (key !== S.lastKey) { S.lastKey = key; if (!S.starting) loadRuns(); }
      // A new item can change the estimate body (its trigger word, family or dataset): ask again for the new one.
      if (S.estSent !== estKey()) estimate();
    }};
  }
  return {trainStage};
};
