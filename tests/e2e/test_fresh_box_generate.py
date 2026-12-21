"""User path: a fresh box -> get a base model -> generate an image -> see it in the Gallery.

Locally it runs on the fake services of fakes/app.py. With LP_E2E_BASE_URL it drives a real box, which then
downloads RealVisXL v5 (6.5 GB) if it is missing and runs one real generation.
"""
import re

from harness import BrowserTest

PROMPT = 'a red fox in tall grass'


class FreshBoxGenerate(BrowserTest):
    def test_get_a_base_model_generate_and_find_the_image_in_the_gallery(self):
        page = self.page
        page.goto('/#generate')
        empty = page.locator('#gen-empty')
        form = page.locator('#gen-form')
        page.locator('#gen-empty:not([hidden]), #gen-form:not([hidden])').first.wait_for()

        if self.local:
            self.assertTrue(empty.is_visible(), 'A fresh box must ask for a base model first')
        if empty.is_visible():
            page.locator('#gen-empty-go').click()
            page.wait_for_url(re.compile('#models'))
            page.get_by_role('button', name=re.compile(r'^Get RealVisXL v5')).click()
            # The download finishes and the model is listed as installed.
            page.get_by_text('RealVisXL v5', exact=True).first.wait_for(timeout=60_000 if self.local else 1_800_000)
            page.locator('text=1 model').first.wait_for(timeout=60_000 if self.local else 1_800_000)
            page.get_by_role('link', name='Generate', exact=True).click()

        form.wait_for()
        page.locator('#gen-prompt').fill(PROMPT)
        page.locator('#gen-go').click()
        image = page.locator('#gen-stage .gen-frame img')
        image.wait_for(timeout=60_000 if self.local else 600_000)
        self.wait_loaded(image)
        self.assertEqual(page.locator('#gen-live').inner_text(), 'Image ready.')
        self.assertIn(PROMPT, page.locator('#gen-stage .gen-p').inner_text())

        page.locator('#gen-stage').get_by_role('button', name='Save to Gallery').click()
        page.locator('#gen-stage').get_by_role('button', name='Saved to Gallery').wait_for()

        page.get_by_role('link', name='Gallery', exact=True).click()
        page.locator('#gal-search').fill(PROMPT)
        card = page.locator('.gal-card').first
        card.wait_for()
        self.wait_loaded(card.locator('img'))
        card.locator('button').first.click()
        viewer = page.get_by_role('dialog', name='Image viewer')
        viewer.wait_for()
        self.wait_loaded(viewer.locator('img.gal-media'))
        self.assertIn(PROMPT, viewer.inner_text())
        self.assert_no_page_errors()

    def wait_loaded(self, image):
        """The image is decoded, not only in the DOM: a broken URL would leave naturalWidth at 0."""
        image.wait_for()
        image.page.wait_for_function('img => img.complete && img.naturalWidth > 0', arg=image.element_handle())
