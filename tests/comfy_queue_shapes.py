"""Malformed or partial ComfyUI /queue answers. Each one must make a queue read unavailable, never empty."""


def job(prompt_id):
    """A job as ComfyUI sends it: [number, prompt_id, prompt graph, extra data, outputs to execute]."""
    return [0, prompt_id, {"1": {"class_type": "KSampler", "inputs": {"seed": 1}}}, {}, ["1"]]


BAD_JOBS = (
    [1, "p"], [1, "p", None, {}, []], [1, "p", [], {}, []], [1, None, {}, {}, []], None, "job", {"prompt": {}},
    [1, "p", {"1": None}, {}, []], [1, "p", {"1": {"class_type": "X"}}, {}, []],
    [1, "p", {"1": {"class_type": "X", "inputs": None}}, {}, []],
)
BAD_LISTS = (
    {}, None, ["queue_running", "queue_pending"], {"queue_running": []}, {"queue_pending": []},
    {"queue_running": [], "queue_pending": None}, {"queue_running": {}, "queue_pending": []},
)


def malformed_queues():
    """Yield every bad answer: a missing or wrong list, and each bad job in either list next to a good job."""
    yield from BAD_LISTS
    for bad in BAD_JOBS:
        yield {"queue_running": [job("good"), bad], "queue_pending": []}
        yield {"queue_running": [], "queue_pending": [job("good"), bad]}
