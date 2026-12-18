import tempfile
import time
import unittest
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services import model_downloads, model_requirements, models_api

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = """flux1-dev|hf_file|org/flux:flux1-dev.safetensors|diffusion_models||10
flux1-kontext-dev|hf_file|org/flux:kontext.safetensors|diffusion_models||10
flux1-ae|hf_file|org/flux:ae.safetensors|vae||10
flux-clip-l|hf_file|org/enc:clip_l.safetensors|text_encoders||10
flux-t5xxl-fp16|hf_file|org/enc:t5.safetensors|text_encoders||10
lumina2-base|hf_file|org/lumina:lumina.safetensors|diffusion_models||10
lumina2-gemma2|hf_file|org/lumina:gemma.safetensors|text_encoders||10
realvisxl-v5|hf_file|org/rv:rv.safetensors|checkpoints||10
"""
Disk = namedtuple("Disk", "total used free")


class ModelRequirementsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.models = self.root / "models"
        self.manifest = self.root / "manifest"
        self.manifest.write_text(MANIFEST)
        self.queue = model_downloads.ModelPullQueue(lambda: "")
        self.started = []
        self.queue.run_workflow = lambda jobs, installed: self.started.extend(job.name for job in jobs)
        app = FastAPI()
        app.include_router(models_api.create_router(self.manifest, self.manifest, self.models, self.root / "config",
                                                    lambda: "", queue=self.queue, comfy_queue=lambda: {"queue_running": [], "queue_pending": []}))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.access = patch.object(models_api.model_install, "check_source", return_value={"size_bytes": 10})
        self.check = self.access.start()
        self.addCleanup(self.access.stop)

    def write(self, relative):
        path = self.models / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 10)

    def test_every_listed_file_is_in_the_default_manifest(self):
        names = {line.split("|")[0] for line in (ROOT / "config/models.manifest.default").read_text().splitlines()
                 if line.strip() and not line.startswith("#")}
        table = model_requirements.table()
        self.assertEqual([], sorted(name for base, files in table.items() for name in [base, *files] if name not in names))
        self.assertEqual(["flux1-ae", "flux-clip-l", "flux-t5xxl-fp16"], table["flux1-dev"])
        self.assertEqual([], table["realvisxl-v5"])
        self.assertIn("lumina2-base", model_requirements.needed_by()["flux1-ae"])

    def test_realistic_vision_variants_need_vae_ft_mse(self):
        table = model_requirements.table()
        self.assertEqual(["vae-ft-mse"], [name for name in table["realistic-vision"] if name == "vae-ft-mse"])
        self.assertIn("vae-ft-mse", table["realistic-vision-v6-sd15"])
        self.manifest.write_text(MANIFEST + "vae-ft-mse|hf_file|org/vae:vae.safetensors|vae/vae-ft-mse||10\n"
                                 + "".join(f"{name}|hf_file|org/rv:{name}.safetensors|checkpoints||10\n"
                                           for name in ("realistic-vision", "realistic-vision-v6-sd15")))
        for name in ("realistic-vision", "realistic-vision-v6-sd15"):
            with self.subTest(name=name):
                self.write(f"checkpoints/{name}.safetensors")
                self.started.clear()
                for job in list(self.queue.jobs.values()):
                    job.state = "done"
                response = self.client.post(f"/api/models/{name}/get-missing")
                self.assertEqual(200, response.status_code, response.text)
                self.assertIn("vae-ft-mse", self.started)

    def test_requirements_endpoint(self):
        body = self.client.get("/api/models/requirements").json()
        self.assertEqual(["lumina2-gemma2", "flux1-ae"], body["requires"]["lumina2-base"])

    def test_get_missing_starts_only_missing_files(self):
        self.write("diffusion_models/flux1-dev.safetensors")
        self.write("text_encoders/clip_l.safetensors")
        response = self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual(["flux1-ae", "flux-t5xxl-fp16"], [job["name"] for job in response.json()["jobs"]])
        self.assertEqual(["flux1-ae", "flux-t5xxl-fp16"], self.started)

    def test_a_shared_file_downloads_once(self):
        first = self.client.post("/api/models/flux1-dev/get-missing").json()["jobs"]
        self.check.reset_mock()
        second = self.client.post("/api/models/lumina2-base/get-missing").json()["jobs"]
        self.assertEqual(["flux1-dev", "flux1-ae", "flux-clip-l", "flux-t5xxl-fp16", "lumina2-base", "lumina2-gemma2"], self.started)
        self.assertEqual(next(j for j in first if j["name"] == "flux1-ae")["started_at"],
                         next(j for j in second if j["name"] == "flux1-ae")["started_at"])
        # Only the new files are checked again; the running AE download is reused.
        # The checks run on a thread pool, so the calls arrive in any order.
        self.assertCountEqual(["org/lumina:lumina.safetensors", "org/lumina:gemma.safetensors"],
                              [call.args[0] for call in self.check.call_args_list])

    def test_checks_that_finish_out_of_order_keep_each_file_its_answer(self):
        def late(source, token):
            if source.endswith("lumina.safetensors"):
                time.sleep(0.2)
                return {"error": "lumina is gated"}
            return {"size_bytes": 10}
        self.check.side_effect = late
        response = self.client.post("/api/models/lumina2-base/get-missing")
        self.assertEqual(409, response.status_code)
        self.assertIn("lumina2-base: lumina is gated", response.json()["detail"])
        self.assertNotIn("lumina2-gemma2:", response.json()["detail"])
        self.assertNotIn("flux1-ae:", response.json()["detail"])
        self.assertEqual([], self.started)

    def test_a_failed_file_starts_again(self):
        self.client.post("/api/models/flux1-dev/get-missing")
        self.queue.jobs["flux1-ae"].state = "error"
        for name in ("flux1-dev", "flux-clip-l", "flux-t5xxl-fp16"):
            self.queue.jobs[name].state = "running"
        self.started.clear()
        self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(["flux1-ae"], self.started)

    def test_gated_source_points_to_settings_and_starts_nothing(self):
        self.check.side_effect = lambda source, token: {"error": "Access denied. Accept the source license and add an authorized Hugging Face token in Settings → API keys."} if source == "org/flux:flux1-dev.safetensors" else {"size_bytes": 10}
        response = self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(409, response.status_code)
        self.assertIn("flux1-dev: Access denied", response.json()["detail"])
        self.assertIn("Settings → API keys", response.json()["detail"])
        self.assertEqual([], self.started)

    def test_not_enough_disk_space(self):
        with patch.object(models_api.shutil, "disk_usage", return_value=Disk(100, 95, 5)):
            response = self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(409, response.status_code)
        self.assertIn("Not enough free disk space", response.json()["detail"])
        self.assertEqual([], self.started)

    def test_disk_check_uses_the_size_the_source_reports(self):
        self.check.side_effect = None
        self.check.return_value = {"size_bytes": 50}
        with patch.object(models_api.shutil, "disk_usage", return_value=Disk(1000, 900, 100)):
            response = self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(409, response.status_code)  # 4 files x 50 bytes; the manifest says 10 each
        self.assertEqual([], self.started)

    def test_exact_size_mismatch_is_refused_but_a_rounded_estimate_proceeds(self):
        self.check.return_value = {"size_bytes": 11}
        response = self.client.post("/api/models/realvisxl-v5/get-missing")
        self.assertEqual(409, response.status_code)
        self.assertIn("realvisxl-v5: Source size changed", response.json()["detail"])
        self.assertEqual([], self.started)
        self.manifest.write_text(MANIFEST.replace("checkpoints||10", "checkpoints||1.5GB"))
        self.check.return_value = {"size_bytes": 1_600_000_000}
        with patch.object(models_api.shutil, "disk_usage", return_value=Disk(10**10, 0, 10**10)):
            response = self.client.post("/api/models/realvisxl-v5/get-missing")
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual(["realvisxl-v5"], self.started)

    def test_every_gated_file_is_named(self):
        self.check.side_effect = lambda source, token: {"error": "Access denied."}
        detail = self.client.post("/api/models/flux1-dev/get-missing").json()["detail"]
        self.assertIn("flux1-dev: Access denied.", detail)
        self.assertIn("flux-t5xxl-fp16: Access denied.", detail)

    def test_a_shared_file_cannot_be_deleted_while_a_base_that_needs_it_downloads(self):
        self.write("vae/ae.safetensors")
        self.client.post("/api/models/flux1-dev/get-missing")
        response = self.client.post("/api/models/flux1-ae/delete")
        self.assertEqual(409, response.status_code)
        self.assertIn('Download "FLUX.1 dev"', response.json()["detail"])
        self.assertTrue((self.models / "vae/ae.safetensors").exists())

    def test_unknown_model_and_missing_catalog_entry(self):
        self.assertEqual(404, self.client.post("/api/models/nope/get-missing").status_code)
        self.manifest.write_text(MANIFEST.replace("flux-t5xxl-fp16|", "renamed-t5|"))
        response = self.client.post("/api/models/flux1-dev/get-missing")
        self.assertEqual(409, response.status_code)
        self.assertIn("flux-t5xxl-fp16 is not in the model catalog", response.json()["detail"])

    def test_delete_names_every_installed_base_that_needs_a_shared_file(self):
        for relative in ("vae/ae.safetensors", "diffusion_models/flux1-dev.safetensors",
                         "diffusion_models/lumina.safetensors"):
            self.write(relative)
        users = self.client.get("/api/models/usage").json()["models"]["flux1-ae"]["users"]
        self.assertEqual(["Lumina 2 Base", "FLUX.1 dev"], [u["label"] for u in users if u["kind"] == "base_model"])


if __name__ == "__main__":
    unittest.main()
