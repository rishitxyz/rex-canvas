"""Example code for the Rex Canvas demo. It isn't taken from a real product."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable

from jitter_buffer import JitterBuffer, Packet

SESSION_GRACE_SECONDS = 30
WINDOW_MS = 200


class Session:
    """One meeting. It survives a dropped stream for SESSION_GRACE_SECONDS."""

    def __init__(self, recognize: Callable[[bytes], str], publish: Callable[[str], None]) -> None:
        self.buffer = JitterBuffer()
        self.recognize = recognize
        self.publish = publish
        self.disconnected_at: float | None = None

    async def receive(self, packets: AsyncIterator[tuple[Packet, int]]) -> None:
        self.disconnected_at = None
        window = b""
        async for packet, now in packets:
            self.buffer.push(packet, now)
            while (audio := self.buffer.pop(now)) is not None:
                window += audio
                if len(window) >= WINDOW_MS * 32:
                    self.publish(self.recognize(window))
                    window = b""

    def expired(self, now: float) -> bool:
        return self.disconnected_at is not None and now - self.disconnected_at > SESSION_GRACE_SECONDS
