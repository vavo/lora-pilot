# Browser tests of user paths

These tests click through ControlPilot in a real Chromium, as a user does. Each test is one user path from start to end.

| Test | Path |
|---|---|
| `test_fresh_box_generate.py` | A fresh box → get a base model → generate an image → find it in the Gallery |
| `test_harness_safety.py` | The harness itself: no path outside the temp folder, no endless image wait |
| `test_gallery_speed.py` | 500 photos over a slow link → the first tiles show → a new tab uses the cached thumbnails → 10 x Next in the viewer |
| `test_dataset_train_generate.py` | Get SD 1.5 → new LoRA → upload photos → type captions → train → choose the checkpoint → the Training list → generate with the LoRA |

## Run them

```sh
python3 -m pip install playwright==1.63.0
python3 -m playwright install chromium
python3 -m unittest discover -s tests/e2e -t tests/e2e
```

The normal `python3 -m unittest discover -s tests` run does not include these tests. CI runs them as a separate step.

## What is real and what is fake

The tests start the real ControlPilot app from this checkout, with an empty workspace in a temp folder. `fakes/app.py` replaces the parts that need a GPU or the network:

- **ComfyUI:** `fakes/fake_comfy.py` follows the real HTTP and websocket contracts. It writes flat-colour PNGs with the API graph in a `prompt` text chunk, like the real `SaveImage`.
- **Model downloads:** a pull writes an empty sparse file of the catalog size.
- **Training:** `fakes/fake_trainer.py` stands in for Kohya's `train_network.py` (SD 1.5). It reads the config, prints progress like Kohya and writes small, valid LoRA files.
- **`supervisorctl` and `nvidia-smi`:** small shell stubs. All services report RUNNING.

AI captioning is not covered: it needs the Qwen3-VL captioner or an API key. The test types each caption.

The server gets a clean environment: every path (`MODELS_DIR`, `MODELS_MANIFEST`, `HOME` and the rest) points into the temp folder, and no token from your shell reaches it. A fake download refuses any target outside the run's models folder. `test_harness_safety.py` checks both, and checks that a broken or stuck image fails the wait at once or within its limit.

The local run blocks every request that leaves `127.0.0.1`, such as TagPilot's JSZip and Cropper from a CDN. The tested paths do not use them. The Gallery speed test is the exception: Playwright turns off the browser cache while a route is set, so that test sets `block_offsite = False` and fails when a request leaves the box.

The fakes do not prove image quality, real downloads, real training or GPU memory use.

## Run them against a real box

Set `LP_E2E_BASE_URL` to a running LoRA Pilot, for example a test pod:

```sh
LP_E2E_BASE_URL=http://<pod-address>:7878 python3 -m unittest discover -s tests/e2e -t tests/e2e
```

When the box has a ControlPilot password, also set `LP_E2E_PASSWORD`. Then nothing local starts. The tests download models (RealVisXL v5 and SD 1.5 Base, if missing), generate images and train one SD 1.5 LoRA on that box, so use a test pod only. Each run uses new prompts and a new LoRA name, so earlier runs on the same box do not count. A step that needs a fake skips itself.

## Other switches

- `LP_E2E_HEADED=1` shows the browser.
- `LP_E2E_KEEP=1` keeps the temp workspace and prints its path.
- On a failure, a screenshot and the server log go to `/tmp/lp-e2e-artifacts` (`LP_E2E_ARTIFACTS`). CI keeps them as the `e2e-artifacts` artifact.
