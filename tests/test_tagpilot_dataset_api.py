import base64
import io
import json
import os
import tempfile
import unittest
import zipfile
from unittest import mock
from pathlib import Path

try:
    from apps.Portal import app as portal_app
    from apps.Portal.services import datasets_api, tagpilot_api
except ModuleNotFoundError as exc:
    if exc.name == "fastapi":
        portal_app = None
    else:
        raise


class TagPilotDatasetApiTests(unittest.TestCase):
    def test_archive_save_and_reload_preserve_generated_dataset(self):
        dataset_dir = datasets_api._DATASET_ROOT / '1_generated'
        dataset_dir.mkdir(parents=True)
        (dataset_dir / 'old.txt').write_text('old collection')
        provenance = {'id': 'generation-job', 'spec': {'trigger': 'original'},
                      'preparation': {'trigger': 'edited', 'formats': {'001.png': 'caption'}}}
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, 'w') as output:
            output.writestr('001.png', b'image')
            output.writestr('001.txt', 'edited, a reviewed portrait')
            output.writestr('generation.json', json.dumps(provenance))
        archive.seek(0)
        saved = tagpilot_api.tagpilot_save('1_generated', tagpilot_api.UploadFile(file=archive, filename='dataset.zip'))
        self.assertEqual(saved['name'], '1_generated')
        loaded = tagpilot_api.tagpilot_load(saved['name'])
        self.assertEqual(loaded['generation'], provenance)
        self.assertEqual({item['name'] for item in loaded['files']}, {'001.png', '001.txt'})
        self.assertEqual((dataset_dir / '001.txt').read_text(), 'edited, a reviewed portrait')
        self.assertFalse((datasets_api._DATASET_ROOT / '1_1_generated').exists())
        with zipfile.ZipFile(saved['zip']) as snapshot:
            self.assertEqual(json.loads(snapshot.read('generation.json')), provenance)

    def setUp(self):
        if portal_app is None:
            self.skipTest("FastAPI is not installed in this test environment")
        self.tmp = tempfile.TemporaryDirectory()
        self.old_workspace_root = portal_app.WORKSPACE_ROOT
        self.old_datasets_workspace_root = datasets_api.WORKSPACE_ROOT
        self.old_tagpilot_workspace_root = tagpilot_api.WORKSPACE_ROOT
        self.old_dataset_root = datasets_api._DATASET_ROOT
        self.old_dataset_zip_root = datasets_api._DATASET_ZIP_ROOT
        self.old_output_root = portal_app._OUTPUT_ROOT

        workspace = Path(self.tmp.name)
        portal_app.WORKSPACE_ROOT = datasets_api.WORKSPACE_ROOT = tagpilot_api.WORKSPACE_ROOT = workspace
        datasets_api._DATASET_ROOT = workspace / "datasets"
        datasets_api._DATASET_ZIP_ROOT = workspace / "datasets" / "ZIPs"
        portal_app._OUTPUT_ROOT = workspace / "outputs"

    def tearDown(self):
        portal_app.WORKSPACE_ROOT = self.old_workspace_root
        datasets_api.WORKSPACE_ROOT = self.old_datasets_workspace_root
        tagpilot_api.WORKSPACE_ROOT = self.old_tagpilot_workspace_root
        datasets_api._DATASET_ROOT = self.old_dataset_root
        datasets_api._DATASET_ZIP_ROOT = self.old_dataset_zip_root
        portal_app._OUTPUT_ROOT = self.old_output_root
        self.tmp.cleanup()

    def test_tagpilot_load_returns_images_and_tags(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        image_bytes = b"\xff\xd8sample-image"
        (dataset_dir / "photo.jpg").write_bytes(image_bytes)
        (dataset_dir / "photo.txt").write_text("sample, tag", encoding="utf-8")

        payload = tagpilot_api.tagpilot_load("sample")

        files = {item["name"]: item for item in payload["files"]}
        self.assertEqual(payload["name"], "1_sample")
        self.assertEqual(set(files), {"photo.jpg", "photo.txt"})
        self.assertEqual(files["photo.jpg"]["b64"], base64.b64encode(image_bytes).decode("utf-8"))
        self.assertEqual(base64.b64decode(files["photo.txt"]["b64"]).decode("utf-8"), "sample, tag")

    def test_tagpilot_load_pagination(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        (dataset_dir / "a.jpg").write_bytes(b"1")
        (dataset_dir / "b.jpg").write_bytes(b"2")
        (dataset_dir / "c.txt").write_text("tag", encoding="utf-8")
        (dataset_dir / "d.txt").write_text("meta", encoding="utf-8")

        payload = tagpilot_api.tagpilot_load("sample", offset=1, limit=2)
        payload_all = tagpilot_api.tagpilot_load("sample", offset=0, limit=0)

        self.assertEqual(payload["name"], "1_sample")
        self.assertEqual([item["name"] for item in payload["files"]], ["b.jpg", "c.txt"])
        self.assertEqual(payload["offset"], 1)
        self.assertEqual(payload["limit"], 2)
        self.assertEqual(payload["returned"], 2)
        self.assertEqual(payload["total"], 4)

        self.assertEqual(payload_all["returned"], 4)
        self.assertEqual(payload_all["total"], 4)
        self.assertEqual(len(payload_all["files"]), 4)

    def test_tagpilot_load_resolves_exact_listed_dataset_name(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_my dataset"
        dataset_dir.mkdir(parents=True)
        (dataset_dir / "photo.jpg").write_bytes(b"image")
        (dataset_dir / "photo.txt").write_text("exact folder", encoding="utf-8")

        payload = tagpilot_api.tagpilot_load("1_my dataset")

        self.assertEqual(payload["name"], "1_my dataset")
        self.assertFalse((datasets_api._DATASET_ROOT / "1_my_dataset").exists())

    def test_tagpilot_save_item_does_not_double_prefix_loaded_dataset(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        upload = tagpilot_api.UploadFile(file=io.BytesIO(b"image"), filename="photo.jpg")

        payload = tagpilot_api.tagpilot_save_item(
            name="1_sample",
            file=upload,
            tags="saved, tag",
            reset=True,
            done=True,
        )

        self.assertEqual(Path(payload["path"]).name, "1_sample")
        self.assertTrue((dataset_dir / "photo.jpg").exists())
        self.assertEqual((dataset_dir / "photo.txt").read_text(encoding="utf-8"), "saved, tag")
        self.assertFalse((datasets_api._DATASET_ROOT / "1_1_sample").exists())

    def test_dataset_file_iteration_skips_symlinks(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        (dataset_dir / "photo.jpg").write_bytes(b"image")
        outside = Path(self.tmp.name) / "outside.txt"
        outside.write_text("outside", encoding="utf-8")

        try:
            (dataset_dir / "outside.txt").symlink_to(outside)
        except OSError:
            self.skipTest("symlink creation is not available")

        files = [p.name for p in datasets_api._iter_dataset_files(dataset_dir)]

        self.assertEqual(files, ["photo.jpg"])

    def test_upload_dataset_rejects_oversized_archive(self):
        original_limit = datasets_api.DATASET_UPLOAD_MAX_BYTES
        try:
            datasets_api.DATASET_UPLOAD_MAX_BYTES = 8
            payload = tagpilot_api.UploadFile(file=io.BytesIO(b"x" * 16), filename="oversized.zip")
            with self.assertRaises(portal_app.HTTPException) as cm:
                datasets_api.upload_dataset(payload)
            self.assertEqual(cm.exception.status_code, 413)
            self.assertIn("upload exceeds limit", cm.exception.detail)
        finally:
            datasets_api.DATASET_UPLOAD_MAX_BYTES = original_limit

    def test_dataset_file_iteration_skips_symlinked_directories(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        (outside / "secret.jpg").write_bytes(b"outside")

        try:
            (dataset_dir / "linked").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("symlink creation is not available")

        files = list(datasets_api._iter_dataset_files(dataset_dir))

        self.assertEqual(files, [])

    def test_tagpilot_save_rejects_symlinked_dataset_directory(self):
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        datasets_api._DATASET_ROOT.mkdir(parents=True)
        try:
            (datasets_api._DATASET_ROOT / "1_escape").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("symlink creation is not available")

        upload = tagpilot_api.UploadFile(file=io.BytesIO(b"not a zip"), filename="dataset.zip")
        with self.assertRaises(portal_app.HTTPException) as cm:
            tagpilot_api.tagpilot_save("escape", upload)

        self.assertEqual(cm.exception.status_code, 400)
        self.assertFalse((outside / "dataset.zip").exists())

    def test_tagpilot_save_rejects_in_root_symlink_alias(self):
        victim = datasets_api._DATASET_ROOT / "1_victim"
        victim.mkdir(parents=True)
        (victim / "keep.txt").write_text("keep", encoding="utf-8")
        try:
            (datasets_api._DATASET_ROOT / "1_alias").symlink_to(victim, target_is_directory=True)
        except OSError:
            self.skipTest("symlink creation is not available")

        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("replace.txt", "replace")
        archive.seek(0)
        with self.assertRaises(portal_app.HTTPException) as cm:
            tagpilot_api.tagpilot_save(
                "alias",
                tagpilot_api.UploadFile(file=archive, filename="alias.zip"),
            )

        self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual((victim / "keep.txt").read_text(encoding="utf-8"), "keep")
        self.assertFalse((victim / "replace.txt").exists())

    def test_tagpilot_save_does_not_select_reserved_zip_store(self):
        zip_dir = datasets_api._DATASET_ZIP_ROOT
        zip_dir.mkdir(parents=True)
        keep = zip_dir / "keep.zip"
        keep.write_bytes(b"keep")
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("new.txt", "new")
        archive.seek(0)

        tagpilot_api.tagpilot_save(
            "ZIPs",
            tagpilot_api.UploadFile(file=archive, filename="new.zip"),
        )

        self.assertEqual(keep.read_bytes(), b"keep")
        self.assertEqual((datasets_api._DATASET_ROOT / "1_ZIPs" / "new.txt").read_text(), "new")

    def test_tagpilot_save_prefers_exact_dataset_name_over_canonical_collision(self):
        exact = datasets_api._DATASET_ROOT / "1_a~"
        canonical = datasets_api._DATASET_ROOT / "1_a"
        exact.mkdir(parents=True)
        canonical.mkdir()
        (exact / "exact.txt").write_text("exact", encoding="utf-8")
        (canonical / "canonical.txt").write_text("canonical", encoding="utf-8")
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("replacement.txt", "replacement")
        archive.seek(0)

        tagpilot_api.tagpilot_save(
            "1_a~",
            tagpilot_api.UploadFile(file=archive, filename="replacement.zip"),
        )

        self.assertFalse((exact / "exact.txt").exists())
        self.assertEqual((exact / "replacement.txt").read_text(), "replacement")
        self.assertEqual((canonical / "canonical.txt").read_text(), "canonical")

    def test_tagpilot_save_rejects_symlink_inserted_during_upload(self):
        victim = datasets_api._DATASET_ROOT / "1_victim"
        victim.mkdir(parents=True)
        (victim / "keep.txt").write_text("keep", encoding="utf-8")
        alias = datasets_api._DATASET_ROOT / "1_alias"
        original_stream = tagpilot_api._stream_upload_to_path

        def stream_with_symlink(upload, destination, *, max_bytes):
            alias.symlink_to(victim, target_is_directory=True)
            return original_stream(upload, destination, max_bytes=max_bytes)

        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("replacement.txt", "replacement")
        archive.seek(0)
        tagpilot_api._stream_upload_to_path = stream_with_symlink
        try:
            with self.assertRaises(portal_app.HTTPException) as cm:
                tagpilot_api.tagpilot_save(
                    "alias",
                    tagpilot_api.UploadFile(file=archive, filename="alias.zip"),
                )
        finally:
            tagpilot_api._stream_upload_to_path = original_stream

        self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual((victim / "keep.txt").read_text(), "keep")
        self.assertFalse((victim / "replacement.txt").exists())

    def test_tagpilot_save_replaces_existing_dataset(self):
        dataset_dir = datasets_api._DATASET_ROOT / "1_sample"
        dataset_dir.mkdir(parents=True)
        (dataset_dir / "old.txt").write_text("old", encoding="utf-8")
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("new.txt", "new")
        archive.seek(0)

        payload = tagpilot_api.tagpilot_save(
            "sample",
            tagpilot_api.UploadFile(file=archive, filename="sample.zip"),
        )

        self.assertEqual(payload["status"], "saved")
        self.assertFalse((dataset_dir / "old.txt").exists())
        self.assertEqual((dataset_dir / "new.txt").read_text(encoding="utf-8"), "new")

    def test_tagpilot_save_creates_missing_dataset(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("photo.txt", "tags")
        archive.seek(0)

        payload = tagpilot_api.tagpilot_save(
            "new dataset",
            tagpilot_api.UploadFile(file=archive, filename="new.zip"),
        )

        dataset_dir = datasets_api._DATASET_ROOT / "1_new_dataset"
        self.assertEqual(payload["status"], "saved")
        self.assertEqual((dataset_dir / "photo.txt").read_text(encoding="utf-8"), "tags")

    def test_tagpilot_save_rejects_empty_archive(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w"):
            pass
        archive.seek(0)

        with self.assertRaises(portal_app.HTTPException) as cm:
            tagpilot_api.tagpilot_save(
                "empty",
                tagpilot_api.UploadFile(file=archive, filename="empty.zip"),
            )

        self.assertEqual(cm.exception.status_code, 500)
        self.assertFalse((datasets_api._DATASET_ROOT / "1_empty").exists())


if __name__ == "__main__":
    unittest.main()


class TagPilotCaptionApiTests(unittest.TestCase):
    def setUp(self):
        if portal_app is None:
            self.skipTest("FastAPI is not installed in this test environment")
        self.tmp = tempfile.TemporaryDirectory()
        self.old = (tagpilot_api.WORKSPACE_ROOT, datasets_api._DATASET_ROOT, datasets_api._DATASET_ZIP_ROOT)
        workspace = Path(self.tmp.name)
        tagpilot_api.WORKSPACE_ROOT = workspace
        datasets_api._DATASET_ROOT = workspace / "datasets"
        datasets_api._DATASET_ZIP_ROOT = workspace / "datasets" / "ZIPs"
        self.root = datasets_api._DATASET_ROOT / "1_robot"
        self.root.mkdir(parents=True)
        (self.root / "a.png").write_bytes(b"png")

    def tearDown(self):
        tagpilot_api.WORKSPACE_ROOT, datasets_api._DATASET_ROOT, datasets_api._DATASET_ZIP_ROOT = self.old
        self.tmp.cleanup()

    def save(self, **body):
        return tagpilot_api.tagpilot_caption({"dataset": "1_robot", "image": "a.png", "text": "a robot", **body})

    def refused(self, status, **body):
        with self.assertRaises(portal_app.HTTPException) as caught:
            self.save(**body)
        self.assertEqual(caught.exception.status_code, status)

    def test_writes_the_sidecar_and_replaces_it(self):
        self.save()
        self.assertEqual((self.root / "a.txt").read_text(), "a robot")
        self.save(text="a clay robot")
        self.assertEqual((self.root / "a.txt").read_text(), "a clay robot")
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["a.png", "a.txt"])

    def test_blank_text_removes_the_sidecar(self):
        self.save()
        (self.root / "a.caption").write_text("old")
        self.save(text="  \n")
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["a.png"])
        self.save(text="")

    def test_wrong_types_answer_400(self):
        for body in ({"dataset": 5}, {"image": None}, {"text": 7}, {"text": ["x"]}, {"dataset": ["1_robot"]}):
            self.refused(400, **body)
        with self.assertRaises(portal_app.HTTPException) as caught:
            tagpilot_api.tagpilot_caption({})
        self.assertEqual(caught.exception.status_code, 400)

    def test_text_is_capped(self):
        self.refused(400, text="x" * (tagpilot_api._TAGPILOT_CAPTION_MAX + 1))
        self.save(text="x" * tagpilot_api._TAGPILOT_CAPTION_MAX)

    def test_paths_outside_the_dataset_are_refused(self):
        outside = datasets_api._DATASET_ROOT / "other.png"
        outside.write_bytes(b"x")
        for image in ("../other.png", "/etc/passwd.png", "sub/../a.png", "", "a.txt", "a.png/", "..\\a.png"):
            self.refused(400, image=image)
        self.assertFalse((datasets_api._DATASET_ROOT / "other.txt").exists())

    def test_symlink_out_of_the_root_is_refused(self):
        target = Path(self.tmp.name) / "secret.png"
        target.write_bytes(b"x")
        (self.root / "link.png").symlink_to(target)
        (self.root / "dir").symlink_to(Path(self.tmp.name))
        self.refused(400, image="link.png")
        self.refused(400, image="dir/secret.png")
        self.assertFalse((Path(self.tmp.name) / "secret.txt").exists())

    def test_missing_image_and_dataset_answer_404(self):
        self.refused(404, image="missing.png")
        self.refused(404, dataset="1_nothing")

    def test_dataset_names_with_numbers_stay_apart(self):
        other = datasets_api._DATASET_ROOT / "1_10_robot"
        other.mkdir()
        (other / "a.png").write_bytes(b"png")
        self.save(dataset="1_10_robot", text="ten")
        self.assertFalse((self.root / "a.txt").exists())
        self.assertEqual((other / "a.txt").read_text(), "ten")
        self.save(text="one")
        self.assertEqual((self.root / "a.txt").read_text(), "one")
        self.assertEqual((other / "a.txt").read_text(), "ten")

    def test_same_stem_in_two_folders_pairs_within_its_own_folder(self):
        for name in ("x", "y"):
            (self.root / name).mkdir()
            (self.root / name / "a.png").write_bytes(b"png")
        self.save(image="x/a.png", text="in x")
        self.assertEqual((self.root / "x" / "a.txt").read_text(), "in x")
        self.assertFalse((self.root / "y" / "a.txt").exists())
        self.assertFalse((self.root / "a.txt").exists())
        self.save(image="y/a.png", text="in y")
        self.assertEqual((self.root / "x" / "a.txt").read_text(), "in x")

    def test_loads_back_through_tagpilot_load(self):
        self.save(text="round trip")
        names = {item["name"]: item for item in tagpilot_api.tagpilot_load("1_robot")["files"]}
        self.assertEqual(base64.b64decode(names["a.txt"]["b64"]), b"round trip")

    def test_two_images_with_one_stem_answer_409(self):
        (self.root / "a.jpg").write_bytes(b"jpg")
        for image in ("a.png", "a.jpg"):
            with self.assertRaises(portal_app.HTTPException) as caught:
                self.save(image=image)
            self.assertEqual(caught.exception.status_code, 409)
            self.assertIn("share the caption file a.txt", caught.exception.detail)
        self.assertFalse((self.root / "a.txt").exists())

    def count(self):
        # The two server counts (the image list and the dataset summary) must agree with each other.
        listed = sum(1 for entry in datasets_api._dataset_image_entries(self.root) if entry["captioned"])
        self.assertEqual(listed, datasets_api._scan_dataset_dir(self.root).captioned_images)
        return listed

    def test_uppercase_sidecars_are_replaced_or_removed_and_counts_agree(self):
        (self.root / "a.TXT").write_text("old")
        (self.root / "a.Caption").write_text("older")
        (self.root / "a.png").write_bytes(b"png")
        self.save(text="new text")
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["a.png", "a.txt"])
        self.assertEqual((self.root / "a.txt").read_text(), "new text")
        self.assertEqual(self.count(), 1)
        (self.root / "a.TXT").write_text("again")
        self.save(text=" ")
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ["a.png"])
        self.assertEqual(self.count(), 0)

    def case_insensitive(self):
        probe = self.root / "Probe.TMP"
        probe.write_text("")
        try:
            return (self.root / "probe.tmp").exists()
        finally:
            probe.unlink()

    def test_old_spelling_that_names_the_new_caption_becomes_lowercase(self):
        # On a case-insensitive filesystem (macOS, Windows) the save over a.TXT keeps the old spelling a.TXT.
        # There the real filesystem runs. On a case-sensitive one, os.replace is made to act the same way.
        (self.root / "a.TXT").write_text("old")
        (self.root / "a.Caption").write_text("older")
        real_replace = portal_app.os.replace
        alias = str(self.root / "a.TXT")

        def replace_keeping_the_old_spelling(source, target):
            if target == str(self.root / "a.txt") and os.path.lexists(alias):
                target = alias
            real_replace(source, target)

        with mock.patch.object(portal_app.os, "replace", real_replace if self.case_insensitive() else replace_keeping_the_old_spelling):
            self.save(text="new text")
        self.assertEqual(sorted(os.listdir(self.root)), ["a.png", "a.txt"])
        self.assertEqual((self.root / "a.txt").read_text(), "new text")
        self.assertEqual(self.count(), 1)

    def test_a_failed_rename_to_lowercase_keeps_the_caption_and_leaves_no_temp_file(self):
        (self.root / "a.TXT").write_text("old")
        real_replace = portal_app.os.replace
        alias = str(self.root / "a.TXT")
        calls = []

        def replace(source, target):
            calls.append(target)
            if len(calls) == 1:
                # The save: keep the old spelling, as a case-insensitive filesystem does.
                return real_replace(source, alias if target == str(self.root / "a.txt") else target)
            raise PermissionError("locked")

        with mock.patch.object(portal_app.os, "replace", replace):
            self.refused(500, text="new text")
        self.assertEqual(sorted(os.listdir(self.root)), ["a.TXT", "a.png"])
        self.assertEqual((self.root / "a.TXT").read_text(), "new text")

    def test_both_counts_agree_after_save_and_clear_for_every_spelling(self):
        for spelling in ("a.txt", "a.TXT", "a.Txt", "a.caption", "a.Caption", "a.CAPTION"):
            with self.subTest(spelling=spelling):
                (self.root / spelling).write_text("old")
                self.assertEqual(self.count(), 1, "an old caption in any spelling counts")
                self.save(text="new text")
                self.assertEqual(sorted(os.listdir(self.root)), ["a.png", "a.txt"])
                self.assertEqual(self.count(), 1)
                self.save(text="")
                self.assertEqual(sorted(os.listdir(self.root)), ["a.png"])
                self.assertEqual(self.count(), 0)

    def test_lone_surrogate_answers_400(self):
        self.refused(400, text="\ud800x")

    def test_stale_caption_sidecar_goes_on_a_text_save(self):
        (self.root / "b.png").write_bytes(b"x")
        (self.root / "b.caption").write_text("old")
        (self.root / "b.CAPTION").write_text("older")
        self.save(image="b.png", text="new")
        self.assertEqual(sorted(p.name for p in self.root.iterdir() if p.name.startswith("b.")), ["b.png", "b.txt"])

    def test_a_dataset_used_by_a_run_answers_409(self):
        original = portal_app._lora_records.active_run_uses
        portal_app._lora_records.active_run_uses = lambda name: name == "1_robot"
        try:
            self.refused(409)
        finally:
            portal_app._lora_records.active_run_uses = original
        self.assertFalse((self.root / "a.txt").exists())
        self.save()
