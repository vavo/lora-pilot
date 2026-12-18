import tempfile
import unittest
from pathlib import Path

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import model_downloads, models_api
from apps.Portal.services.model_downloads import ModelPullJob

MANIFEST = """flux1-ae|hf_file|org/flux:ae.safetensors|vae||10
flux-clip-l|hf_file|org/flux:clip_l.safetensors|text_encoders||10
twin|hf_file|org/other:ae.safetensors|vae||10
sdxl-base|hf_file|org/sdxl:base.safetensors|checkpoints||10
"""
RUN_ID = "a" * 32


def run(status, **extra):
    return dict(id=RUN_ID, status=status, spec={"output_name": "my_lora", "family": "sdxl"},
                models=[{"key": "pretrained_model_name_or_path", "model_name": "sdxl-base", "value": "", "exists": True}],
                template={}, **extra)


class ModelUsageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.models = self.root / "models"
        self.manifest = self.root / "manifest"
        self.manifest.write_text(MANIFEST)
        self.runs, self.queue_data = [], {"queue_running": [], "queue_pending": []}
        self.queue_error = None
        self.lora_names = ({}, {}, {})
        self.queue = model_downloads.ModelPullQueue(lambda: "")
        self.write("vae/ae.safetensors")
        self.write("checkpoints/base.safetensors")
        app = FastAPI()
        app.include_router(models_api.create_router(
            self.manifest, self.manifest, self.models, self.root / "config", lambda: "",
            queue=self.queue, runs=lambda: self.runs, comfy_queue=self.comfy, lora_names=lambda: self.lora_names))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def comfy(self):
        if getattr(self, "comfy_hook", None):
            return self.comfy_hook()
        if self.queue_error:
            raise self.queue_error
        return self.queue_data

    def write(self, relative):
        path = self.models / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 10)
        return path

    def usage(self):
        return self.client.get("/api/models/usage").json()

    def delete(self, name):
        return self.client.post(f"/api/models/{name}/delete")

    def test_shared_files_list_each_family_and_twin(self):
        users = self.usage()["models"]["flux1-ae"]["users"]
        labels = [item["label"] for item in users if item["kind"] == "family"]
        self.assertEqual(labels, ["Lumina-Image 2.0 training", "FLUX.1 training"])
        self.assertIn("shared_file", [item["kind"] for item in users])

    def test_trained_on_line_shows_the_name_of_the_lora_record(self):
        self.runs = [run("succeeded")]
        self.lora_names = ({RUN_ID: "Failed run"}, {"my_lora": "Failed run"}, {})
        labels = [u["label"] for u in self.usage()["models"]["sdxl-base"]["users"] if u["kind"] == "training_run"]
        self.assertEqual(labels, ['LoRA "Failed run" was trained on it'])

    def test_finished_run_is_a_user_and_active_run_blocks_delete(self):
        self.runs = [run("succeeded")]
        report = self.usage()["models"]["sdxl-base"]
        self.assertIn({"kind": "training_run", "run_id": RUN_ID, "label": 'LoRA "my_lora" was trained on it'}, report["users"])
        self.assertEqual(report["blockers"], [])
        self.assertEqual(self.delete("sdxl-base").status_code, 200)
        self.write("checkpoints/base.safetensors")
        self.runs = [run("queued")]
        response = self.delete("sdxl-base")
        self.assertEqual(response.status_code, 409)
        self.assertIn('Training run "my_lora" is queued', response.json()["detail"])
        self.assertTrue((self.models / "checkpoints/base.safetensors").exists())

    def test_comfy_queue_blocks_and_unreadable_queue_is_reported(self):
        self.queue_data = {"queue_running": [], "queue_pending": [
            [1, "p", {"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "base.safetensors"}}}, {}, []]]}
        report = self.usage()
        self.assertTrue(report["comfy_checked"])
        self.assertEqual(report["models"]["sdxl-base"]["blockers"][0]["kind"], "comfy_job")
        self.assertEqual(self.delete("sdxl-base").status_code, 409)
        self.queue_error = httpx.ReadTimeout("slow")
        report = self.usage()
        self.assertFalse(report["comfy_checked"])
        self.assertEqual(report["models"].get("sdxl-base", {"blockers": []})["blockers"], [])
        response = self.delete("sdxl-base")
        self.assertEqual(response.status_code, 409)
        self.assertIn("ComfyUI queue could not be checked", response.json()["detail"])
        self.assertTrue((self.models / "checkpoints/base.safetensors").exists())
        unknown = self.write("loras/hand.safetensors")
        self.assertEqual(self.client.post("/api/models/files/delete", json={"path": "loras/hand.safetensors"}).status_code, 409)
        self.assertTrue(unknown.exists())
        self.queue_error = httpx.ConnectError("stopped")
        self.assertTrue(self.usage()["comfy_checked"])
        self.assertEqual(self.delete("sdxl-base").status_code, 200)

    def test_queued_diffusers_loader_model_path_blocks_repo_delete(self):
        with self.manifest.open("a") as handle:
            handle.write("epicrealism-xl|hf_repo|org/epic|diffusers/epicrealism-xl|*|10\n")
        weights = self.write("diffusers/epicrealism-xl/unet/diffusion_pytorch_model.safetensors")
        self.queue_data = {"queue_running": [], "queue_pending": [
            [1, "p", {"1": {"class_type": "DiffusersLoader", "inputs": {"model_path": "epicrealism-xl"}}}, {}, []]]}
        report = self.usage()
        self.assertTrue(report["comfy_checked"])
        self.assertEqual(report["models"]["epicrealism-xl"]["blockers"][0]["kind"], "comfy_job")
        self.assertEqual(self.delete("epicrealism-xl").status_code, 409)
        self.assertTrue(weights.exists())
        self.queue_data = {"queue_running": [], "queue_pending": [
            [1, "p", {"1": {"class_type": "X", "inputs": {"name": "diffusers"}}}, {}, []]]}
        self.assertEqual(self.usage()["models"].get("epicrealism-xl", {"blockers": []})["blockers"], [])

    def test_malformed_comfy_queue_is_unavailable_and_blocks_delete(self):
        for bad in ({"queue_running": []}, {"queue_pending": []}, {"queue_running": [], "queue_pending": None},
                    {"queue_running": {}, "queue_pending": []}, ["queue_running", "queue_pending"], {}):
            self.queue_data = bad
            self.assertFalse(self.usage()["comfy_checked"], bad)
            response = self.delete("sdxl-base")
            self.assertEqual(response.status_code, 409, bad)
            self.assertIn("ComfyUI queue could not be checked", response.json()["detail"])
            self.assertTrue((self.models / "checkpoints/base.safetensors").exists())
        self.queue_data = {"queue_running": [], "queue_pending": []}
        report = self.usage()
        self.assertTrue(report["comfy_checked"])
        self.assertEqual(report["models"].get("sdxl-base", {"blockers": []})["blockers"], [])
        self.assertEqual(self.delete("sdxl-base").status_code, 200)

    def test_unreadable_comfy_job_is_unavailable_and_blocks_delete(self):
        unknown = self.write("loras/hand.safetensors")
        good = [1, "p", {"1": {"class_type": "X", "inputs": {"name": "other.safetensors"}}}, {}, []]
        for bad in ([1, "p", None, {}, []], [1, "p", [], {}, []], [1, "p"], {"prompt": {}}, None, "job",
                    [1, "p", {"1": None}, {}, []], [1, "p", {"1": {"class_type": "X"}}, {}, []],
                    [1, "p", {"1": {"class_type": "X", "inputs": None}}, {}, []]):
            for key in ("queue_running", "queue_pending"):
                self.queue_data = {"queue_running": [good], "queue_pending": [good]}
                self.queue_data[key] = [good, bad]
                self.assertFalse(self.usage()["comfy_checked"], (key, bad))
                response = self.delete("sdxl-base")
                self.assertEqual(response.status_code, 409, (key, bad))
                self.assertIn("ComfyUI queue could not be checked", response.json()["detail"])
                self.assertTrue((self.models / "checkpoints/base.safetensors").exists())
                response = self.client.post("/api/models/files/delete", json={"path": "loras/hand.safetensors"})
                self.assertEqual(response.status_code, 409, (key, bad))
                self.assertTrue(unknown.exists())
        self.queue_data = {"queue_running": [good], "queue_pending": [[2, "q", {}, {}, []]]}
        self.assertTrue(self.usage()["comfy_checked"])
        self.assertEqual(self.delete("sdxl-base").status_code, 200)

    def test_download_or_run_that_starts_after_the_comfy_read_still_blocks(self):
        def start_twin_download():
            self.queue.jobs["twin"] = ModelPullJob(name="twin")
            return self.queue_data
        self.comfy_hook = start_twin_download
        response = self.delete("flux1-ae")
        self.assertEqual(response.status_code, 409)
        self.assertIn('Download "twin"', response.json()["detail"])
        self.assertTrue((self.models / "vae/ae.safetensors").exists())
        del self.queue.jobs["twin"]

        def start_run():
            self.runs = [run("queued")]
            return self.queue_data
        self.comfy_hook = start_run
        self.assertEqual(self.delete("sdxl-base").status_code, 409)

    def test_download_of_sharing_entry_blocks(self):
        self.queue.jobs["twin"] = ModelPullJob(name="twin")
        report = self.usage()["models"]["flux1-ae"]
        self.assertEqual([item["kind"] for item in report["blockers"]], ["download"])
        self.assertEqual(self.delete("flux1-ae").status_code, 409)

    def test_unknown_file_is_listed_and_deletable(self):
        self.write("checkpoints/my-merge.safetensors")
        self.write("checkpoints/.hidden/skip.safetensors")
        self.write("checkpoints/notes.txt")
        (self.models / "link.safetensors").symlink_to(self.models / "checkpoints/my-merge.safetensors")
        files = self.usage()["files"]
        self.assertEqual([item["path"] for item in files], ["checkpoints/my-merge.safetensors"])
        self.assertEqual((files[0]["name"], files[0]["directory"], files[0]["size_bytes"]), ("my-merge.safetensors", "checkpoints", 10))
        response = self.client.post("/api/models/files/delete", json={"path": "checkpoints/my-merge.safetensors"})
        self.assertEqual((response.status_code, response.json()), (200, {"status": "ok", "deleted": 1}))
        self.assertFalse((self.models / "checkpoints/my-merge.safetensors").exists())

    def test_run_output_names_its_run_and_active_run_blocks(self):
        self.write(f"loras/ControlPilot/{RUN_ID}/out.safetensors")
        self.runs = [run("succeeded")]
        self.assertEqual(self.usage()["files"][0]["users"][0]["label"], "Made by training run my_lora")
        self.runs = [run("running")]
        response = self.client.post("/api/models/files/delete", json={"path": f"loras/ControlPilot/{RUN_ID}/out.safetensors"})
        self.assertEqual(response.status_code, 409)

    def test_unsafe_file_deletes_are_rejected(self):
        outside = self.root / "outside.safetensors"
        outside.write_bytes(b"x")
        (self.models / "escape").symlink_to(self.root)
        self.write(".download-state/x.safetensors")
        self.write("checkpoints/data.txt")
        for path, status in [(str(outside), 400), ("../outside.safetensors", 400), (".download-state/x.safetensors", 400),
                             ("checkpoints/data.txt", 400), ("escape/outside.safetensors", 400),
                             ("checkpoints/missing.safetensors", 404), ("vae/ae.safetensors", 409), ("", 400)]:
            with self.subTest(path=path):
                response = self.client.post("/api/models/files/delete", json={"path": path})
                self.assertEqual(response.status_code, status, response.text)
        link = self.models / "checkpoints/link.safetensors"
        link.symlink_to(outside)
        self.assertEqual(self.client.post("/api/models/files/delete", json={"path": "checkpoints/link.safetensors"}).status_code, 400)
        self.assertTrue(outside.exists() and (self.models / "vae/ae.safetensors").exists())
