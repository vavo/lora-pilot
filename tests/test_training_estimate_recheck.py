"""Training estimate: huge or tiny run records, and the trigger-word cache."""
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.Portal.services import runpod, training_estimate
from tests.test_training_estimate_breaks import Base


class FixedRecordsStillBreak(Base):
    def test_huge_elapsed_int_with_a_price(self):
        # json.loads keeps a 400-digit number as an int, so type(elapsed) is int passes.
        self.past_run(seconds=10 ** 400)
        with patch.object(runpod, 'pod_id', return_value='pod'), patch.object(runpod.client, 'pod', return_value={'cost': 0.44}):
            response = self.post()
        self.assertEqual(response.status_code, 200, f'{response.status_code} {response.text[:80]}')

    def test_huge_elapsed_int_scaled(self):
        self.past_run('quick_test', seconds=10 ** 400, steps=600)
        response = self.post()
        self.assertEqual(response.status_code, 200, f'{response.status_code} {response.text[:80]}')

    def test_scaled_time_is_never_zero(self):
        # A 1 s record with many steps (clock skew in finish()) scales to 0 s for the other presets.
        self.past_run('quick_test', seconds=1, steps=5000)
        data = self.post().json()
        for profile, entry in data['presets'].items():
            with self.subTest(profile=profile):
                self.assertNotEqual(entry['seconds'], 0, f'{profile}: {entry}')
                self.assertNotEqual(entry['cost_usd'], 0)


class TriggerCache(Base):
    def setUp(self):
        super().setUp()
        training_estimate._TRIGGER_CACHE.clear()

    def test_cache_gives_the_same_answer_as_a_fresh_read(self):
        # The key folds case with casefold(); the match folds case with re.I. They differ for ß.
        for name in 'abc':
            (self.dataset / f'{name}.txt').write_text('straße, portrait')
        first = self.post(trigger='straße').json()['trigger']['with_trigger']
        cached = self.post(trigger='STRASSE').json()['trigger']['with_trigger']
        training_estimate._TRIGGER_CACHE.clear()
        fresh = self.post(trigger='STRASSE').json()['trigger']['with_trigger']
        self.assertEqual(cached, fresh)

    def test_caption_swapped_for_a_symlink_after_listing_is_not_read(self):
        outside = self.root / 'secret.txt'
        outside.write_text('mayaxp')
        for name in 'abc':
            (self.dataset / f'{name}.txt').write_text('portrait')
        real = training_estimate._count_trigger
        def swap_then_count(dataset, files, word):
            target = self.dataset / 'a.txt'
            target.unlink()
            target.symlink_to(outside)
            return real(dataset, files, word)
        with patch.object(training_estimate, '_count_trigger', swap_then_count):
            trigger = self.post().json()['trigger']
        self.assertIsNone(trigger['with_trigger'], 'a caption outside the dataset was read')


if __name__ == '__main__':
    unittest.main()
