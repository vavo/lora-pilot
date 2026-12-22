"""A fake ComfyUI v0.46.0 for the ControlPilot preview. No GPU: it follows the real HTTP and websocket
contracts, "samples" with sleeps, and writes flat-colour PNGs. Preview switches: see switch()."""
import asyncio
import copy
import json
import os
import threading
import time
import uuid
from collections import deque
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from PIL import Image, PngImagePlugin

VERSION = '0.46.0'
STEP_SECONDS = float(os.environ.get('CP_PREVIEW_STEP_SECONDS', '0.25'))
SLOW_HISTORY_SECONDS = 5.0
HANG_SECONDS = float(os.environ.get('CP_PREVIEW_HANG_SECONDS', '45'))  # Past the Portal's 10 s and 30 s client timeouts.
REBOOT_SECONDS = float(os.environ.get('CP_PREVIEW_REBOOT_SECONDS', '3'))
BAD_CASES = ('queue-no-list', 'prompt-null', 'node-no-inputs', 'history-no-outputs')


def ws_root() -> Path:
    return Path(os.environ['WORKSPACE_ROOT'])


def out_root() -> Path:
    return ws_root() / 'outputs' / 'comfy'


def files(sub, exts=('.safetensors', '.ckpt')):
    base = ws_root() / 'models' / sub
    if not base.is_dir():
        return []
    return sorted(p.relative_to(base).as_posix() for p in base.rglob('*') if p.is_file() and p.suffix in exts)


def registry():
    def f(name, **kw):
        return ['FLOAT', {'default': 1.0, 'min': 0.0, 'max': 100.0, 'step': 0.01, **kw}]

    def i(default, lo=1, hi=16384):
        return ['INT', {'default': default, 'min': lo, 'max': hi}]
    clips = files('text_encoders')
    size = {'width': i(1024), 'height': i(1024), 'batch_size': i(1, 1, 4096)}
    nodes = {
        'CheckpointLoaderSimple': {'ckpt_name': [files('checkpoints')]},
        'UNETLoader': {'unet_name': [files('diffusion_models')], 'weight_dtype': [['default', 'fp8_e4m3fn']]},
        'DualCLIPLoader': {'clip_name1': [clips], 'clip_name2': [clips], 'type': [['flux', 'sdxl', 'hunyuan_image']]},
        'CLIPLoader': {'clip_name': [clips], 'type': [['stable_diffusion', 'sd3', 'flux']]},
        'TripleCLIPLoader': {'clip_name1': [clips], 'clip_name2': [clips], 'clip_name3': [clips]},
        'VAELoader': {'vae_name': [files('vae')]},
        'LoraLoader': {'model': ['MODEL'], 'clip': ['CLIP'], 'lora_name': [files('loras')],
                       'strength_model': f('m', min=-100.0), 'strength_clip': f('c', min=-100.0)},
        'CLIPTextEncode': {'text': ['STRING', {'multiline': True}], 'clip': ['CLIP']},
        'FluxGuidance': {'conditioning': ['CONDITIONING'], 'guidance': f('g', default=3.5)},
        'ModelSamplingSD3': {'model': ['MODEL'], 'shift': f('s', default=3.0)},
        'ModelSamplingAuraFlow': {'model': ['MODEL'], 'shift': f('s', default=1.73)},
        'EmptyLatentImage': size,
        'EmptySD3LatentImage': size,
        'EmptyHunyuanImageLatent': size,
        'KSampler': {'model': ['MODEL'], 'seed': i(0, 0, 2**64 - 1), 'steps': i(20, 1, 10000), 'cfg': f('c', default=8.0),
                     'sampler_name': [['euler', 'euler_ancestral', 'dpmpp_2m', 'dpmpp_2m_sde', 'res_multistep']],
                     'scheduler': [['normal', 'karras', 'simple', 'sgm_uniform']],
                     'positive': ['CONDITIONING'], 'negative': ['CONDITIONING'], 'latent_image': ['LATENT'],
                     'denoise': f('d', default=1.0, max=1.0)},
        'VAEDecode': {'samples': ['LATENT'], 'vae': ['VAE']},
        'SaveImage': {'images': ['IMAGE'], 'filename_prefix': ['STRING', {'default': 'ComfyUI'}]},
    }
    return {name: {'input': {'required': req}, 'output': [], 'name': name, 'display_name': name, 'category': 'preview',
                   'output_node': name == 'SaveImage'} for name, req in nodes.items()}


def is_link(v):
    return isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) and isinstance(v[1], int)


def validate(prompt):
    reg = registry()
    node_errors = {}
    if not isinstance(prompt, dict) or not prompt:
        return {'type': 'prompt_no_outputs', 'message': 'Prompt has no outputs', 'details': '', 'extra_info': {}}, {}
    for nid, node in prompt.items():
        cls = node.get('class_type') if isinstance(node, dict) else None
        if cls not in reg:
            return {'type': 'invalid_prompt', 'message': f'Cannot execute because node {cls} does not exist.',
                    'details': f"Node ID '#{nid}'", 'extra_info': {}}, {nid: {'errors': [], 'dependent_outputs': [], 'class_type': cls}}
        errors = []
        for name, spec in reg[cls]['input']['required'].items():
            value = node.get('inputs', {}).get(name)
            if value is None:
                errors.append({'type': 'required_input_missing', 'message': 'Required input is missing',
                               'details': name, 'extra_info': {'input_name': name}})
            elif isinstance(spec[0], list) and not is_link(value) and value not in spec[0]:
                errors.append({'type': 'value_not_in_list',
                               'message': 'Value not in list',
                               'details': f'{name}: {value!r} not in {spec[0]}', 'extra_info': {'input_name': name, 'input_config': spec}})
        if errors:
            node_errors[nid] = {'errors': errors, 'dependent_outputs': [], 'class_type': cls}
    if node_errors:
        return {'type': 'prompt_outputs_failed_validation', 'message': 'Prompt outputs failed validation',
                'details': '', 'extra_info': {}}, node_errors
    if not any(n['class_type'] == 'SaveImage' for n in prompt.values()):
        return {'type': 'prompt_no_outputs', 'message': 'Prompt has no outputs', 'details': '', 'extra_info': {}}, {}
    return None, {}


class Fake:
    def __init__(self):
        self.lock = threading.Condition()
        self.pending = deque()   # [number, prompt_id, prompt, extra, outputs]
        self.running = None
        self.running_flag = None  # None | 'interrupt' | 'drop'
        self.history = {}
        self.counter = 0
        self.fail_next = False
        self.slow_history = False
        self.hang = {}           # path prefix -> number of answers that still hang
        self.bad = set()         # BAD_CASES that are on
        self.sockets = []        # (client_id, websocket, loop)
        self.listener = None
        threading.Thread(target=self.work, daemon=True, name='preview-comfy-worker').start()

    # websocket output
    def send(self, client_id, message, everyone=False):
        for cid, ws, loop in list(self.sockets):
            if everyone or cid == client_id:
                try:
                    asyncio.run_coroutine_threadsafe(ws.send_text(json.dumps(message)), loop).result(2)
                except Exception:
                    pass

    def status(self, cid=None):
        message = {'type': 'status', 'data': {'status': {'exec_info': {'queue_remaining': len(self.pending) + bool(self.running)}}}}
        return message

    def broadcast_status(self):
        for cid, ws, loop in list(self.sockets):
            m = self.status()
            m['data']['sid'] = cid
            self.send(cid, m)

    def close_sockets(self):
        for cid, ws, loop in list(self.sockets):
            try:
                asyncio.run_coroutine_threadsafe(ws.close(), loop).result(2)
            except Exception:
                pass
        self.sockets.clear()

    # queue
    def enqueue(self, prompt, client_id, prompt_id=None):
        prompt_id = prompt_id or str(uuid.uuid4())
        with self.lock:
            number = self.counter
            self.counter += 1
            outputs = [k for k, n in prompt.items() if n['class_type'] == 'SaveImage']
            self.pending.append([number, prompt_id, prompt, {'client_id': client_id}, outputs])
            self.lock.notify_all()
        self.broadcast_status()
        return prompt_id, number

    def cancel(self, prompt_id):
        with self.lock:
            for item in list(self.pending):
                if item[1] == prompt_id:
                    self.pending.remove(item)
                    return True
            if self.running and self.running[1] == prompt_id:
                self.running_flag = 'interrupt'
                return True
        return False

    def interrupt(self, prompt_id=None):
        with self.lock:
            if self.running and (prompt_id is None or self.running[1] == prompt_id):
                self.running_flag = 'interrupt'
                return True
        return False

    def queue_view(self):
        with self.lock:
            view = {'queue_running': [self.running] if self.running else [], 'queue_pending': list(self.pending)}
        if 'prompt-null' in self.bad or 'node-no-inputs' in self.bad:
            view = copy.deepcopy(view)
            for item in view['queue_running'] + view['queue_pending']:
                if 'node-no-inputs' in self.bad and item[2]:
                    item[2][next(iter(item[2]))].pop('inputs', None)
                if 'prompt-null' in self.bad:
                    item[2] = None
        if 'queue-no-list' in self.bad:
            view.pop('queue_pending')
        return view

    def history_view(self, entries):
        if 'history-no-outputs' in self.bad:
            entries = {k: {f: v for f, v in e.items() if f != 'outputs'} for k, e in entries.items()}
        return entries

    # worker
    def work(self):
        while True:
            with self.lock:
                while not self.pending:
                    self.lock.wait()
                item = self.pending.popleft()
                self.running, self.running_flag = item, None
            self.broadcast_status()
            try:
                self.run(item)
            except Exception as error:  # a bug in the fake must not kill the worker
                print('preview comfy worker error:', error, flush=True)
            with self.lock:
                self.running, self.running_flag = None, None
            self.broadcast_status()

    def aborted(self):
        return self.running_flag is not None

    def run(self, item):
        number, pid, prompt, extra, outputs = item
        cid = extra.get('client_id')
        messages = [['execution_start', {'prompt_id': pid, 'timestamp': int(time.time() * 1000)}]]
        self.send(cid, {'type': 'execution_start', 'data': {'prompt_id': pid}})
        executed = []
        for nid in self.order(prompt):
            node = prompt[nid]
            if self.aborted():
                return self.finish_abort(pid, cid, messages, nid, node, executed)
            self.send(cid, {'type': 'executing', 'data': {'node': nid, 'prompt_id': pid}})
            if node['class_type'] == 'KSampler':
                if self.fail_next:
                    self.fail_next = False
                    return self.finish_error(pid, cid, messages, nid, node, executed)
                steps = int(node['inputs'].get('steps', 20))
                for n in range(1, steps + 1):
                    time.sleep(STEP_SECONDS)
                    if self.aborted():
                        return self.finish_abort(pid, cid, messages, nid, node, executed)
                    self.send(cid, {'type': 'progress', 'data': {'value': n, 'max': steps, 'prompt_id': pid, 'node': nid}})
            else:
                time.sleep(0.05)
            executed.append(nid)
        images = {}
        for nid in outputs:
            images[nid] = {'images': [self.save(prompt, nid)]}
        self.send(cid, {'type': 'executing', 'data': {'node': None, 'prompt_id': pid}})
        ts = int(time.time() * 1000)
        messages += [['execution_cached', {'nodes': [], 'prompt_id': pid, 'timestamp': ts}],
                     ['execution_success', {'prompt_id': pid, 'timestamp': ts}]]
        self.send(cid, {'type': 'execution_success', 'data': {'prompt_id': pid, 'timestamp': ts}})
        self.record(item, images, {'status_str': 'success', 'completed': True, 'messages': messages})

    def record(self, item, outputs, status):
        with self.lock:
            if self.running_flag == 'drop':
                return
            self.history[item[1]] = {'prompt': list(item), 'outputs': outputs, 'status': status}

    def finish_abort(self, pid, cid, messages, nid, node, executed):
        if self.running_flag == 'drop':
            return
        info = {'prompt_id': pid, 'node_id': nid, 'node_type': node['class_type'], 'executed': executed,
                'timestamp': int(time.time() * 1000)}
        messages.append(['execution_interrupted', info])
        self.send(cid, {'type': 'execution_interrupted', 'data': info})
        self.record(self.running, {}, {'status_str': 'error', 'completed': False, 'messages': messages})

    def finish_error(self, pid, cid, messages, nid, node, executed):
        info = {'prompt_id': pid, 'node_id': nid, 'node_type': node['class_type'], 'executed': executed,
                'exception_message': 'Preview: simulated sampler failure (CUDA out of memory)',
                'exception_type': 'torch.OutOfMemoryError', 'traceback': [], 'current_inputs': {}, 'current_outputs': [],
                'timestamp': int(time.time() * 1000)}
        messages.append(['execution_error', info])
        self.send(cid, {'type': 'execution_error', 'data': info})
        self.record(self.running, {}, {'status_str': 'error', 'completed': False, 'messages': messages})

    @staticmethod
    def order(prompt):
        seen, out = set(), []

        def visit(nid):
            if nid in seen or nid not in prompt:
                return
            seen.add(nid)
            for v in prompt[nid].get('inputs', {}).values():
                if is_link(v):
                    visit(v[0])
            out.append(nid)
        for nid in prompt:
            visit(nid)
        return out

    def save(self, prompt, nid):
        inputs = prompt[nid]['inputs']
        prefix = str(inputs.get('filename_prefix', 'ComfyUI')).replace('\\', '/')
        subfolder, _, name = prefix.rpartition('/')
        subfolder = '/'.join(p for p in subfolder.split('/') if p not in ('', '.', '..'))
        name = name or 'ComfyUI'
        folder = out_root() / subfolder
        folder.mkdir(parents=True, exist_ok=True)
        counter = 1
        for p in folder.glob(f'{name}_*_.png'):
            digits = p.name[len(name) + 1:-5]
            if digits.isdigit():
                counter = max(counter, int(digits) + 1)
        filename = f'{name}_{counter:05d}_.png'
        width, height, seed = self.trace(prompt, nid)
        hue = (seed * 2654435761) % (2 ** 24)
        # Like the real SaveImage: the API graph goes into a "prompt" text chunk, where the Gallery reads it.
        info = PngImagePlugin.PngInfo()
        info.add_text('prompt', json.dumps(prompt))
        Image.new('RGB', (width, height), ((hue >> 16) & 255 | 40, (hue >> 8) & 255 | 40, hue & 255 | 40)).save(
            folder / filename, pnginfo=info)
        return {'filename': filename, 'subfolder': subfolder, 'type': 'output'}

    @staticmethod
    def trace(prompt, nid):
        """Follow SaveImage -> VAEDecode -> KSampler -> latent node for the size and the seed."""
        width = height = 512
        seed = 0
        seen = set()
        stack = [nid]
        while stack:
            cur = stack.pop()
            if cur in seen or cur not in prompt:
                continue
            seen.add(cur)
            node = prompt[cur]
            inputs = node.get('inputs', {})
            if node['class_type'] == 'KSampler' and isinstance(inputs.get('seed'), int):
                seed = inputs['seed']
            if node['class_type'].startswith('Empty') and isinstance(inputs.get('width'), int):
                width, height = inputs['width'], inputs['height']
            stack += [v[0] for v in inputs.values() if is_link(v)]
        return max(1, min(width, 4096)), max(1, min(height, 4096)), seed


state = Fake()
app = FastAPI(title='fake ComfyUI')


@app.get('/system_stats')
async def system_stats():
    return {'system': {'os': 'posix', 'comfyui_version': VERSION, 'python_version': '3.12', 'pytorch_version': '2.8',
                       'embedded_python': False, 'argv': []}, 'devices': []}


@app.get('/object_info')
async def object_info():
    return registry()


@app.post('/prompt')
async def post_prompt(request: Request):
    try:
        body = await request.json()
        assert isinstance(body, dict)
    except Exception:
        return JSONResponse({'error': {'type': 'invalid_json', 'message': 'Body is not JSON', 'details': '', 'extra_info': {}},
                             'node_errors': {}}, status_code=400)
    prompt_id = body.get('prompt_id')
    if prompt_id is not None:
        try:
            ok = isinstance(prompt_id, str) and str(uuid.UUID(prompt_id)) == prompt_id
        except ValueError:
            ok = False
        if not ok:
            return JSONResponse({'error': {'type': 'invalid_prompt_id', 'message': 'prompt_id must be a canonical lowercase UUID',
                                           'details': str(prompt_id), 'extra_info': {}}, 'node_errors': {}}, status_code=400)
    error, node_errors = validate(body.get('prompt'))
    if error:
        return JSONResponse({'error': error, 'node_errors': node_errors}, status_code=400)
    prompt_id, number = state.enqueue(body['prompt'], body.get('client_id'), prompt_id)
    return {'prompt_id': prompt_id, 'number': number, 'node_errors': {}}


@app.get('/queue')
async def get_queue():
    return state.queue_view()


@app.post('/queue')
async def post_queue(request: Request):
    body = await request.json()
    with state.lock:
        for pid in body.get('delete') or []:
            for item in list(state.pending):
                if item[1] == pid:
                    state.pending.remove(item)
        if body.get('clear'):
            state.pending.clear()
    state.broadcast_status()
    return {}


@app.get('/history')
async def get_history():
    if state.slow_history:
        await asyncio.sleep(SLOW_HISTORY_SECONDS)
    return state.history_view(dict(state.history))


@app.get('/history/{prompt_id}')
async def get_history_one(prompt_id: str):
    if state.slow_history:
        await asyncio.sleep(SLOW_HISTORY_SECONDS)
    entry = state.history.get(prompt_id)
    return state.history_view({prompt_id: entry}) if entry else {}


@app.get('/view')
async def view(filename: str, subfolder: str = '', type: str = 'output'):
    # Like the real /view: only files inside the output folder, after links are resolved.
    root = os.path.realpath(out_root())
    path = os.path.realpath(os.path.join(root, subfolder, filename))
    if type != 'output' or not path.startswith(root + os.sep) or not os.path.isfile(path):
        return JSONResponse({'error': 'not found'}, status_code=404)
    return FileResponse(path, media_type='image/png')


@app.post('/api/jobs/{prompt_id}/cancel')
async def cancel_job(prompt_id: str):
    return {'cancelled': state.cancel(prompt_id)}


@app.post('/interrupt')
async def interrupt(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    state.interrupt((body or {}).get('prompt_id'))
    return {}


@app.websocket('/ws')
async def websocket(ws: WebSocket, clientId: str = ''):
    await ws.accept()
    entry = (clientId, ws, asyncio.get_running_loop())
    state.sockets.append(entry)
    await ws.send_text(json.dumps({'type': 'status', 'data': {
        'status': {'exec_info': {'queue_remaining': len(state.pending) + bool(state.running)}}, 'sid': clientId}}))
    try:
        while True:
            await ws.receive_text()
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        if entry in state.sockets:
            state.sockets.remove(entry)


class Listener:
    def __init__(self, port):
        self.port, self.server, self.thread = port, None, None

    def start(self):
        if self.thread and self.thread.is_alive():
            return
        self.server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=self.port, log_level='warning'))
        self.thread = threading.Thread(target=self.server.run, daemon=True, name='preview-comfy')
        self.thread.start()
        for _ in range(100):
            if self.server.started:
                return
            time.sleep(0.05)

    def stop(self):
        if self.server and self.thread.is_alive():
            self.server.should_exit = True
            self.thread.join(10)


@app.middleware('http')
async def hang_switch(request: Request, call_next):
    path = request.url.path
    target = next((p for p, n in state.hang.items() if n > 0 and path.startswith(p)), None)
    if target and not path.startswith('/__preview'):
        state.hang[target] -= 1
        await asyncio.sleep(HANG_SECONDS)
    return await call_next(request)


def reboot():
    """Like `supervisorctl restart comfy`: drop all state, refuse connections for a moment, then listen again."""
    switch('restart')
    state.listener.stop()
    time.sleep(REBOOT_SECONDS)
    state.listener.start()


def switch(mode, wait=True, path='', n=1):
    """Preview switches: error, restart, reboot, stop, start, busy, busy-model, slow, fast, hang, good and BAD_CASES.
    Returns a small JSON-able dict."""
    listener = state.listener
    if mode == 'error':
        state.fail_next = True
    elif mode == 'restart':
        with state.lock:
            state.pending.clear()
            if state.running:
                state.running_flag = 'drop'
            state.history.clear()
        state.close_sockets()
    elif mode == 'stop':
        if wait:
            listener.stop()
        else:
            threading.Thread(target=listener.stop, daemon=True).start()
    elif mode == 'start':
        listener.start()
    elif mode == 'busy':
        node = lambda cls, **inputs: {'class_type': cls, 'inputs': inputs}
        prompt = {'1': node('EmptyLatentImage', width=512, height=512, batch_size=1),
                  '2': node('KSampler', seed=1, steps=60, latent_image=['1', 0])}
        state.enqueue(prompt, 'someone-else')
    elif mode == 'busy-model':
        node = lambda cls, **inputs: {'class_type': cls, 'inputs': inputs}
        prompt = {'1': node('CheckpointLoaderSimple', ckpt_name='RealVisXL_V5.0_fp16.safetensors'),
                  '2': node('EmptyLatentImage', width=512, height=512, batch_size=1),
                  '3': node('KSampler', seed=1, steps=240, model=['1', 0], latent_image=['2', 0])}
        state.enqueue(prompt, 'someone-else')
    elif mode == 'slow':
        state.slow_history = True
    elif mode == 'fast':
        state.slow_history = False
    elif mode == 'reboot':
        threading.Thread(target=reboot, daemon=True).start()
    elif mode == 'hang':
        if not path.startswith('/'):
            return {'error': 'hang needs path=/<endpoint>'}
        state.hang[path] = n
        return {'mode': mode, 'path': path, 'n': n, 'seconds': HANG_SECONDS}
    elif mode in BAD_CASES:
        state.bad.add(mode)
        return {'mode': mode, 'bad': sorted(state.bad)}
    elif mode == 'good':
        state.bad.clear()
        state.hang.clear()
    else:
        return {'error': f'unknown mode {mode}'}
    return {'mode': mode}


@app.post('/__preview/comfy')
async def preview_switch(mode: str = '', path: str = '', n: int = 1):
    result = switch(mode, wait=False, path=path, n=n)
    return JSONResponse(result, status_code=400 if 'error' in result else 200)


def serve(port):
    state.listener = Listener(port)
    state.listener.start()
