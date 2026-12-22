// LoRA page (v6): the generate form and the Dataset stage while images are made from a description.
// lora-page.js calls window.loraBuildStage(core) with its page state. Loaded before lora-page.js.
window.loraBuildStage = function (core) {
  const {send, fill, dsLabel, setItem, refresh, F} = core;
  const P = new Proxy({}, {get: (_, key) => core.P?.[key], set: (_, key, value) => { core.P[key] = value; return true; }});
  // "cur() !== page" compares the page object: use the real one.
  const cur = () => core.P;
  // ---- Dataset stage while images are made from a description ----
  const BUILD_ICON = {check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>', redo: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>', pause: '<path d="M9 5v14M15 5v14"/>', play: '<path d="M7 4l13 8-13 8z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', alert: '<path d="M12 8v5M12 16.5v.01"/><circle cx="12" cy="12" r="9.5"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>'};
  const jobImage = (id, file) => `/api/dataset-builder/jobs/${id}/images/${encodeURIComponent(file)}`;

  // The generate form: a description, a count and a style. g is the form state; the caller owns where it shows.
  // It works out what the first build needs from /preflight. A warning there never stops Start: the server downloads missing models itself.
  function genState(extra = {}) { return {prompt: "", count: "30", style: "photo", pf: null, hourly: null, pfError: "", pfSeq: 0, ...extra}; }
  async function loadPreflight(g, page, redraw) {
    const seq = ++g.pfSeq, style = g.style;
    g.pf = null; g.hourly = null; g.pfError = ""; redraw();
    // The pod price is optional: off RunPod, or when the read fails, the cost row is left out.
    page.screen.json("/api/runpod/status").then(r => r?.hourly_usd, () => null).then(hourly => {
      if (cur() !== page || !page.screen.active || seq !== g.pfSeq) return;
      g.hourly = hourly; redraw();
    });
    try {
      const pf = await page.screen.json(`/api/dataset-builder/preflight?source=prompt&style=${encodeURIComponent(style)}`);
      if (cur() !== page || !page.screen.active || seq !== g.pfSeq) return;
      g.pf = pf;
    } catch (error) { if (cur() !== page || !page.screen.active || seq !== g.pfSeq) return; g.pfError = P.sh.errorText(error); }
    redraw();
  }
  function genFields(g, ids, onChange, opts = {}) {
    const {h} = P.sh;
    const prompt = h("textarea", {class: "lw-input lw-prompt", id: `${ids}-prompt`, rows: "3", maxlength: "2000", placeholder: "A woman in her early 30s, dark wavy hair, natural light", "aria-label": "Describe your subject", on: {input: () => { g.prompt = prompt.value; onChange(); }}});
    prompt.value = g.prompt;
    const note = h("small", {class: "lw-faint", id: `${ids}-count-note`});
    const count = h("input", {type: "number", class: "lw-input lw-count-in", id: `${ids}-count`, min: "4", max: "100", step: "1", inputmode: "numeric", "aria-describedby": `${ids}-count-note`, on: {input: () => { g.count = count.value; paint(); onChange(); }}});
    count.value = g.count;
    const style = h("select", {class: "lw-select lw-style-in", id: `${ids}-style`, "aria-label": "Style of the first look", on: {change: () => { g.style = style.value; onChange(); core.P && loadPreflight(g, core.P, onChange); }}}, h("option", {value: "photo", text: "Photo"}), h("option", {value: "illustration", text: "Illustration"}));
    style.value = g.style;
    function paint() {
      const bad = F().countProblem(g.count), eta = !bad ? F().buildEta(Number(g.count), null) : null;
      note.className = bad ? "lp-err" : "lw-faint";
      note.textContent = bad || [F().countNote(g.count), `${eta.text} to make, based on ${eta.basis}.`].filter(Boolean).join(" ");
    }
    paint();
    let pf = null;
    const problems = Array.isArray(g.pf?.problems) ? g.pf.problems.filter(m => typeof m === "string") : [];
    const view = g.pf ? F().preflightView(g.pf, {count: F().countProblem(g.count) ? 0 : Number(g.count), hourly_usd: g.hourly}) : null;
    if (g.pfError) pf = h("p", {class: "lp-note", role: "status", text: `Could not check what is needed. ${g.pfError} You can still start.`});
    else if (!g.pf) pf = h("p", {class: "lp-note", role: "status", text: "Checking what is needed…"});
    else if (view.kind === "download") pf = h("div", {class: "lw-dl", role: "status"}, h("strong", {text: view.title}), h("small", {class: "lw-faint", text: view.sub}),
      h("ul", {class: "lw-dl-rows"}, view.rows.map(r => h("li", {}, h("span", {}, h("b", {text: r.name}), r.why ? h("small", {class: "lw-faint", text: r.why}) : null), h("span", {class: "lw-dl-size", text: r.size})))),
      h("dl", {class: "lw-dl-lines"}, view.lines.flatMap(l => [h("dt", {text: l.label}), h("dd", {class: l.tone === "bad" ? "lp-err" : "", text: l.text})])));
    else if (problems.length) pf = h("p", {class: "lp-note", role: "status", text: `${problems.join(" ")} Start may fail until this is fixed.`});
    else pf = h("div", {class: "lw-dl", role: "status"}, h("p", {class: "lp-note", text: view.text}), view.lines.length ? h("dl", {class: "lw-dl-lines"}, view.lines.flatMap(l => [h("dt", {text: l.label}), h("dd", {text: l.text})])) : null);
    return h("div", {class: "lw-gen"},
      h("div", {class: "lw-field lw-field-first"}, h("label", {class: "lw-label", for: `${ids}-prompt`, text: "Describe your subject"}), prompt,
        h("small", {class: "lw-faint", text: "We make 4 takes of this look. You pick one, check 3 trial images, then we make the rest."})),
      h("div", {class: "lw-row2"},
        h("div", {class: "lw-field"}, h("label", {class: "lw-label", for: `${ids}-count`, text: "How many images?"}), count, note),
        opts.noStyle ? null : h("div", {class: "lw-field"}, h("label", {class: "lw-label", for: `${ids}-style`, text: "Look of the takes"}), style)),
      pf);
  }
  const genReady = g => !!g.prompt.trim() && !F().countProblem(g.count);

  // Whose build is running now: the LoRA of the active job in GET /jobs. null when it cannot be told.
  // It has its own read with a 10 s end, so a hung GET /jobs never holds a button or a page. A timeout gives no owner.
  async function activeBuilder(page) {
    const read = page.screen.latest("active-builder");
    const timer = setTimeout(() => read.dispose(), 10000);
    try {
      const jobs = await read.json("/api/dataset-builder/jobs");
      const running = (Array.isArray(jobs) ? jobs : []).filter(j => j && F().BUILD_RUNNING.includes(j.status));
      // A job with no LoRA fills a dataset made on its own page: it links to the exact folder it saves into.
      // Its name and folder are checked like the server's BuildSpec before they go into a link.
      const folder = j => typeof j.spec?.dataset === "string" ? j.spec.dataset : `1_${j.spec?.name}`;
      const own = running.find(j => !j.lora_id && !j.spec?.lora_id && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(j.spec?.name || "") && /^[0-9]{1,6}_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(folder(j)));
      const live = running.find(j => /^[a-f0-9]{32}$/.test(j.lora_id || ""));
      if (!live) return own ? {id: null, name: `The dataset “${own.spec.name}”`, href: `#datasets/${encodeURIComponent(folder(own))}`} : null;
      let name = "";
      try { name = (await read.json(`/api/lora-library/${live.lora_id}`))?.name || ""; } catch (error) { /* the link still works */ }
      return {id: live.lora_id, name: name || "another LoRA"};
    } catch (error) { return null; }
    finally { clearTimeout(timer); }
  }
  // Make the job for a LoRA. The dataset name is the LoRA's output name; a name in use gets _2, _3 … Both a list and a 409 can say "taken".
  // A host with no LoRA gives core.buildSpec(g): the dataset's own name is the one name, so nothing is renamed.
  async function startBuild(page, item, g) {
    if (core.buildSpec) {
      const body = new FormData();
      body.append("spec", JSON.stringify(core.buildSpec(g)));
      try { return await page.screen.json("/api/dataset-builder/jobs", {method: "POST", body}); }
      catch (error) { throw new Error(F().buildErrorText(cur()?.sh.errorText(error) || String(error?.message || error), null)); }
    }
    let taken = [];
    try { const list = await page.screen.json("/api/datasets"); if (Array.isArray(list)) taken = list.map(d => dsLabel(d.name)); } catch (error) { /* the server still refuses a name in use when it saves */ }
    let name = F().buildName(item, taken);
    for (let attempt = 0; ; attempt++) {
      const body = new FormData();
      body.append("spec", JSON.stringify(F().buildBody(item, g, name)));
      try { return await page.screen.json("/api/dataset-builder/jobs", {method: "POST", body}); }
      catch (error) {
        const text = cur()?.sh.errorText(error) || String(error?.message || error);
        if (attempt < 3 && /name.*(taken|exists|in use)|already exists/i.test(text) && !/already running/i.test(text)) { taken.push(name); name = F().buildName(item, taken); continue; }
        throw new Error(F().buildErrorText(text, null));
      }
    }
  }

  function buildStage(jobId) {
    const page = cur(), loraId = P.item.id, sent = {jobId, loraId};
    const {h, svg} = P.sh;
    const S = {job: null, busy: "", error: "", loadError: "", okAt: 0, fails: 0, writes: 0, take: "", pace: F().newPace(), sig: "", dead: false, savedSeen: false, reading: 0, who: null};
    const el = h("section", {class: "lw-card lw-build", "aria-label": "Dataset"});
    const api = `/api/dataset-builder/jobs/${jobId}`;
    const live = () => !S.dead && cur() === page && page.screen.active;
    const keys = new Map();
    const track = (name, node) => { keys.set(name, node); node.setAttribute("data-focus", name); return node; };
    const icon = name => svg(BUILD_ICON[name]);
    // Old after 6 s with no good answer: a failed read, or a read that never came back.
    const stale = () => S.okAt > 0 && Date.now() - S.okAt >= 6000 && (S.fails >= 1 || S.reading > 0);
    const locked = () => !!S.busy;
    // A button that stays focusable while it waits: a disabled one would drop the focus.
    const btn = (focus, cls, label, onClick, o = {}) => track(focus, h("button", {type: "button", class: `btn ${cls}`, "aria-disabled": o.off || locked() ? "true" : null, title: o.title || null, "aria-label": o.aria || null,
      on: {click: () => { if (o.off || locked()) return; onClick(); }}}, o.icon ? icon(o.icon) : null, h("span", {text: label}), ...(o.after || [])));

    // ---- Reads and writes. A read counts only for this job and LoRA, and only when no write came after it started. ----
    function accept(answer) {
      if (!F().jobAnswerFor(sent, answer)) return false;
      const job = F().cleanJob(answer);
      S.job = job; S.okAt = Date.now(); S.fails = 0; S.loadError = "";
      S.pace = F().paceStep(S.pace, {status: job.status, made: F().buildCounts(job).made, at: Date.now()});
      if (job.status === "saved") { if (!S.savedSeen) { S.savedSeen = true; refresh().catch(() => { S.savedSeen = false; }); } }
      else if (live() && P.item.id === loraId) setItem({...P.item, builder: F().builderSummary(job)});
      return true;
    }
    // One read at a time. It ends after 10 s, so a hung read counts as a failed one.
    async function load() {
      const seq = S.writes;
      S.reading++;
      const read = page.screen.latest("build-read");
      const timer = setTimeout(() => read.dispose(), 10000);  // Not page.screen.timeout: its cleanup would pile up until hide().
      try {
        const answer = await read.json(api);
        if (!live() || seq !== S.writes) return;
        if (!accept(answer)) { S.fails++; S.loadError = "ControlPilot sent an answer that is not this build."; }
      } catch (error) {
        if (!live() || seq !== S.writes) return;
        S.fails++; S.loadError = read.active ? P.sh.errorText(error) : "ControlPilot did not answer in time.";
      } finally { S.reading--; clearTimeout(timer); }
      try { draw(); } catch (error) { S.fails++; S.loadError = `The build could not be shown. ${error?.message || error}`; S.job = null; S.sig = ""; try { draw(); } catch (e) { /* the next read tries again */ } }
    }
    async function act(name, fn) {
      if (S.busy) return;
      S.busy = name; S.error = ""; S.who = null; S.writes++; draw();
      let answered = false, owner = false;
      core.P.writes++;  // An older page read must not write the LoRA over this action.
      try { const out = await fn(); if (live() && out && out.id) answered = accept(out); }
      catch (error) {
        if (!live()) return;
        S.error = F().buildErrorText(P.sh.errorText(error), null);
        owner = /already running/i.test(String(error?.message));
      }
      finally { if (cur() === page) core.P.writes++; }
      if (!live()) return;
      S.writes++; S.busy = ""; draw();
      // The buttons are free now. The owner of the running build is looked up after, and its link joins the text.
      if (owner) { const shown = S.error; activeBuilder(page).then(who => { if (live() && who && S.error === shown) { S.error = F().buildErrorText("already running", who); S.who = who; draw(); } }); }
      if (!answered) await load();
    }
    const post = (suffix, body) => send(page.screen, `${api}/${suffix}`, "POST", body || {});
    const patchImage = (x, accepted) => send(page.screen, `${api}/images/${x.slot}`, "PATCH", {accepted, file: x.file});
    const choose = (x, accepted) => act(`keep:${x.slot}`, () => patchImage(x, accepted));
    const redo = x => act(`redo:${x.slot}`, () => post(`images/${x.slot}/regenerate`, {file: x.file}));
    const pause = () => act("pause", async () => { await post("pause"); });
    const resume = () => act("resume", () => post("resume"));
    const useTake = file => act("take", () => post("reference", {file}));
    const makeRest = () => act("make", async () => {
      S.focusAfter = "pause-resume";
      // "Looks right" is your decision: a trial image the check flagged is kept first, then the rest start.
      for (const x of F().trialToKeep(S.job)) await patchImage(x, true);
      return post("approve-trial");
    });
    const redoTrial = () => act("redo-trial", async () => { let out = null; for (const x of F().trialRedoable(S.job)) out = await post(`images/${x.slot}/regenerate`, {file: x.file}); return out; });
    const save = () => act("save", () => post("finish", {files: F().keptFiles(S.job)}));

    // ---- Pieces ----
    const tip = (id, text) => h("span", {class: "tipw"}, track(`tip:${id}`, h("button", {type: "button", class: "tip", "aria-label": "About this", "aria-describedby": id})), h("span", {class: "tipp", id, role: "tooltip", text}));
    const kindWord = () => ({person: "person", style: "style"}[P.item.kind] || "character");

    function slotCard(job, view, actions) {
      const c = F().buildCounts(job), old = stale();
      const trial = job.trial_approved === false, done = c.made;
      const busySlot = job.busy_slot;
      const seg = i => { const x = job.items[i]; return h("i", {class: x?.file ? (x.accepted ? "on" : "chk") : i === busySlot ? "cur" : ""}); };
      const run = (a, b) => Array.from({length: Math.max(0, b - a)}, (_, k) => seg(a + k));
      const pausing = view === "pausing", paused = view === "paused";
      const running = F().BUILD_RUNNING.includes(job.status);
      const left = view === "trial-run" ? 3 - done : c.total - done;
      const checking = !old && view === "trial-run" ? F().checkEta(job) : null;
      // While the CPU checks, only the check time shows; a check with no usable count shows no time.
      const eta = checking ? {text: checking.text, basis: checking.basis} : job.status === "checking" ? null : !old && left > 0 && ["trial-run", "making", "paused", "pausing"].includes(view) && view !== "pausing" ? F().buildEta(left, S.pace) : null;
      const etaId = "lw-eta-tip";
      const pill = pausing ? h("span", {class: "lp-status run"}, icon("clock"), h("span", {text: `Pausing · finishing image ${(busySlot ?? c.made) + 1}`})) : paused ? h("span", {class: "lp-status"}, icon("pause"), h("span", {text: "Paused"})) : null;
      return h("div", {class: `lw-slot${old ? " is-stale" : ""}`, "data-k": "slots"},
        h("div", {class: "lw-slot-top"},
          h("span", {class: "lw-count"}, h("b", {text: `${c.made} made`}), h("span", {class: "lw-dot", "aria-hidden": "true", text: "·"}), `${c.making} making`, h("span", {class: "lw-dot", "aria-hidden": "true", text: "·"}), `${c.left} to make`),
          pill, checking ? h("span", {class: "lp-status run"}, icon("clock"), h("span", {text: `Checking ${Math.min(checking.done + 1, checking.total)} of ${checking.total}`})) : null, h("span", {class: "lw-sp"}),
          eta?.text ? h("span", {class: "lw-eta"}, icon("clock"), h("span", {text: paused ? `${eta.text} if resumed` : `${eta.text} left`}), tip(etaId, `An estimate from ${eta.basis}.`)) : null,
          (running || paused) && !old ? h("span", {class: "lw-safe", text: "● Safe to leave"}) : null,
          actions),
        h("div", {class: "lw-segs", role: "img", "aria-label": `${c.made} of ${c.total} images made`},
          h("div", {class: "lw-sg3"}, h("small", {}, "Trial", tip("lw-trial-tip", "The first 3 images are a trial. Check they look right before we spend hours making the rest.")), h("div", {class: "lw-sr lw-sr3"}, run(0, 3))),
          h("div", {class: "lw-sgr", style: `flex:${Math.max(1, c.total - 3)}`}, h("small", {}, "\u00a0"), h("div", {class: "lw-sr", style: `grid-template-columns:repeat(${Math.max(1, c.total - 3)},1fr)`}, run(3, c.total)))),
        job.message && (running || view === "failed") ? h("p", {class: "lw-build-msg", role: "status", text: job.message}) : null);
    }
    // v6 ds-setup: one row per model with its size and state, a total and the time left. The trial strip has nothing to show yet.
    // A paused, pausing or failed setup keeps this card: the rows show what is done and which download stopped.
    function setupCard(job, view) {
      const d = F().setupView(job), old = stale(), live = view === "setup" && !old, bar = pct => h("div", {class: "lp-bar", "aria-hidden": "true"}, h("span", {style: `width:${Math.max(2, Math.min(100, pct))}%`}));
      const intro = h("p", {class: "lp-note", text: "The first build downloads the models it needs. This happens once. Every LoRA after this reuses them."});
      const pill = view === "pausing" ? h("span", {class: "lp-status run", text: "Pausing setup…"}) : view === "paused" ? h("span", {class: "lp-status"}, icon("pause"), h("span", {text: "Setup paused"})) : null;
      const action = view === "pausing" ? btn("pause-resume", "", "Resume", resume, {icon: "play", off: true, title: "Setup stops in a moment. Then you can resume."}) : pauseButton(job, view);
      const error = view === "failed" ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "Setup stopped."}), h("p", {text: job.message || "A model download failed."}), h("p", {class: "lw-faint", text: "Finished downloads are kept. Try again picks up where it stopped."})) : null;
      const message = !d && job.message && view !== "failed" ? h("p", {class: "lw-build-msg", role: "status", text: job.message}) : null;
      const card = h("div", {class: `lw-slot lw-dlset${old ? " is-stale" : ""}`, "data-k": "slots"},
        h("div", {class: "lw-slot-top"}, h("b", {text: d ? d.title : "Getting the image models ready"}), pill,
          live && d?.eta ? h("span", {class: "lw-eta"}, icon("clock"), h("span", {text: `${d.eta.text} left`}), tip("lw-dl-tip", `An estimate from ${d.eta.basis}.`)) : null,
          h("span", {class: "lw-sp"}), live || view === "paused" && !old ? h("span", {class: "lw-safe", text: "● Safe to leave"}) : null, action),
        d?.pct != null ? h("div", {class: "lw-dlbar", role: "progressbar", "aria-label": "Model downloads", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(d.pct))}, bar(d.pct)) : null,
        d ? h("ul", {class: "lw-dlrows"}, d.rows.map(r => h("li", {class: `is-${r.state}`, "data-k": `dl:${r.id}`},
          h("b", {text: r.name}), r.state === "done" ? h("span", {class: "lw-dlsize"}, r.bytes ? `${F().fmtBytes(r.bytes)} ` : "", h("span", {class: "lp-status ok", text: "Done"})) : h("span", {class: r.state === "failed" ? "lp-err" : "lw-dlsize", text: r.size}),
          r.state === "running" ? bar(r.pct) : null))) : null,
        message, intro);
      return [error, card];
    }
    function pauseButton(job, view) {
      if (view === "paused" || view === "failed") return btn("pause-resume", "primary", view === "failed" ? "Try again" : "Resume", resume, {icon: "play"});
      if (view === "pausing") return btn("pause-resume", "", "Resume", resume, {icon: "play", off: true, title: "It stops after this image. Then you can resume."});
      return btn("pause-resume", "", job.phase === "setup" ? "Pause setup" : "Pause", pause, {icon: "pause"});
    }

    // Open the Gallery viewer over the made images. Without it (the Gallery page is open), the link opens the file.
    const viewer = (job, i) => event => {
      const items = [];
      job.items.forEach((x, n) => { if (x?.file && job.busy_slot !== n && !job.regenerate_slots?.includes(n)) items.push({id: `slot${n}`, name: x.file, file_url: jobImage(job.id, x.file), label: `Image ${n + 1}${n < 3 && x.shot ? ` · ${F().shotLabel(x.shot)}` : ""}`}); });
      const link = event.currentTarget;
      const ok = window.galleryPage?.openViewer?.(items, {screen: page.screen, index: items.findIndex(x => x.id === `slot${i}`), back: () => link.isConnected ? link : document.querySelector(`[data-focus="open:${i}"]`)});
      if (ok) event.preventDefault();
    };
    function tile(job, i, view, nextIdx) {
      const x = job.items[i], busySlot = job.busy_slot;
      const trialLock = job.trial_approved === false && i >= 3;
      if (x?.file && busySlot !== i && !job.regenerate_slots?.includes(i)) {
        const flagged = !x.accepted && !x.user_reviewed && (x.warnings || []).length;
        const reason = x.attempts >= 3 ? "Three attempts used for this image." : "";
        const url = jobImage(job.id, x.file);
        const different = !x.user_reviewed && F().checkSaysDifferent(x);
        const mark = x.accepted && !different ? h("span", {class: "tk", "aria-hidden": "true"}, icon("check")) : flagged || different ? h("span", {class: "tk warn", title: x.warnings.map(F().friendlyWarning).join(" "), "aria-hidden": "true"}, icon("alert")) : x.user_reviewed ? h("span", {class: "tk out", "aria-hidden": "true"}, icon("x")) : null;
        // Grey means you left it out. A flagged image keeps its colour until you decide.
        return h("div", {class: `lw-tile${x.user_reviewed && !x.accepted ? " is-out" : ""}`, "data-slot": String(i), tabindex: "-1"},
          track(`open:${i}`, h("a", {class: "lw-im", href: url, on: {click: viewer(job, i)}, "aria-label": `Open image ${i + 1} full size`}, h("img", {src: url, alt: `Image ${i + 1}${x.shot ? `, ${x.shot}` : ""}${flagged || different ? `. ${x.warnings.map(F().friendlyWarning).join(" ")}` : ""}`, loading: "lazy"}), mark)),
          h("div", {class: "lw-cap"}, h("span", {class: "lw-cap-n", text: i < 3 ? `${i + 1} · ${F().shotLabel(x.shot)}` : String(i + 1)})),
          h("div", {class: "lw-hov"},
            btn(`keep:${i}`, "lw-ib", "", () => choose(x, !x.accepted), {icon: x.accepted ? "x" : "check", aria: x.accepted ? `Exclude image ${i + 1}` : `Keep image ${i + 1}`, title: x.accepted ? "Exclude this image" : "Keep this image", off: !!job.finish_requested}),
            btn(`redo:${i}`, "lw-ib", "", () => redo(x), {icon: "redo", aria: `Redo image ${i + 1}`, title: reason || "Make this image again. It uses one of three tries.", off: !!reason || !!job.finish_requested})),
          // The check never unticks: "different" is a strong note, other findings a quiet one. You decide.
          flagged ? h("p", {class: "lw-warn", title: x.warnings.map(F().friendlyWarning).join(" "), text: "Check this one"})
            : different ? h("p", {class: "lw-warn", title: x.warnings.map(F().friendlyWarning).join(" "), text: "May be someone else"})
            : !x.user_reviewed && x.warnings.length ? h("p", {class: "lw-note", title: x.warnings.map(F().friendlyWarning).join(" "), text: "A note from the check"}) : null);
      }
      if (x?.file && job.regenerate_slots?.includes(i) && busySlot !== i) return h("div", {class: "lw-tile q", "data-slot": String(i), tabindex: "-1"}, h("div", {class: "lw-im"}, icon("redo")), h("div", {class: "lw-cap"}, h("span", {class: "lw-cap-n", text: `${i + 1} · Redo queued`})));
      if (busySlot === i) {
        const big = view === "making" || view === "pausing";
        return h("div", {class: `lw-tile live${big ? " big" : ""}`, "data-slot": String(i), "aria-busy": "true", tabindex: "-1"}, h("div", {class: "lw-im"}, h("span", {class: "badge2"}, icon("redo"), h("span", {text: String(i + 1)}))),
          h("div", {class: "lw-bd"}, h("b", {text: `Making image ${i + 1}`}), h("div", {class: "lp-bar lw-ind", "aria-hidden": "true"}, h("span"))));
      }
      const next = view === "paused" && i === nextIdx;
      return h("div", {class: `lw-tile q${trialLock ? " lockd" : ""}`, "data-slot": String(i), tabindex: "-1"}, h("div", {class: "lw-im"}, icon(next ? "pause" : "clock")), h("div", {class: "lw-cap"}, h("span", {class: "lw-cap-n", text: i < 3 ? F().shotLabel(x?.shot) || String(i + 1) : next ? "Next" : String(i + 1)})));
    }
    function grid(job, view) {
      const nextIdx = job.items.findIndex(x => !x.file), out = [];
      for (let i = 0; i < job.items.length; i++) {
        out.push(tile(job, i, view, nextIdx));
        if (view === "trial" && i === 2) {
          const rest = job.items.length - 3, redoable = F().trialRedoable(job).length, again = F().trialRedoEta(redoable, S.pace, job), more = F().buildEta(rest, S.pace);
          out.push(h("div", {class: "lw-approve", "data-k": "approve"}, h("b", {class: "lw-ask", text: `Same ${kindWord()}?`}), tip("lw-approve-tip", redoable ? `Redo is an estimate from ${again.basis}. Making the rest is an estimate from ${more.basis}.` : `Times are estimates from ${more.basis}.`), h("span", {class: "lw-sp"}),
            btn("redo-trial", "", redoable ? `Redo ${redoable === 3 ? "3" : redoable} · ${again.text}` : "Redo 3", redoTrial, {icon: "redo", off: !redoable, title: redoable ? "" : "Every trial image used its three tries."}), btn("make-rest", "primary", `Looks right · make ${rest} · ${more.text}`, makeRest, {icon: "check", off: rest < 1 || !!F().trialExcluded(job).length, title: F().trialExcluded(job).length ? "You excluded a trial image. Keep it or redo it first." : ""})));
        }
      }
      return h("div", {class: "lw-bgrid"}, out);
    }
    function takes(job, running) {
      const refs = job.references, choice = refs.includes(S.take) ? S.take : refs[0];
      const n = 4, tiles = [];
      for (let i = 0; i < Math.max(n, refs.length); i++) {
        const file = refs[i];
        if (file) { const on = file === choice; tiles.push(track(`take:${i}`, h("button", {type: "button", role: "radio", class: `lw-take${on ? " sel" : ""}`, "aria-checked": String(on), "aria-label": `Take ${i + 1}`, on: {click: () => { S.take = file; draw(); }}},
          h("span", {class: "lw-im"}, h("img", {src: jobImage(job.id, file), alt: `Take ${i + 1}`}), h("span", {class: "radio", "aria-hidden": "true"}, on ? icon("check") : null)), h("span", {class: "lw-take-t"}, h("b", {text: `Take ${i + 1}`}))))); }
        else tiles.push(h("div", {class: "lw-take q", "aria-hidden": "true"}, h("span", {class: "lw-im"}, icon(running && i === refs.length ? "redo" : "clock")), h("span", {class: "lw-take-t"}, h("b", {text: `Take ${i + 1}`}))));
      }
      const idx = refs.indexOf(choice);
      return [h("div", {class: "lw-shead"}, h("h2", {text: running ? "Making your takes" : "Pick a take"}), tip("lw-take-tip", "A take is one possible look for your subject. Pick the one closest to what you imagine. Every other image is made to match it."), h("span", {class: "lw-sp"}),
          running || idx < 0 ? null : btn("use-take", "primary", `Use take ${idx + 1}`, () => useTake(choice), {off: !choice})),
        h("div", {class: "lw-takes", role: "radiogroup", "aria-label": "Takes"}, tiles),
        job.spec?.prompt ? h("p", {class: "lw-faint lw-quote", text: `“${job.spec.prompt}”`}) : null];
    }

    function body(job) {
      const view = F().buildView(job);
      if (job.phase === "setup" && ["setup", "paused", "pausing", "failed"].includes(view)) return setupCard(job, view);
      switch (view) {
        case "takes-run": return [slotCard(job, view, pauseButton(job, view)), ...takes(job, true)];
        case "takes": return [slotCard(job, view, null), ...takes(job, false)];
        case "failed": return [h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The images stopped."}), h("p", {text: job.message || "The build stopped with an error."}), h("p", {class: "lw-faint", text: "Your finished images are kept. Try again picks up where it stopped."})),
          slotCard(job, view, pauseButton(job, view)), job.items?.length ? grid(job, view) : null];
        case "done": return [h("p", {class: "lp-note", role: "status", text: `${P.sh.plural(job.exported_count ?? F().buildCounts(job).kept, "image", "images")} saved. Opening your dataset…`})];
        case "review": {
          const c = F().buildCounts(job), flagged = job.items.filter(x => x.file && !x.user_reviewed && (F().checkSaysDifferent(x) || !x.accepted && (x.warnings || []).length)).length;
          return [h("div", {class: "lw-slot lw-review", "data-k": "slots"}, h("div", {class: "lw-slot-top"}, h("span", {class: "lw-count"}, h("b", {text: `${c.kept} kept`}), h("span", {class: "lw-dot", "aria-hidden": "true", text: "·"}), `${c.made} made`),
              flagged ? h("span", {class: "lp-status warn", text: `${flagged} to look at`}) : null, h("span", {class: "lw-sp"}), btn("save", "primary", c.kept ? `Save ${P.sh.plural(c.kept, "image", "images")}` : "Keep at least one image", save, {icon: "check", off: !F().keptFiles(job).length})),
            h("p", {class: "lw-build-msg", text: "Keep or redo any image. Automatic checks are suggestions. Your choice decides what is saved."})), grid(job, view)];
        }
        default: return [slotCard(job, view, view === "trial" ? null : pauseButton(job, view)), job.items?.length ? grid(job, view) : null, view === "unknown" ? h("p", {class: "lp-note", text: job.message || ""}) : null];
      }
    }

    function draw() {
      if (S.dead) return;
      const job = S.job, old = stale();
      const staleText = old ? F().staleText(S.okAt, Date.now()) : "";
      const sig = JSON.stringify([job, S.busy, S.error, S.take, S.loadError, old, staleText, S.who]);
      if (sig === S.sig) return;
      S.sig = sig;
      const spot = S.focusAfter && !S.busy ? S.focusAfter : el.contains(document.activeElement) ? document.activeElement.getAttribute?.("data-focus") : null;
      if (!S.busy) S.focusAfter = "";
      keys.clear();
      const bar = [];
      if (old) bar.push(h("div", {class: "lp-box lp-box-warn lw-stale-box", role: "alert"}, h("strong", {text: "The numbers below may be old."}), h("p", {text: `ControlPilot did not answer. ${staleText} Trying again.`}),
        btn("retry", "", "Retry now", () => { S.sig = ""; load(); })));
      if (S.error) bar.push(h("p", {class: "lp-err", role: "alert"}, S.error, S.who ? [" ", h("a", {href: S.who.href || F().routeHash(S.who.id, "dataset"), text: S.who.id === null ? "Open it" : `Open ${S.who.name}`})] : null));
      if (!job) fill(el, S.loadError ? h("div", {class: "lp-box lp-box-err", role: "alert"}, h("strong", {text: "The build did not load."}), h("p", {text: S.loadError}), btn("retry", "", "Try again", () => { S.sig = ""; load(); })) : h("p", {class: "lp-note", role: "status", text: "Loading your build…"}));
      else fill(el, bar.slice(0, 1), body(job), bar.slice(1));
      if (spot && keys.has(spot)) keys.get(spot).focus({preventScroll: true});
      else if (spot) { const m = /:(\d+)$/.exec(spot); el.querySelector?.(m ? `[data-slot="${m[1]}"]` : `[data-focus="${spot}"]`)?.focus({preventScroll: true}); }
    }
    // Keeps the stale warning honest while polls fail: it appears 6 s after the last good answer.
    // The page ticks every second so "Last update N s ago" keeps counting while no answer comes.
    return {el, stop: () => { S.dead = true; }, start: () => {
      draw();
      const clock = () => { if (!live()) return; draw(); page.screen.timeout(clock, 1000); };
      page.screen.timeout(clock, 1000);
      const tick = async () => { if (!live()) return; try { await load(); } finally { if (live()) page.screen.timeout(tick, 3000); } };
      void tick();
    }, update: () => {}};
  }

  return {genState, loadPreflight, genFields, genReady, startBuild, buildStage, activeBuilder};
};
