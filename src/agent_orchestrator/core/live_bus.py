"""In-process live token bus for SSE subscribers (thinking / plan streaming)."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from typing import Any


class RunLiveBus:
    def __init__(self) -> None:
        self._subs: dict[str, list[asyncio.Queue[dict[str, Any]]]] = defaultdict(list)
        self._lock = asyncio.Lock()

    def publish(self, run_id: str, event: dict[str, Any]) -> None:
        if not run_id:
            return
        payload = dict(event)
        payload.setdefault("run_id", run_id)
        for queue in list(self._subs.get(run_id, [])):
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                try:
                    _ = queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    queue.put_nowait(payload)
                except asyncio.QueueFull:
                    pass

    def subscribe(self, run_id: str) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=500)
        self._subs[run_id].append(queue)
        return queue

    def unsubscribe(self, run_id: str, queue: asyncio.Queue[dict[str, Any]]) -> None:
        subs = self._subs.get(run_id) or []
        if queue in subs:
            subs.remove(queue)
        if not subs and run_id in self._subs:
            del self._subs[run_id]


live_bus = RunLiveBus()


def publish_live(run_id: str | None, event: dict[str, Any]) -> None:
    if run_id:
        live_bus.publish(str(run_id), event)
