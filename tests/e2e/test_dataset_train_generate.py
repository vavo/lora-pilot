"""User path: upload photos -> caption them -> train a LoRA -> see it -> generate with it.

Locally it runs on the fake services of fakes/app.py, with a fake trainer (fakes/fake_trainer.py).
With LP_E2E_BASE_URL it drives a real box: it then trains a real SD 1.5 LoRA, so use a test pod.

Out of scope: AI captioning. It needs the Qwen3-VL captioner or an API key. The test types each caption by hand.
"""
import re
import shutil
import tempfile
from pathlib import Path

from PIL import Image

from harness import BrowserTest

NAME = 'Fox toy'
TRIGGER = 'foxtoyxp'
PROMPT = 'a toy fox on a wooden table'
PHOTOS = 10  # The LoRA page asks for 10 photos before it opens Captions.
SLOW = 60_000 if BrowserTest.local else 3_600_000


class DatasetTrainGenerate(BrowserTest):
    def test_upload_caption_train_and_generate_with_the_lora(self):
        page = self.page
        photos = self.make_photos()

        # A base model the trainer accepts: SD 1.5 Base, from the Models page.
        page.goto('/#models')
        hero = page.locator('.models-hero')
        installed = page.get_by_role('button', name='Details')
        page.locator('.models-hero, .models-group').first.wait_for()
        if hero.count():
            card = page.locator('.models-card').filter(has_text='SD 1.5 Base')
            card.get_by_role('button', name='Get this model').click()
            installed.first.wait_for(timeout=SLOW)

        # New LoRA: SD 1.5 sits in the Advanced fold. "My photos" adds the photos on the next screen.
        page.goto('/#loras/new')
        page.locator('#lw-name').fill(NAME)
        page.locator('.lw-fold summary').click()
        page.locator('#lw-family').select_option('sd15')
        page.locator('#lw-model').select_option('sd15-base')
        page.locator('#lw-trigger').fill(TRIGGER)
        page.locator('[data-source=photos]').click()
        page.locator('#lw-create').click()
        page.wait_for_url(re.compile(r'#loras/[^/]+/dataset'))

        # Upload the photos.
        page.locator('#lw-photo-input').wait_for(state='attached')
        page.locator('#lw-photo-input').set_input_files([str(p) for p in photos])
        tiles = page.locator('.lw-pgrid .lw-tile[data-file]')
        tiles.nth(PHOTOS - 1).wait_for()
        self.assertEqual(tiles.count(), PHOTOS)
        page.get_by_role('link', name=re.compile(r'^Continue: caption')).click()
        page.wait_for_url(re.compile(r'#loras/[^/]+/captions'))

        # Caption every photo by hand in TagPilot. TagPilot saves each caption by itself.
        tagpilot = page.frame_locator('iframe.lw-tp')
        boxes = tagpilot.get_by_role('textbox', name=re.compile(r'^Caption for p\d\.png'))
        boxes.nth(PHOTOS - 1).wait_for()
        for index in range(PHOTOS):
            box = boxes.nth(index)
            box.fill(f'{TRIGGER}, a toy fox, photo {index + 1}')
        tagpilot.locator('#embed-save-text').filter(has_text=re.compile('saved', re.I)).wait_for()
        tagpilot.get_by_role('button', name='Continue to Runs').click()
        page.wait_for_url(re.compile(r'#loras/[^/]+/train'))

        # Start the run (the Fast preset) and wait until the page shows it as finished.
        start = page.locator('#lw-start')
        start.wait_for()
        page.get_by_role('radio', name=re.compile('^Fast')).click()
        self.wait_enabled(start)
        start.click()
        page.get_by_role('heading', name='Training finished').wait_for(timeout=SLOW)
        # Open the run's checkpoints and keep the final one. This publishes it to the LoRA library.
        run = page.locator('.lw-run')
        run.get_by_role('button', name='Checkpoints').click()
        checkpoints = run.locator('.lw-cp')
        checkpoints.nth(2).wait_for()
        self.assertEqual(checkpoints.count(), 3, 'The run must show two epoch checkpoints and the final file')
        final = run.locator('.lw-cp[data-checkpoint="fox_toy.safetensors"]')
        final.get_by_role('button', name=re.compile('^Use Final')).click()
        final.locator('.lp-status', has_text='Chosen').wait_for()

        # The LoRA list shows the new LoRA with its Generate button.
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='LoRAs').click()
        row = page.locator('#lp-groups').get_by_text(NAME, exact=True).first
        row.wait_for()
        page.get_by_role('button', name=f'Generate with {NAME}').click()

        # Generate opens with the LoRA in the chain. The job must use it.
        page.locator('#gen-form').wait_for()
        page.locator('#gen-prompt').fill(PROMPT)
        page.locator('#gen-go').click()
        image = page.locator('#gen-stage .gen-frame img')
        image.wait_for(timeout=SLOW)
        page.wait_for_function('img => img.complete && img.naturalWidth > 0', arg=image.element_handle())
        self.assertEqual(page.locator('#gen-live').inner_text(), 'Image ready.')
        self.assertIn('fox_toy', page.locator('#gen-stage .gen-pills').inner_text())  # The LoRA pill.
        # The fake ComfyUI writes the graph it ran into the PNG. It must hold a LoraLoader with our file.
        png = page.request.get(image.get_attribute('src')).body()
        self.assertIn(b'LoraLoader', png)
        self.assertIn(b'fox_toy.safetensors', png)
        self.assert_no_page_errors()

    def make_photos(self):
        """Small PNG photos in a temp folder, each with its own colour."""
        folder = Path(tempfile.mkdtemp(prefix='lp-e2e-photos-'))
        self.addCleanup(shutil.rmtree, folder, True)
        paths = []
        for index in range(PHOTOS):
            path = folder / f'p{index}.png'
            Image.new('RGB', (64, 64), (index * 25, 120, 255 - index * 25)).save(path)
            paths.append(path)
        return paths

    def wait_enabled(self, button):
        self.page.wait_for_function('el => !el.disabled', arg=button.element_handle())
