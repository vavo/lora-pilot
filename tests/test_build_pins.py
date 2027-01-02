import re
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def read_pin(path, name):
    text = (ROOT / path).read_text()
    patterns = [
        rf"ARG {re.escape(name)}=([^\s#]*)",
        rf"{re.escape(name)} \?= ?([^\s#]*)",
        rf"^{re.escape(name)}=([^\s#]*)",
    ]
    for pattern in patterns:
        match = re.search(pattern, text, re.MULTILINE)
        if match:
            return match.group(1)
    raise AssertionError(f"{name} not found in {path}")


class BuildPinTests(unittest.TestCase):
    def test_docker_latest_requires_explicit_manual_opt_in(self):
        workflow = (ROOT / ".github/workflows/publish-docker.yml").read_text()
        build, promote = workflow.split("\n  promote:\n")
        self.assertIn("flavor: latest=false", build)
        self.assertNotIn("value=latest", build)
        self.assertIn("needs: validate", build)
        self.assertIn("if: github.event_name != 'pull_request'", build)
        self.assertIn("type=raw,value=dev,enable=${{ github.ref == 'refs/heads/main' }}", build)
        self.assertIn("type=ref,event=branch,prefix=preview-", build)
        self.assertIn("github.event_name == 'workflow_dispatch' && inputs.promote != ''", promote)
        self.assertNotIn("build-push-action", promote)

    def test_promotion_only_copies_matching_digest_from_main(self):
        workflow = (ROOT / ".github/workflows/publish-docker.yml").read_text()
        promote = workflow.split("\n  promote:\n")[1]
        guard = textwrap.dedent(promote.split("run: |\n")[1].split("      - uses:")[0])
        publish = textwrap.dedent(promote.split("run: |\n")[2])
        digest = "sha256:" + "a" * 64
        source = "sha-123abcd@" + digest
        mocks = """
        git() { [[ "$*" == "merge-base --is-ancestor 123abcd HEAD" ]]; }
        docker() {
            case "$3" in
                inspect) echo "Digest: $EXPECTED" ;;
                create) echo "$@" ;;
                *) return 1 ;;
            esac
        }
        """
        for ref, value, allowed in [
            ("main", source, True),
            ("preview", source, False),
            ("main", "dev", False),
            ("main", source.replace("123abcd", "7654321"), False),
            ("main", source[:-1] + "b", False),
        ]:
            with self.subTest(ref=ref, source=value):
                result = subprocess.run(
                    ["bash", "-ec", mocks + guard + publish], capture_output=True, text=True,
                    env=dict(os.environ, SOURCE=value, EXPECTED=digest, IMAGE_NAME="test/image",
                             GITHUB_REF="refs/heads/" + ref),
                )
                self.assertEqual(result.returncode == 0, allowed, result.stderr)
                expected = f"buildx imagetools create --prefer-index=false -t test/image:latest test/image@{digest}"
                self.assertEqual(result.stdout.strip(), expected if allowed else "")

    def test_copilot_cli_pin_matches_across_build_entrypoints(self):
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                self.assertEqual(read_pin(path, "COPILOT_CLI_VERSION"), "1.0.129")

    def test_kohya_installer_resolves_requirements_from_checkout(self):
        install_text = (ROOT / "scripts/build/install-kohya.sh").read_text()
        self.assertIn("cd /opt/pilot/repos/kohya_ss", install_text)
        self.assertIn("create_venv /opt/venvs/kohya", install_text)
        self.assertIn("install_service_gpu_stack /opt/venvs/kohya", install_text)
        self.assertIn("-c /opt/pilot/config/service-gpu-constraints.txt", install_text)
        self.assertIn('Path("pyproject.toml")', install_text)
        self.assertIn('--group cuda', install_text)
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            self.assertEqual(read_pin(path, "KOHYA_REF"), "v28.2.0")
            self.assertEqual(read_pin(path, "CROC_VERSION"), "11.7.5")
        self.assertNotIn("/opt/venvs/core", install_text)
        self.assertNotIn("grep -v", install_text)

    def test_kohya_maps_library_to_the_bundled_sd_scripts(self):
        installer = (ROOT / "scripts/build/install-kohya.sh").read_text()
        extract = installer.split("<<'PYTHON'\n", 1)[1].split("\nPYTHON", 1)[0]
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary) / "pyproject.toml"
            project.write_text('[project]\ndependencies = ["library", "gradio==6.33.0"]\n'
                               '[tool.uv.sources]\nlibrary = {path = "sd-scripts"}\n')
            result = subprocess.check_output(["python3", "-c", extract], cwd=temporary, text=True)
            self.assertEqual(result.splitlines(), ["./sd-scripts", "gradio==6.33.0"])

    def test_system_security_updates_are_targeted(self):
        installer = (ROOT / "scripts/build/install-system-tools.sh").read_text()
        before_nodesource = installer.split("https://deb.nodesource.com", 1)[0]
        self.assertIn("apt-get install -y --only-upgrade --no-install-recommends "
                      "apt libapt-pkg6.0 gnupg2 libc-bin libssl3", before_nodesource.splitlines())

    def test_node_tooling_uses_pinned_npm_version(self):
        expected_node = "24"
        expected_npm = "11.21.3"
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                self.assertEqual(read_pin(path, "NODE_MAJOR"), expected_node)
                self.assertEqual(read_pin(path, "NPM_VERSION"), expected_npm)

        make_text = (ROOT / "Makefile").read_text()
        system_tools = (ROOT / "scripts/build/install-system-tools.sh").read_text()

        self.assertIn('--build-arg NODE_MAJOR="$(NODE_MAJOR)"', make_text)
        self.assertIn('--build-arg NPM_VERSION="$(NPM_VERSION)"', make_text)
        self.assertIn(': "${NODE_MAJOR:?NODE_MAJOR is required}"', system_tools)
        self.assertIn(': "${NPM_VERSION:?NPM_VERSION is required}"', system_tools)
        self.assertIn("https://deb.nodesource.com/node_${NODE_MAJOR}.x", system_tools)
        self.assertNotIn("setup_20.x", system_tools)
        self.assertNotIn("| bash", system_tools)
        self.assertIn('npm install -g "npm@${NPM_VERSION}"', system_tools)

    def test_system_tools_include_zip_cli(self):
        system_tools = (ROOT / "scripts/build/install-system-tools.sh").read_text()
        self.assertIn("  zip \\\n", system_tools)
        self.assertIn("  unzip \\\n", system_tools)

    def test_media_tools_are_installed_and_checked_in_final_image(self):
        system_tools = (ROOT / "scripts/build/install-system-tools.sh").read_text()
        finalize = (ROOT / "scripts/build/finalize-runtime.sh").read_text()
        self.assertIn("  ffmpeg \\\n", system_tools)
        self.assertIn("ffmpeg -version\n", finalize)
        self.assertIn("ffprobe -version\n", finalize)

    def test_ai_toolkit_patch_removes_deprecated_next_dev_indicator(self):
        patch_text = (ROOT / "scripts/build/patches/patch-ai-toolkit.sh").read_text()

        self.assertIn("next.config.ts", patch_text)
        self.assertIn("devIndicators", patch_text)
        self.assertIn("buildActivity", patch_text)
        self.assertIn("cpus: 1", patch_text)
        self.assertIn("webpackMemoryOptimizations: true", patch_text)

    def test_ai_toolkit_ui_is_built_into_cross_platform_images(self):
        text = (ROOT / "scripts/build/install-ai-toolkit.sh").read_text()
        ui_block = text[text.index('if [[ "${INSTALL_AI_TOOLKIT_UI:-1}" == "1" ]]'):]

        self.assertIn("npm_config_build_from_source=true npm rebuild sqlite3", ui_block)
        self.assertIn("  npm run build\n", ui_block)
        self.assertNotIn("runtime will build missing assets on first start", ui_block)
        self.assertNotIn('"${BUILDPLATFORM}" == "${TARGETPLATFORM}"', ui_block)

    def test_ai_toolkit_security_overrides_precede_install_and_check_nested_sharp(self):
        installer = (ROOT / "scripts/build/install-ai-toolkit.sh").read_text()
        before, after = installer.split("  npm install\n", 1)
        for pin in ("dependencies.next=15.5.31", "overrides.sharp=0.35.5",
                    "overrides.cross-spawn=7.1.1", "overrides.shell-quote=1.11.0",
                    "dependencies.axios=1.21.0", "dependencies.systeminformation=5.33.16",
                    "overrides.follow-redirects=1.16.2", "overrides.undici=6.29.1",
                    "overrides.nanoid=3.3.18", "overrides.source-map-js=1.2.2",
                    "overrides.tar=7.5.24", "overrides[brace-expansion@1]=1.1.20",
                    "overrides[brace-expansion@2]=2.1.6"):
            self.assertIn(pin, before)
        self.assertIn("createRequire(require.resolve('next/package.json'))", after)
        self.assertIn("sharp.versions.sharp !== overrides.sharp", after)

    def test_ai_toolkit_patch_preserves_ltx23_model_support(self):
        patch = ROOT / "scripts/build/patches/patch-ai-toolkit.sh"
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "ai-toolkit"
            ltx2_dir = repo / "extensions_built_in/diffusion_models/ltx2"
            ltx2_dir.mkdir(parents=True)
            init_file = repo / "extensions_built_in/diffusion_models/__init__.py"
            init_file.write_text(
                "from .ltx2 import LTX2Model, LTX23Model\n"
                "AI_TOOLKIT_MODELS = [LTX2Model, LTX23Model]\n"
            )
            (ltx2_dir / "__init__.py").write_text(
                "from .ltx2 import LTX2Model, LTX23Model\n"
            )

            subprocess.run(["bash", str(patch), str(repo), "0"], check=True)

            self.assertTrue(ltx2_dir.is_dir())
            self.assertIn("LTX23Model", init_file.read_text())

    def test_core_install_verifies_hugging_face_cli(self):
        text = (ROOT / "scripts/build/install-core-stack.sh").read_text()

        self.assertIn("[[ -x /opt/venvs/core/bin/hf ]]", text)
        self.assertIn("/opt/venvs/core/bin/hf version", text)

    def test_invokeai_7_uses_required_dependency_pins(self):
        expected = {
            "INVOKEAI_VERSION": "7.0.2",
            "INVOKE_DIFFUSERS_VERSION": "0.43.0",
            "INVOKE_TRANSFORMERS_VERSION": "5.10.4",
        }
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                for name, value in expected.items():
                    self.assertEqual(read_pin(path, name), value)

    def test_invokeai_7_uses_supported_cuda_torch_stack(self):
        expected = {
            "INVOKE_TORCH_VERSION": "2.13.0+cu130",
            "INVOKE_TORCHVISION_VERSION": "0.28.0+cu130",
            "INVOKE_TORCH_INDEX_URL": "https://download.pytorch.org/whl/cu130",
            "INVOKE_XFORMERS_VERSION": "0.0.35",
        }
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                for name, value in expected.items():
                    self.assertEqual(read_pin(path, name), value)

    def test_legacy_profile_selects_matching_invoke_wheels(self):
        command = subprocess.check_output(
            ["make", "-n", "build", "CUDA_PROFILE=cu128"], cwd=ROOT, text=True
        )
        for arg in ("INVOKE_TORCH_VERSION=\"2.11.0+cu128\"",
                    "INVOKE_TORCHVISION_VERSION=\"0.26.0+cu128\"",
                    "INVOKE_TORCH_INDEX_URL=\"https://download.pytorch.org/whl/cu128\""):
            self.assertIn(arg, command)

    def test_comfy_uses_latest_verified_refs(self):
        expected = {
            "COMFYUI_REF": "v0.50.0",
            "COMFYUI_MANAGER_REF": "4.8",
            "COMFYUI_DOWNLOADER_REF": "03146df738191004a8aad8264dca5c3530907f56",
            "COMFYUI_GGUF_REF": "6ea2651e7df66d7585f6ffee804b20e92fb38b8a",
            "COMFYUI_VHS_REF": "079c7abc852394afeec2f516696b13372e23fb35",
            "OPENCV_VERSION": "4.11.0.86",
            "IMAGEIO_FFMPEG_VERSION": "0.6.0",
        }
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                for name, value in expected.items():
                    self.assertEqual(read_pin(path, name), value)

        install_text = (ROOT / "scripts/build/install-comfy.sh").read_text()
        comfy_script = (ROOT / "scripts/comfy.sh").read_text()
        self.assertIn(": \"${COMFYUI_DOWNLOADER_REF:?COMFYUI_DOWNLOADER_REF is required}\"", install_text)
        self.assertIn("comfyui_manager==${COMFYUI_MANAGER_REF}", install_text)
        self.assertIn("manager_requirements.txt", install_text)
        self.assertIn("${COMFYUI_DOWNLOADER_REF}", install_text)
        self.assertIn("MANAGER_FLAGS=(--enable-manager)", comfy_script)
        self.assertIn("COMFY_MANAGER_LEGACY_UI", comfy_script)
        self.assertIn("MANAGER_FLAGS=(--enable-manager-legacy-ui)", comfy_script)
        self.assertIn('COMFY_MANAGER_NETWORK_MODE="${COMFY_MANAGER_NETWORK_MODE:-personal_cloud}"', comfy_script)
        self.assertIn('COMFY_MANAGER_SECURITY_LEVEL="${COMFY_MANAGER_SECURITY_LEVEL:-normal}"', comfy_script)
        self.assertIn('"allow_git_url_install", "COMFY_MANAGER_ALLOW_GIT_URL_INSTALL"', comfy_script)
        self.assertIn('"allow_pip_install", "COMFY_MANAGER_ALLOW_PIP_INSTALL"', comfy_script)
        self.assertNotIn("custom_nodes/ComfyUI-Manager", install_text)
        self.assertNotIn("/opt/pilot/bundled/comfy-custom-nodes/ComfyUI-Manager", comfy_script)
        self.assertNotIn("git clone --depth 1 https://github.com/romandev-codex/ComfyUI-Downloader.git", install_text)

    def test_diffpipe_uses_latest_verified_ref(self):
        expected = "fa36dccb1c5cd0b9f70303a63d1670809b1fff2c"
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                self.assertEqual(read_pin(path, "DIFFPIPE_REF"), expected)

    def test_manager_pin_override_keeps_other_upstream_requirements(self):
        installer = (ROOT / "scripts/build/install-comfy.sh").read_text()
        fragment = installer.split('manager_requirement=', 1)[1].split('\nmkdir -p ', 1)[0]
        fragment = 'manager_requirement=' + fragment
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            requirements = folder / "manager_requirements.txt"
            output = folder / "installed.txt"
            fragment = fragment.replace('/opt/pilot/repos/ComfyUI/manager_requirements.txt', str(requirements))
            fragment = fragment.replace('/tmp/comfy-manager-req.txt', str(folder / 'resolved.txt'))
            capture = 'pip_install_in_venv() { cat "${@: -1}" > "$CAPTURE"; }\n'
            env = {**os.environ, 'COMFYUI_MANAGER_REF': '4.4.2', 'CAPTURE': str(output)}
            for upstream in ('comfyui_manager==4.2.2', 'comfyui-manager==4.4.2'):
                requirements.write_text(upstream + '\nnh3>=0.3.7\n')
                result = subprocess.run(['bash', '-ec', capture + fragment], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(output.read_text(), 'comfyui_manager==4.4.2\nnh3>=0.3.7\n')
            requirements.write_text('comfyui_manager>=4.2.2\n')
            result = subprocess.run(['bash', '-ec', capture + fragment], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)

    def test_core_stack_uses_cu130_torch_triplet(self):
        expected = {
            "TORCH_VERSION": "2.11.0",
            "TORCHVISION_VERSION": "0.26.0",
            "TORCHAUDIO_VERSION": "2.11.0",
            "XFORMERS_VERSION": "0.0.35",
            "TRANSFORMERS_VERSION": "5.11.0",
            "UV_VERSION": "0.13.4",
            "DEEPDIFF_VERSION": "9.1.0",
            "GGUF_VERSION": "0.19.0",
        }
        for path in ("Dockerfile", "build.env.example"):
            with self.subTest(path=path):
                for name, value in expected.items():
                    self.assertEqual(read_pin(path, name), value)

        make_text = (ROOT / "Makefile").read_text()
        self.assertEqual(read_pin("Makefile", "UV_VERSION"), expected["UV_VERSION"])
        self.assertIn("TORCH_VERSION ?= 2.11.0", make_text)
        self.assertIn("TORCHVISION_VERSION ?= 0.26.0", make_text)
        self.assertIn("TORCHAUDIO_VERSION ?= 2.11.0", make_text)
        self.assertRegex(make_text, r"TORCHVISION_VERSION \?= 0\.26\.0\nTORCHAUDIO_VERSION \?= 2\.11\.0\nTORCH_INDEX_URL \?= https://download\.pytorch\.org/whl/cu130")

        core_stack = (ROOT / "scripts/build/install-core-stack.sh").read_text()
        self.assertIn('"torchaudio==${TORCHAUDIO_VERSION}"', core_stack)
        self.assertRegex(core_stack, r'"xformers==\$\{XFORMERS_VERSION\}" \\\n\s+--index-url "\$\{TORCH_INDEX_URL\}"')
        self.assertIn('"uv==${UV_VERSION}"', core_stack)
        self.assertIn('"deepdiff==${DEEPDIFF_VERSION}"', core_stack)
        self.assertIn('"gguf==${GGUF_VERSION}"', core_stack)
        self.assertIn('core_import_modules="torchaudio ${core_import_modules}"', core_stack)
        self.assertIn('CORE_IMPORT_MODULES="${core_import_modules}"', core_stack)

    def test_runtime_service_dependencies_are_pinned(self):
        expected = {
            "FASTAPI_VERSION": "0.139.2",
            "UVICORN_VERSION": "0.50.0",
            "PYDANTIC_VERSION": "2.13.4",
            "PYTHON_MULTIPART_VERSION": "0.0.32",
            "FLASK_VERSION": "3.1.3",
            "FLASK_CORS_VERSION": "6.0.5",
            "REQUESTS_VERSION": "2.34.2",
            "PYTHON_DOTENV_VERSION": "1.2.2",
            "PYTHON_SOCKETIO_VERSION": "5.16.3",
            "WEBSOCKETS_VERSION": "16.0",
            "HTTPX_VERSION": "0.28.1",
            "MCP_VERSION": "2.3.0",
            "TENSORBOARD_VERSION": "2.21.0",
        }
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            with self.subTest(path=path):
                for name, value in expected.items():
                    self.assertEqual(read_pin(path, name), value)

        core_stack = (ROOT / "scripts/build/install-core-stack.sh").read_text()
        self.assertIn('"fastapi==${FASTAPI_VERSION}"', core_stack)
        self.assertIn('"uvicorn[standard]==${UVICORN_VERSION}"', core_stack)
        self.assertIn('"httpx==${HTTPX_VERSION}"', core_stack)

        diffpipe = (ROOT / "scripts/build/install-diffpipe.sh").read_text()
        self.assertIn(': "${TENSORBOARD_VERSION:?TENSORBOARD_VERSION is required}"', diffpipe)
        self.assertIn('"tensorboard==${TENSORBOARD_VERSION}"', diffpipe)

    def test_generated_invoke_constraints_use_invoke_torch_stack(self):
        env = os.environ.copy()
        env.update(
            {
                "TORCH_VERSION": "2.11.0",
                "TORCHVISION_VERSION": "0.26.0",
                "TORCHAUDIO_VERSION": "2.11.0",
                "XFORMERS_VERSION": "0.0.35",
                "BITSANDBYTES_VERSION": "0.49.2",
                "CORE_DIFFUSERS_VERSION": "0.38.0",
                "TRANSFORMERS_VERSION": "5.11.0",
                "UV_VERSION": "0.13.4",
                "DEEPDIFF_VERSION": "9.1.0",
                "GGUF_VERSION": "0.19.0",
                "OPENCV_VERSION": "4.11.0.86",
                "IMAGEIO_FFMPEG_VERSION": "0.6.0",
                "TOMLKIT_VERSION": "0.14.0",
                "PEFT_VERSION": "0.19.1",
                "ACCELERATE_VERSION": "1.14.0",
                "HF_HUB_VERSION": "1.19.0",
                "HF_TRANSFER_VERSION": "0.1.9",
                "FASTAPI_VERSION": "0.139.2",
                "UVICORN_VERSION": "0.50.0",
                "PYDANTIC_VERSION": "2.13.4",
                "PYTHON_MULTIPART_VERSION": "0.0.32",
                "FLASK_VERSION": "3.1.3",
                "FLASK_CORS_VERSION": "6.0.5",
                "REQUESTS_VERSION": "2.34.2",
                "PYTHON_DOTENV_VERSION": "1.2.2",
                "PYTHON_SOCKETIO_VERSION": "5.16.3",
                "WEBSOCKETS_VERSION": "16.0",
                "HTTPX_VERSION": "0.28.1",
                "MCP_VERSION": "2.3.0",
                "INVOKE_TORCH_VERSION": "2.7.1+cu128",
                "INVOKE_TORCHVISION_VERSION": "0.22.1+cu128",
                "INVOKE_XFORMERS_VERSION": "0.0.31.post1",
                "INVOKE_DIFFUSERS_VERSION": "0.37.0",
                "INVOKE_TRANSFORMERS_VERSION": "5.5.4",
                "INVOKE_ACCELERATE_VERSION": "1.14.0",
                "INVOKE_HF_HUB_VERSION": "1.22.0",
                "DIFFPIPE_DIFFUSERS_VERSION": "0.38.0",
                "DIFFPIPE_TRANSFORMERS_VERSION": "5.11.0",
                "TENSORBOARD_VERSION": "2.21.0",
            }
        )
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(
                ["bash", str(ROOT / "scripts/build/write-constraints.sh"), tmp],
                check=True,
                env=env,
            )
            constraints = (Path(tmp) / "invoke-constraints.txt").read_text()
            core_constraints = (Path(tmp) / "core-constraints.txt").read_text()
            diffpipe_constraints = (Path(tmp) / "diffpipe-constraints.txt").read_text()

        self.assertIn("torch==2.7.1+cu128\n", constraints)
        self.assertIn("torchvision==0.22.1+cu128\n", constraints)
        self.assertIn("xformers==0.0.31.post1\n", constraints)
        self.assertIn("diffusers==0.37.0\n", constraints)
        self.assertIn("transformers==5.5.4\n", constraints)
        self.assertNotIn("torch==2.11.0\n", constraints)
        self.assertNotIn("torchaudio==", constraints)
        self.assertIn("torchaudio==2.11.0\n", core_constraints)
        self.assertIn("torchaudio==2.11.0\n", diffpipe_constraints)
        self.assertIn("uv==0.13.4\n", core_constraints)
        self.assertIn("deepdiff==9.1.0\n", core_constraints)
        self.assertIn("gguf==0.19.0\n", core_constraints)
        for constraints_text in (core_constraints, diffpipe_constraints):
            self.assertIn("pillow==13.0.0\n", constraints_text)
            self.assertIn("opencv-python==4.11.0.86\n", constraints_text)
            self.assertIn("imageio-ffmpeg==0.6.0\n", constraints_text)

    def test_makefile_passes_service_install_flags_to_docker(self):
        text = (ROOT / "Makefile").read_text()
        for name in (
            "INSTALL_COMFY",
            "INSTALL_KOHYA",
            "INSTALL_DIFFPIPE",
            "INSTALL_AI_TOOLKIT_UI",
            "INSTALL_COPILOT_CLI",
        ):
            with self.subTest(name=name):
                self.assertIn(f"{name} ?= 1", text)
                self.assertIn(f"--build-arg {name}=$({name})", text)

    def test_makefile_passes_all_non_cache_docker_args(self):
        docker_text = (ROOT / "Dockerfile").read_text()
        make_text = (ROOT / "Makefile").read_text()
        docker_args = re.findall(
            r"^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=.*)?$",
            docker_text,
            re.MULTILINE,
        )
        make_args = set(
            re.findall(
                r"--build-arg\s+([A-Za-z_][A-Za-z0-9_]*)=",
                make_text,
            )
        )
        skipped = {"BUILDPLATFORM", "TARGETPLATFORM"}
        missing = [
            name
            for name in docker_args
            if name not in make_args and name not in skipped and not name.endswith("CACHE_BUST")
        ]
        self.assertEqual(missing, [])

    def test_service_scripts_are_copied_after_core_stack_for_cache_stability(self):
        text = (ROOT / "Dockerfile").read_text()
        core_run = text.index("\n    /opt/pilot/build/install-core-stack.sh")
        ai_toolkit_copy = text.index("COPY scripts/build/install-ai-toolkit.sh")
        invoke_copy = text.index("COPY scripts/build/install-invoke.sh")
        self.assertGreater(ai_toolkit_copy, core_run)
        self.assertGreater(invoke_copy, core_run)

    def test_dependency_cache_busts_cover_relevant_pins(self):
        text = (ROOT / "Dockerfile").read_text()
        expected = {
            "TORCH_CACHE_BUST": (
                "TORCH_VERSION",
                "TORCHVISION_VERSION",
                "TORCHAUDIO_VERSION",
                "XFORMERS_VERSION",
                "BITSANDBYTES_VERSION",
                "CORE_DIFFUSERS_VERSION",
                "TRANSFORMERS_VERSION",
                "DEEPDIFF_VERSION",
                "GGUF_VERSION",
                "HF_HUB_VERSION",
                "HF_TRANSFER_VERSION",
                "FASTAPI_VERSION",
                "PYDANTIC_VERSION",
                "MCP_VERSION",
            ),
            "DIFFPIPE_CACHE_BUST": (
                "DIFFPIPE_REF",
                "DIFFPIPE_DIFFUSERS_VERSION",
                "DIFFPIPE_TRANSFORMERS_VERSION",
                "TENSORBOARD_VERSION",
            ),
            "INVOKE_CACHE_BUST": (
                "INVOKEAI_VERSION",
                "INVOKE_TORCH_VERSION",
                "INVOKE_TORCHVISION_VERSION",
                "INVOKE_XFORMERS_VERSION",
                "INVOKE_DIFFUSERS_VERSION",
                "INVOKE_TRANSFORMERS_VERSION",
                "INVOKE_ACCELERATE_VERSION",
                "INVOKE_HF_HUB_VERSION",
            ),
            "AI_TOOLKIT_CACHE_BUST": (
                "AI_TOOLKIT_REF",
                "AI_TOOLKIT_DIFFUSERS_VERSION",
                "INSTALL_AI_TOOLKIT_UI",
            ),
        }
        for name, pins in expected.items():
            with self.subTest(name=name):
                match = re.search(rf"ARG {name}=([^\n]+)", text)
                self.assertIsNotNone(match)
                value = match.group(1)
                for pin in pins:
                    self.assertIn(pin, value)
                self.assertIn(f'echo "{name}=${{{name}}}" >/dev/null', text)

    def test_build_scripts_are_copied_before_they_are_used(self):
        lines = (ROOT / "Dockerfile").read_text().splitlines()
        copied = {}
        used = {}
        for index, line in enumerate(lines):
            for script in re.findall(r"scripts/build/(?:lib/|patches/)?([^\s/]+\.sh)", line):
                copied.setdefault(script, index)
            if line.lstrip().startswith("COPY "):
                continue
            for script in re.findall(r"/opt/pilot/build/(?:lib/|patches/)?([^\s/]+\.sh)", line):
                if not script.startswith("*"):
                    used.setdefault(script, index)

        missing = sorted(script for script in used if script not in copied)
        late = sorted(script for script, index in used.items() if copied.get(script, index + 1) > index)
        self.assertEqual(missing, [])
        self.assertEqual(late, [])

    def test_jupyter_and_ai_toolkit_use_verified_upstream_pins(self):
        for path in ("Dockerfile", "Makefile", "build.env.example"):
            self.assertEqual(read_pin(path, "JUPYTERLAB_VERSION"), "4.7.0")
            self.assertEqual(read_pin(path, "AI_TOOLKIT_REF"), "804978c157a2a86c97206c95f8d294b8341b74a2")

    def test_invoke_installs_local_xformers_to_shadow_core(self):
        text = (ROOT / "scripts/build/install-invoke.sh").read_text()
        self.assertIn(": \"${INVOKE_XFORMERS_VERSION:?INVOKE_XFORMERS_VERSION is required}\"", text)
        self.assertIn("\"xformers==${INVOKE_XFORMERS_VERSION}\"", text)

    def test_kohya_launchers_keep_the_image_environment_without_runtime_sync(self):
        for path in ("scripts/start-kohya.sh", "scripts/kohya.sh"):
            with self.subTest(path=path):
                text = (ROOT / path).read_text()
                self.assertIn("UV_PROJECT_ENVIRONMENT=/opt/venvs/kohya UV_NO_SYNC=1", text)
                self.assertNotIn("--noverify", text)
                self.assertIn("from transformers import CLIPImageProcessor, CLIPTextModel", text)
                self.assertNotIn('pip install', text)
                self.assertIn('/opt/venvs/kohya/bin/python', text)

    def test_diffusion_pipe_suppresses_tensorboard_pkg_resources_warning(self):
        text = (ROOT / "scripts/diffusion-pipe.sh").read_text()

        self.assertIn('TENSORBOARD_WARNING_FILTER="ignore:pkg_resources is deprecated as an API:UserWarning"', text)
        self.assertIn('TENSORBOARD_PYTHONWARNINGS="${PYTHONWARNINGS:+${PYTHONWARNINGS},}${TENSORBOARD_WARNING_FILTER}"', text)
        self.assertGreaterEqual(text.count('PYTHONWARNINGS="${TENSORBOARD_PYTHONWARNINGS}"'), 3)
        self.assertNotIn('PYTHONWARNINGS="${PYTHONWARNINGS:-ignore:pkg_resources is deprecated as an API:UserWarning}"', text)

    def test_make_build_runs_dockerfile_check_first(self):
        text = (ROOT / "Makefile").read_text()
        self.assertIn(".PHONY: help build build-check", text)
        self.assertIn("build: build-check", text)
        self.assertIn("docker buildx build --check --platform $(PLATFORM)", text)

    def test_ai_toolkit_import_smoke_is_skipped_for_cross_platform_builds(self):
        text = (ROOT / "scripts/build/install-ai-toolkit.sh").read_text()
        self.assertIn(
            'Skipping AI Toolkit import smoke during cross-platform build (${BUILDPLATFORM} -> ${TARGETPLATFORM})',
            text,
        )
        self.assertIn(
            'if [[ -z "${BUILDPLATFORM}" || -z "${TARGETPLATFORM}" || "${BUILDPLATFORM}" == "${TARGETPLATFORM}" ]]; then\n'
            "  /opt/venvs/ai-toolkit/bin/python -c 'import peft; import timm; import open_clip; import lycoris; import lycoris.kohya; import torchao; import optimum.quanto'",
            text,
        )


if __name__ == "__main__":
    unittest.main()
