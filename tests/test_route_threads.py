"""Parallel first requests must all find their route.

FastAPI 0.139.0 built a router's routes lazily and without a lock, so a request that came in while
another thread built them could get 404 "Not Found" (CI failures in test_d2_breaking, 2026-12-14).
"""
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.Portal.services.gallery import create_router


class ParallelFirstRequests(unittest.TestCase):
    def test_every_parallel_first_request_finds_its_route(self):
        failed = []
        for trial in range(50):
            app = FastAPI()
            app.include_router(create_router(None))
            barrier = threading.Barrier(6)

            def call(_):
                client = TestClient(app, raise_server_exceptions=False)
                barrier.wait()
                response = client.post('/api/gallery/save', json={'path': 1})
                return response.status_code, response.text

            with ThreadPoolExecutor(6) as pool:
                answers = list(pool.map(call, range(6)))
            failed += [(trial, text) for code, text in answers if code == 404]
        self.assertEqual(failed, [])


if __name__ == '__main__':
    unittest.main()
