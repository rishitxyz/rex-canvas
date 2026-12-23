"""Example code for the Rex Canvas demo. It isn't taken from a real product."""

from __future__ import annotations

import heapq
from dataclasses import dataclass, field

PACKET_MS = 20
BUFFER_MS = 60


@dataclass(order=True)
class Packet:
    sequence: int
    sent_at: int = field(compare=False)
    audio: bytes = field(compare=False)


class JitterBuffer:
    """Puts packets back in order, waiting BUFFER_MS for stragglers."""

    def __init__(self, buffer_ms: int = BUFFER_MS) -> None:
        self.buffer_ms = buffer_ms
        self.waiting: list[Packet] = []
        self.next_sequence = 0
        self.late = 0
        self.fastest_trip: int | None = None

    def push(self, packet: Packet, now: int) -> None:
        trip = now - packet.sent_at
        self.fastest_trip = trip if self.fastest_trip is None else min(self.fastest_trip, trip)
        if packet.sequence < self.next_sequence:
            # Its slot has already played, so there's nowhere to put it.
            self.late += 1
            return
        heapq.heappush(self.waiting, packet)

    def pop(self, now: int) -> bytes | None:
        """Returns the audio due now, or None if its packet hasn't arrived."""
        if self.fastest_trip is None:
            return None
        due = self.next_sequence * PACKET_MS + self.fastest_trip + self.buffer_ms
        if now < due:
            return None
        expected = self.next_sequence
        self.next_sequence += 1
        if self.waiting and self.waiting[0].sequence == expected:
            return heapq.heappop(self.waiting).audio
        return bytes(PACKET_MS * 32)  # Silence for the missing packet.
