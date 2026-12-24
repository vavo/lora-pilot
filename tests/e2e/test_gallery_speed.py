"""Gallery speed with about 500 files, over a throttled network (vavo's review pin 32).

vavo saw images stop loading at a few hundred files. Two causes were found and fixed in #98: thumbnails and files
came back with no-store, so the browser loaded them again on every visit, and the viewer loaded each full image only
when it was shown. This test measures the user's view of both, and fails above a set budget:
- the first screen of tiles shows its thumbnails within a generous limit (the "stops loading" report);
- in a new tab, the thumbnails come from the browser cache, not the network;
- 10 x Next in the viewer: the wait from each click to the decoded image. Like a person, the test looks at each
  image for a second before it clicks Next. At most SLOW_STEPS steps may wait longer than FAST seconds.

The network is throttled like a slow link to a rented GPU (12 Mbit/s, 60 ms). Each number is printed.
Measured on a 12-core machine, on main and on the parent of #98:
- first 20 tiles: about 3 s either way (machine load decides it, not the fix); the budget catches a stall;
- in a new tab: 0 of 20 thumbnails loaded again with the fix, 20 of 20 without it;
- 10 x Next: 0.01 s each with the fix. Without it, each step waits about 0.8 s (7.9 s in total).
  On a busy machine (load 19), the first step with the fix waited up to 5.2 s, while the viewer preloads its
  neighbours, so SLOW_STEPS allows it.
Inside one page, Chromium shows a repeated image from its memory cache even with no-store. A reload asks the
server again for every file. So the cache check opens a new tab, as a person who comes back later does.
Playwright turns off the browser cache while a route is set, so this test does not block offsite requests.
It checks instead that no request left the box.
Locally only: it seeds its own files.
"""
import io
import os
import time

from PIL import Image

from harness import BrowserTest

FILES = 500
TILES = 20             # The first screen at 1440 x 900 shows about 20 tiles.
NEXT = 10
BUDGET_TILES = 15.0    # Seconds until the first TILES thumbnails show.
FAST = 0.3             # Seconds: a Next that waits longer than this is slow.
SLOW_STEPS = 2         # At most this many slow steps in NEXT x Next.
LOOK = 1.0             # Seconds a person looks at an image before Next.
THROTTLE = {'offline': False, 'latency': 60, 'downloadThroughput': 1_500_000, 'uploadThroughput': 500_000}
# One Next, timed in the page: the click draws the new image at once; wait until it is decoded, at most 30 s.
STEP = '''async () => {
  const started = performance.now();
  document.querySelector('.gal-lb .gal-next').click();
  const img = document.querySelector('.gal-lb img.gal-media');
  if (!img) throw new Error('The viewer shows no image');
  if (!(img.complete && img.naturalWidth > 0)) await Promise.race([
    new Promise((ok, fail) => { img.addEventListener('load', ok, {once: true});
      img.addEventListener('error', () => fail(new Error('The image failed to load: ' + img.src)), {once: true}); }),
    new Promise((ok, fail) => setTimeout(() => fail(new Error('The image did not load in 30 s')), 30000))]);
  if (!img.naturalWidth) throw new Error('The image failed to load: ' + img.src);
  return (performance.now() - started) / 1000;
}'''


class GallerySpeed(BrowserTest):
    block_offsite = False  # The route that blocks offsite requests would turn off the browser cache under test.

    @classmethod
    def seed(cls, workspace):
        """FILES photos of about 700 KB. Noise, so they do not compress, like real photos."""
        folder = workspace / 'outputs/comfy/speed'
        folder.mkdir(parents=True)
        noise = io.BytesIO()
        Image.effect_noise((1024, 1024), 60).convert('RGB').save(noise, 'JPEG', quality=90)
        base = noise.getvalue()
        old = time.time() - 3600  # The scan reads a file only when it is older than a few seconds.
        for index in range(FILES):
            path = folder / f'speed_{index:04d}.jpg'
            path.write_bytes(base + index.to_bytes(4, 'big'))  # Bytes after the JPEG end: another file, the same picture.
            os.utime(path, (old + index, old + index))

    def setUp(self):
        super().setUp()
        self.require_local('it seeds its own files')
        self.fetched = []   # URLs that came over the network, not from the browser cache.
        self.finished = []  # Of those, the ones that loaded completely. Only these can be in the cache.
        self.watch(self.page)

    def watch(self, page):
        """Throttle this page and record each response that came over the network, and each one that finished."""
        cdp = self.context.new_cdp_session(page)
        cdp.send('Network.enable')
        cdp.send('Network.emulateNetworkConditions', THROTTLE)
        urls = {}

        def received(event):
            response = event['response']
            if not (response.get('fromDiskCache') or response.get('fromMemoryCache')):
                urls[event['requestId']] = response['url']
                self.fetched.append(response['url'])
        cdp.on('Network.responseReceived', received)
        cdp.on('Network.loadingFinished', lambda event: event['requestId'] in urls
               and self.finished.append(urls[event['requestId']]))

    @staticmethod
    def thumbnails(urls):
        return {url for url in urls if '/thumb' in url}

    def open_dashboard(self):
        """Load the app and wait until the Dashboard shows. A nav click before that does nothing."""
        self.page.goto('/#dashboard')
        self.page.locator('.nav a[data-section="dashboard"][aria-current="page"]').wait_for(timeout=60_000)

    def open_gallery(self):
        cards = self.page.locator('#gal-grid .gal-card:not(.gal-skel) img')
        started = time.monotonic()
        self.page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Gallery', exact=True).click()
        self.page.locator('#gal-total', has_text=f'{FILES} images').wait_for(timeout=60_000)  # The index is complete.
        self.page.wait_for_function(
            'n => [...document.querySelectorAll("#gal-grid .gal-card:not(.gal-skel) img")].slice(0, n)'
            '.filter(img => img.complete && img.naturalWidth > 0).length === n', arg=TILES, timeout=60_000)
        self.assertGreaterEqual(cards.count(), TILES)
        return time.monotonic() - started

    def test_500_files_show_fast_stay_cached_and_step_fast_in_the_viewer(self):
        page = self.page
        self.open_dashboard()

        first = self.open_gallery()
        print(f'\nGallery speed: first {TILES} tiles in {first:.2f} s (budget {BUDGET_TILES} s)')

        # Come back later in a new tab. The browser shows the thumbnails it already has.
        # A thumbnail still loading when the tab closes is not in the cache yet, so it does not count.
        first_visit, mark = self.thumbnails(self.finished), len(self.fetched)
        # With no thumbnails from the first visit, the check below compares nothing and passes.
        self.assertGreaterEqual(len(first_visit), TILES, 'The first visit recorded too few loaded thumbnails')
        page.close()
        page = self.page = self.context.new_page()
        self.watch_errors(page)  # Before the first load, so an error in the new tab also fails the test.
        self.watch(page)
        self.open_dashboard()
        again = self.open_gallery()
        # The API answers are not cached, so a recorder that works on the new tab records them.
        self.assertGreater(len(self.fetched), mark, 'The new tab recorded no network responses')
        refetched = len(first_visit & self.thumbnails(self.fetched[mark:]))  # A thumbnail the browser had, loaded again.
        print(f'Gallery speed: a new tab in {again:.2f} s, {refetched} of {len(first_visit)} thumbnails loaded again')

        # The viewer: open the first image, then Next 10 times, with a look at each image.
        page.locator('#gal-grid .gal-card:not(.gal-skel) .gal-open').first.click()
        viewer = page.get_by_role('dialog', name='Image viewer')
        self.wait_loaded(viewer.locator('img.gal-media'), timeout=30_000)
        waits = []
        for step in range(NEXT):
            page.wait_for_timeout(LOOK * 1000)
            waits.append(page.evaluate(STEP))
        slow = sum(wait > FAST for wait in waits)
        self.assertEqual(viewer.locator('.gal-lb-count').inner_text(), f'{NEXT + 1} of {FILES}')
        print(f'Gallery speed: {NEXT} x Next waited {sum(waits):.2f} s in total, {slow} steps over {FAST} s '
              f'(budget {SLOW_STEPS}), each: {" ".join(f"{w:.2f}" for w in waits)}')

        self.assertLess(first, BUDGET_TILES, f'The first {TILES} tiles took {first:.2f} s')
        self.assertEqual(refetched, 0, 'In a new tab, thumbnails loaded again: the browser did not cache them')
        self.assertLessEqual(slow, SLOW_STEPS, f'{slow} of {NEXT} Next steps waited over {FAST} s: {waits}')
        self.assertEqual([url for url in self.fetched if url.startswith('http') and not url.startswith(self.base_url)], [], 'A request left the box')
        self.assert_no_page_errors()
