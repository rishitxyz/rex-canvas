// Example code for the Rex Canvas demo. It isn't taken from a real product.
import type { AudioSocket } from './socket'

export const PACKET_MS = 20
const SAMPLE_RATE = 16_000
const SAMPLES = (SAMPLE_RATE * PACKET_MS) / 1000

/** Cuts microphone audio into numbered 20 ms packets. */
export class Capture {
  private pending: number[] = []
  private sequence = 0

  constructor(private readonly socket: AudioSocket) {}

  onSamples(samples: Float32Array) {
    this.pending.push(...samples)
    while (this.pending.length >= SAMPLES) {
      const audio = Int16Array.from(this.pending.splice(0, SAMPLES), s => s * 0x7fff)
      this.socket.send({ sequence: this.sequence, sentAt: this.sequence * PACKET_MS, audio })
      this.sequence += 1
    }
  }
}
