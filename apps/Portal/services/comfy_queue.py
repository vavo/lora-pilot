"""Read ComfyUI's /queue answer, or refuse it when it is malformed."""
from __future__ import annotations


def queue_jobs(queue) -> list[tuple[str, str, dict]]:
    """Return (state, prompt_id, prompt graph) for each job; state is "running" or "waiting".

    Two empty lists are an empty queue. A reply without both lists, or a job we cannot read,
    is not an answer: raise ValueError so the caller treats the queue as unavailable, never as empty.
    """
    if not isinstance(queue, dict) or not all(isinstance(queue.get(key), list) for key in ("queue_running", "queue_pending")):
        raise ValueError("Malformed ComfyUI queue")
    jobs = []
    for state, key in (("running", "queue_running"), ("waiting", "queue_pending")):
        for item in queue[key]:
            if not isinstance(item, (list, tuple)) or len(item) < 3 or not isinstance(item[1], str) or not isinstance(item[2], dict):
                raise ValueError("Unreadable ComfyUI job")
            if not all(isinstance(node, dict) and isinstance(node.get("inputs"), dict) for node in item[2].values()):
                raise ValueError("Unreadable ComfyUI prompt graph")
            jobs.append((state, item[1], item[2]))
    return jobs
