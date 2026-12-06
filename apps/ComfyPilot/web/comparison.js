import { app } from '../../scripts/app.js';

const allowedNodes = new Set(['CheckpointLoaderSimple', 'UNETLoader', 'DualCLIPLoader', 'VAELoader',
  'LoraLoader', 'EmptyLatentImage', 'EmptySD3LatentImage', 'CLIPTextEncode', 'FluxGuidance',
  'KSampler', 'VAEDecode', 'SaveImage', 'CLIPLoader', 'TripleCLIPLoader', 'ModelSamplingSD3',
  'ModelSamplingAuraFlow', 'EmptyHunyuanImageLatent']);
// ControlPilot's comfyui.js checks the same limit before it opens ComfyUI.
const limit = 1000000;
const titles = {comparison: 'ControlPilot LoRA comparison', generate: 'ControlPilot image'};
let loading = false;
// ComfyUI rewrites the URL while restoring its initial graph.
// Capture the handoff before that restoration can remove the fragment.
let pending = new URLSearchParams(location.hash.slice(1));
async function loadWorkflow() {
  const encoded = pending.get('controlpilot-workflow');
  if (!encoded || loading) return;
  const token = pending.get('controlpilot-token');
  const title = titles[pending.get('controlpilot-kind')] || titles.comparison;
  loading = true;
  const notify = error => {
    if (window.parent === window || !document.referrer) return;
    // Only the ControlPilot page that opened this frame gets the token back.
    window.parent.postMessage({type: 'controlpilot-workflow', token, error}, new URL(document.referrer).origin);
  };
  try {
    if (encoded.length > limit) throw new Error('The workflow is too large');
    const graph = JSON.parse(encoded);
    const nodes = Object.values(graph);
    if (!nodes.length || nodes.length > 512 || nodes.some(node => !node || !allowedNodes.has(node.class_type))) {
      throw new Error('Unsupported workflow');
    }
    await app.loadApiJson(graph, title);
    pending = new URLSearchParams();
    if (location.hash.includes('controlpilot-workflow=')) history.replaceState(null, '', location.pathname + location.search);
    notify(null);
  } catch (error) {
    pending = new URLSearchParams();
    notify(error.message);
    alert(`Could not open the ${title}: ${error.message}. Download the prepared workflow from ControlPilot and open it manually.`);
  } finally { loading = false; }
}
app.registerExtension({
  name: 'LoRA-Pilot.Workflow',
  setup() { window.addEventListener('hashchange', () => {
    const next = new URLSearchParams(location.hash.slice(1));
    if (next.has('controlpilot-workflow')) { pending = next; return loadWorkflow(); }
  }); },
  afterConfigureGraph() { requestAnimationFrame(loadWorkflow); },
});
