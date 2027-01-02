"""Exercise Settings navigation and preference-save outcomes without a live service."""
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class SettingsFrontendTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'Node.js is required')
    def test_tabs_and_preference_save_outcomes(self):
        script = r'''
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
class Element {
  constructor(value = '') {
    this.value = value; this.checked = false; this.dataset = {};
    this.events = {}; this.attributes = {}; this.textContent = '';
  }
  addEventListener(name, callback) { this.events[name] = callback; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  focus() { this.focused = true; }
  replaceChildren(...options) { this.options = options; }
}
(async () => {
  for (const failure of [null, '/api/settings/ui', '/api/settings/copilot-defaults']) {
    const elements = new Map();
    const get = id => {
      if (!elements.has(id)) { const el = new Element(); el.id = id; elements.set(id, el); }
      return elements.get(id);
    };
    const radios = ['light', 'dark'].map(value => new Element(value));
    const tabs = ['general', 'storage', 'keys', 'spending', 'access', 'mcp'].map(name => {
      const el = get('settings-tab-' + name);
      el.id = 'settings-tab-' + name;
      el.setAttribute('aria-controls', 'settings-panel-' + name);
      return el;
    });
    const requests = [], applied = [], replaced = [];
    const context = {
      window: {
        pendingSettingsTab: 'keys', settingsReturnSection: 'models',
        history: {replaceState: (_state, _title, url) => replaced.push(url)},
        applyControlPilotUiSettings: value => applied.push(['ui', value]),
        applyCopilotDrawerDefaults: value => applied.push(['copilot', value]),
      },
      document: {
        getElementById: get, querySelector: () => null,
        querySelectorAll: selector => selector.includes('settings-theme') ? radios
          : selector.includes('settings-mcp-')
            ? [...fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(match => get(match[1]))
            : tabs,
      },
      AbortController, URL, Option: class { constructor(text, value) { this.text = text; this.value = value; } }, location: { origin: 'http://localhost', hash: '#settings/access' },
      fetchJson: async (url, options) => {
        if (!options?.method) return url === '/api/tagpilot/providers' ? {providers: [{id: 'openai', configured: true}, {id: 'gemini', configured: false}]}
          : url === '/api/settings' ? {theme: 'light', comfy_access: {}, starting_base_model: 'gone-model', jupyter_token_set: true}
          : url === '/api/generate/options' ? (failure ? {} : {families: [{base_models: [{id: 'realvisxl-v5', label: 'RealVisXL v5', installed: true}]}]}) : {set: true};
        requests.push([url, JSON.parse(options.body)]);
        if (url === failure) throw new Error('{"detail":"Service unavailable"}');
        return JSON.parse(options.body);
      },
    };
    context.window.fetchJson = context.fetchJson;
    vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/screen-lifecycle.js', 'utf8'), context);
    vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/settings.js', 'utf8'), context);
    await context.window.initSettings();
    await new Promise(resolve => setImmediate(resolve));  // the model list fills on its own
    // A list read that fails or misses its families keeps the select off; Save then leaves the saved model alone.
    assert.equal(get('settings-start-model').disabled, !!failure);
    // A pending tab from another page wins over the hash, and the hash follows the tab.
    assert.equal(get('settings-panel-keys').hidden, false);
    assert.equal(get('settings-panel-general').hidden, true);
    assert.equal(context.window.pendingSettingsTab, null);
    assert.equal(replaced.at(-1), '#settings/keys');
    assert.equal(get('settings-back-models').hidden, false);
    assert.equal(get('settings-hf-token').value, '');
    assert.equal(get('settings-notifications-bubble').checked, true);
    assert.equal(get('settings-copilot-bubble').checked, true);
    assert.equal(get('settings-hf-saved').textContent, 'Token saved');
    assert.equal(get('settings-hf-token').placeholder, '**********');
    assert.equal(get('settings-prov-openai-input').placeholder, '**********');
    // Saving the mask itself sends nothing, so it cannot overwrite the saved token.
    const before = requests.length;
    get('settings-hf-token').value = '**********';
    await get('settings-hf-save').events.click();
    assert.equal(requests.length, before);
    assert.equal(get('settings-hf-token').value, '');
    // Save with an empty field while the mask shows sends nothing.
    get('settings-hf-token').value = '';
    await get('settings-hf-save').events.click();
    assert.equal(requests.length, before);
    // The confirmation survives the refresh that follows a save.
    get('settings-hf-token').value = 'new-token';
    await get('settings-hf-save').events.click();
    assert.equal(get('settings-hf-status').textContent, 'HF_TOKEN saved.');
    // Jupyter: the mask placeholder shows; an empty field or the mask sends no token; Clear sends an empty one.
    assert.equal(get('settings-jupyter-token').placeholder, '**********');
    await get('settings-jupyter-save').events.click();
    assert.equal('token' in requests.at(-1)[1], false);
    get('settings-jupyter-token').value = '**********';
    await get('settings-jupyter-save').events.click();
    assert.equal('token' in requests.at(-1)[1], false);
    assert.match(get('settings-jupyter-status').textContent, /saved/);
    await get('settings-jupyter-clear').events.click();
    assert.equal(requests.at(-1)[1].token, '');
    // Captioning key rows show Set / Not set from the providers endpoint.
    assert.equal(get('settings-prov-openai-state').textContent, 'Set');
    assert.equal(get('settings-prov-gemini-state').textContent, 'Not set');
    assert.equal(get('settings-prov-gemini-remove').disabled, true);
    get('settings-prov-gemini-input').value = 'fixture-key';
    await get('settings-prov-gemini-save').events.click();
    assert.deepEqual(requests.at(-1), ['/api/tagpilot/providers/gemini/key', {api_key: 'fixture-key'}]);
    requests.length = 0;
    tabs[4].events.click();
    assert.equal(get('settings-panel-keys').hidden, true);
    assert.equal(get('settings-panel-access').hidden, false);
    assert.equal(tabs[4].attributes['aria-selected'], 'true');
    assert.equal(replaced.at(-1), '#settings/access');
    tabs[4].events.keydown({key: 'End', preventDefault() {}});
    assert.equal(tabs[5].focused, true);
    assert.equal(tabs[5].tabIndex, 0);
    assert.equal(get('settings-panel-mcp').hidden, false);
    assert.equal(replaced.at(-1), '#settings/mcp');
    tabs[5].events.keydown({key: 'ArrowRight', preventDefault() {}});
    assert.equal(tabs[0].tabIndex, 0);
    assert.equal(replaced.at(-1), '#settings/general');
    radios[0].checked = false; radios[1].checked = true;
    get('settings-sidebar-compact').checked = true;
    get('settings-copilot-allow-urls').checked = true;
    get('settings-notifications-bubble').checked = false;
    // Each control saves when it changes; there is no Save button.
    await get('settings-sidebar-compact').events.change();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests[0], ['/api/settings/ui', {theme:'dark', sidebar_compact:true, ...(failure ? {} : {starting_base_model:'gone-model'}), notifications_bubble:false, copilot_bubble:true, spending_reminder_usd:null}]);
    const status = get('settings-ui-status').textContent;
    if (failure === '/api/settings/ui') {
      assert.equal(requests.length, 2);  // the Copilot group still saves
      assert.match(status, /Could not save: Service unavailable/);
      assert.equal(get('settings-sidebar-compact').checked, false);  // back to the last saved value
    } else {
      assert.deepEqual(requests[1], ['/api/settings/copilot-defaults', {allow_all_urls:true}]);
      assert.equal(applied.some(item => item[0] === 'ui'), true);
      if (failure) {
        assert.match(status, /Could not save: Service unavailable/);
        assert.equal(get('settings-copilot-allow-urls').checked, false);
      } else {
        assert.equal(applied.at(-1)[0], 'copilot');
        assert.equal(status, 'Saved.');
      }
    }
  }
  // Without a pending tab, #settings/<tab> picks the tab; an unknown tab falls back to General.
  for (const [hash, panel] of [['#settings/access', 'access'], ['#settings/nothing', 'general']]) {
    const nodes = new Map(), get = id => { if (!nodes.has(id)) { const el = new Element(); el.id = id; nodes.set(id, el); } return nodes.get(id); };
    const tabs = ['general', 'storage', 'keys', 'spending', 'access', 'mcp'].map(name => {
      const el = get('settings-tab-' + name); el.setAttribute('aria-controls', 'settings-panel-' + name); return el;
    });
    const context = {
      window: {settingsReturnSection: null}, AbortController, URL, location: {origin: 'http://localhost', hash},
      document: {getElementById: get, querySelector: () => null, querySelectorAll: selector => selector.includes('settings-mcp-')
        ? [...fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(match => get(match[1])) : selector.includes('settings-theme') ? [] : tabs},
      fetchJson: async () => ({comfy_access: {}}),
    };
    context.window.fetchJson = context.fetchJson;
    vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/screen-lifecycle.js', 'utf8'), context);
    vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/settings.js', 'utf8'), context);
    await context.window.initSettings();
    assert.equal(get('settings-panel-' + panel).hidden, false);
    assert.equal(tabs.filter(tab => tab.attributes['aria-selected'] === 'true').length, 1);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
'''
        subprocess.run(['node', '-e', script], cwd=ROOT, check=True)

    def test_notes_do_not_repeat_their_tooltips(self):
        html = (ROOT / 'apps/Portal/static/views/settings.html').read_text()
        self.assertNotIn('Auto uses the deployment override when set. Otherwise, a RunPod network volume', html)
        self.assertNotIn('Set a ControlPilot password first. Applying a change restarts ComfyUI', html)
        shutdown = html.split('id="tip-shutdown-mode"', 1)[1].split('</span>', 1)[0]
        self.assertIn('deployment override', shutdown)
        self.assertIn('RUNPOD_API_KEY', shutdown)
        comfy = html.split('id="tip-comfy"', 1)[1].split('</span>', 1)[0]
        self.assertIn('Set a ControlPilot password first', comfy)
        self.assertIn('direct ComfyUI port', comfy)

    @unittest.skipUnless(shutil.which('node'), 'Node.js is required')
    def test_spending_tab_retries_after_a_failed_request(self):
        script = r'''
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
class Element {
  constructor() { this.dataset = {}; this.events = {}; this.attributes = {}; this.textContent = ''; this.value = ''; }
  addEventListener(name, callback) { this.events[name] = callback; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  focus() {}
}
(async () => {
  const nodes = new Map(), get = id => { if (!nodes.has(id)) { const el = new Element(); el.id = id; nodes.set(id, el); } return nodes.get(id); };
  const tabs = ['general', 'storage', 'keys', 'spending', 'access', 'mcp'].map(name => {
    const el = get('settings-tab-' + name); el.setAttribute('aria-controls', 'settings-panel-' + name); return el;
  });
  const answers = [new Error('pod service restarting'),
    {enabled: true, available: true, hourly_usd: 0.5, session_estimate_usd: 1.25, billing: {available: false}},
    {enabled: true, available: true, hourly_usd: 0.5, session_estimate_usd: 1.75, billing: {available: false}}];
  let calls = 0;
  const context = {
    window: {settingsReturnSection: null}, AbortController, URL, location: {origin: 'http://localhost', hash: '#settings/spending'},
    document: {getElementById: get, querySelector: () => null, querySelectorAll: selector => selector.includes('settings-mcp-')
      ? [...fs.readFileSync('apps/Portal/static/views/settings.html', 'utf8').matchAll(/id="(settings-mcp-[^"]+)"/g)].map(match => get(match[1])) : selector.includes('settings-theme') ? [] : tabs},
    fetchJson: async url => {
      if (url !== '/api/runpod/status') return {comfy_access: {}};
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  context.window.fetchJson = context.fetchJson;
  vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/screen-lifecycle.js', 'utf8'), context);
  vm.runInNewContext(fs.readFileSync('apps/Portal/static/js/settings.js', 'utf8'), context);
  await context.window.initSettings();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(calls, 1);
  assert.match(get('settings-spend-empty').textContent, /Could not load spending details/);
  assert.equal(get('settings-spend-rows').hidden, true);
  // Going to another tab and back asks again, and a good answer replaces the error.
  tabs[0].events.click(); tabs[3].events.click(); await settle();
  assert.equal(calls, 2);
  assert.equal(get('settings-spend-empty').hidden, true);
  assert.equal(get('settings-spend-rows').hidden, false);
  assert.equal(get('settings-spend-session').textContent, '$1.25');
  // A good figure is not frozen either: the next visit shows the new estimate.
  tabs[0].events.click(); tabs[3].events.click(); await settle();
  assert.equal(get('settings-spend-session').textContent, '$1.75');
})().catch(error => { console.error(error); process.exitCode = 1; });
'''
        subprocess.run(['node', '-e', script], cwd=ROOT, check=True)
