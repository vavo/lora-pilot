// The item changes under an open Runs stage: the estimate follows it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.resolve(__dirname, 'runs_stage_harness.js'));
const {settle, pending, answer, est, presetText} = H;
const A = 'a'.repeat(32);

test('a run ends and the item now has a trigger: the estimate is asked again, not "Estimating…" forever', async () => {
  const B = H.boot();
  try {
    const running = {latest_run: {id: 'r1', status: 'running', progress: 50}, status: 'training', trigger: ''};
    await H.openRuns(B, A, running);
    for (const c of pending(B.calls, '/api/training/estimate')) answer(c, est(600));
    for (const c of pending(B.calls, '/api/training/recommendation')) answer(c, {gpu: null, settings: {}, measured: false});
    await settle();
    // The page polls every 3 s while a run is active.
    await new Promise(r => setTimeout(r, 3100)); await settle();
    const poll = pending(B.calls, `/api/lora-library/${A}`)[0];
    assert.ok(poll, 'the poll read the item');
    answer(poll, H.item(A, {latest_run: {id: 'r1', status: 'succeeded', progress: 100}, status: 'trained', trigger: 'mayaxp',
      checkpoint: {run_id: 'r1', name: 'maya.safetensors', chosen: false}}));
    await settle();
    for (const c of pending(B.calls, '/api/training/runs')) answer(c, {runs: []});
    await new Promise(r => setTimeout(r, 400)); await settle();
    const sent = pending(B.calls, '/api/training/estimate');
    const text = presetText(B, 'regular');
    assert.ok(!/Estimating/.test(text) || sent.length > 0, 'the card waits for an estimate that is never sent');
  } finally { try { B.page.hide(); } catch (e) { /* hidden */ } B.screen.dispose(); }
});
