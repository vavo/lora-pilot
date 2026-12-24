"""User path: upload photos -> caption them -> train a LoRA -> see it -> generate with it.

Locally it runs on the fake services of fakes/app.py, with a fake trainer (fakes/fake_trainer.py).
With LP_E2E_BASE_URL it drives a real box: it then trains a real SD 1.5 LoRA, so use a test pod.

Out of scope: AI captioning. It needs the Qwen3-VL captioner or an API key. The test types each caption by hand.
"""
import re
import shutil
import tempfile
import uuid
from pathlib import Path

from PIL import Image

from harness import BrowserTest

# A new name each run: on a real box, a LoRA from an earlier run must not count.
RUN = uuid.uuid4().hex[:6]
NAME = f'Fox toy {RUN}'
SLUG = f'fox_toy_{RUN}'
TRIGGER = 'foxtoyxp'
PROMPT = 'a toy fox on a wooden table'
PHOTOS = 10  # The LoRA page asks for 10 photos before it opens Captions.
SLOW = 60_000 if BrowserTest.local else 3_600_000


class DatasetTrainGenerate(BrowserTest):
    def test_upload_caption_train_and_generate_with_the_lora(self):
        page = self.page
        photos = self.make_photos()

        # A base model the trainer accepts: SD 1.5 Base, from the Models page.
        self.get_model('sd15-base', 'SD 1.5 Base', SLOW)

        # New LoRA: SD 1.5 sits in the Advanced fold. "My photos" adds the photos on the next screen.
        page.goto('/#loras/new')
        page.locator('#lw-name').fill(NAME)
        # The page draws the fold again when the base models load. Open it after that, or the click is lost.
        # The text is inside the closed fold, so it is hidden from the start: wait until the redraw removes it.
        page.get_by_text('Loading base models…').wait_for(state='detached')
        page.locator('.lw-fold summary').click()
        page.locator('#lw-family').wait_for()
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
        tagpilot.locator('#embed-save-text').filter(has_text='All changes saved').wait_for()
        tagpilot.get_by_role('button', name='Continue to Runs').click()
        page.wait_for_url(re.compile(r'#loras/[^/]+/train'))

        # Start the run (the Fast preset) and wait until the page shows it as finished.
        start = page.locator('#lw-start')
        start.wait_for()
        page.get_by_role('radio', name=re.compile('^Fast')).click()
        page.locator('#lw-start:not([disabled])').wait_for(timeout=SLOW)  # The page re-renders the button.
        page.locator('#lw-start').click()
        page.get_by_role('heading', name='Training finished').wait_for(timeout=SLOW)
        # Open the run's checkpoints and keep the final one. This publishes it to the LoRA library.
        run = page.locator('.lw-run')
        run.get_by_role('button', name='Checkpoints').click()
        checkpoints = run.locator('.lw-cp')
        checkpoints.nth(2).wait_for()
        if self.local:  # The fake trainer saves at steps 200, 400 and 600 of 600, then the final file.
            checkpoints.nth(3).wait_for()
            self.assertEqual(checkpoints.count(), 4, 'The run must show three step checkpoints and the final file')
        final = run.locator(f'.lw-cp[data-checkpoint="{SLUG}.safetensors"]')
        final.get_by_role('button', name=re.compile('^Use Final')).click()
        final.locator('.lp-status', has_text='Chosen').wait_for()

        # The Training list (the LoRA list, #loras) shows the new LoRA with its Generate button.
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Training', exact=True).click()
        page.locator('#lp-groups').get_by_role('button', name=f'Generate with {NAME}', exact=True).click()

        # Generate opens with the LoRA in the chain. The job must use it.
        page.locator('#gen-form:not([hidden])').wait_for()
        _, image = self.generate(PROMPT, SLOW)
        self.assertIn(SLUG, page.locator('#gen-stage .gen-pills').inner_text())  # The LoRA pill.
        # The fake ComfyUI writes the graph it ran into the PNG. It must hold a LoraLoader with our file.
        png = page.request.get(image.get_attribute('src')).body()
        self.assertIn(b'LoraLoader', png)
        self.assertIn(f'{SLUG}.safetensors'.encode(), png)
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
