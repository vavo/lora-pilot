"""User path: a fresh box -> get a base model -> generate an image -> see it in the Gallery.

Locally it runs on the fake services of fakes/app.py. With LP_E2E_BASE_URL it drives a real box, which then
downloads RealVisXL v5 (6.5 GB) if it is missing and runs one real generation.
"""
import re
import uuid

from harness import BrowserTest

SLOW = 60_000 if BrowserTest.local else 1_800_000


class FreshBoxGenerate(BrowserTest):
    def test_get_a_base_model_generate_and_find_the_image_in_the_gallery(self):
        page = self.page
        # A new prompt each run: on a real box, older images with the same prompt must not count.
        prompt = f'a red fox in tall grass {uuid.uuid4().hex[:8]}'
        if self.local:
            # A fresh box has no base model. Generate sends the user to the Models page, which offers RealVisXL v5.
            page.goto('/#generate')
            page.locator('#gen-empty:not([hidden])').wait_for()
            page.locator('#gen-empty-go').click()
            page.wait_for_url(re.compile('#models'))
            page.get_by_role('button', name=re.compile(r'^Get RealVisXL v5')).click()
        # The download must finish: the Add new models tab then shows the model as installed.
        self.get_model('realvisxl-v5', 'RealVisXL v5', SLOW)

        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Generate', exact=True).click()
        page.locator('#gen-form:not([hidden])').wait_for()
        self.generate(prompt, SLOW)
        page.locator('#gen-stage').get_by_role('button', name='Save to Gallery').click()
        page.locator('#gen-stage').get_by_role('button', name='Saved to Gallery').wait_for()

        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Gallery', exact=True).click()
        # The page sends the search 250 ms after typing. Count the cards only after the search answer.
        with page.expect_response(lambda r: '/api/gallery?' in r.url and 'q=' in r.url and r.ok):
            page.locator('#gal-search').fill(prompt)
        cards = page.locator('#gal-grid .gal-card:not(.gal-skel)')
        cards.first.wait_for(timeout=120_000)  # Under load the index can still be opening; the page retries by itself.
        self.assertEqual(cards.count(), 1, 'Exactly the saved image must match its prompt')
        self.wait_loaded(cards.first.locator('img'))
        cards.first.locator('.gal-open').click()
        viewer = page.get_by_role('dialog', name='Image viewer')
        self.wait_loaded(viewer.locator('img.gal-media'))
        self.assertIn(prompt, viewer.inner_text())
        self.assert_no_page_errors()
