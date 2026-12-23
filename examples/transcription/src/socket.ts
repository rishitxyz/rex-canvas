// Example code for the Rex Canvas demo. It isn't taken from a real product.
export type Packet = { sequence: number; sentAt: number; audio: Int16Array }

const FIRST_RETRY_MS = 500
const LONGEST_RETRY_MS = 8_000
const MAX_ATTEMPTS = 6
const HELD_PACKETS = 250 // 5 seconds of audio

/** Streams packets to the server and reconnects when the stream drops. */
export class AudioSocket {
  private stream: WebSocket | null = null
  private held: Packet[] = []
  private attempts = 0

  constructor(private readonly url: string, private readonly onFailed: () => void) {
    this.connect()
  }

  send(packet: Packet) {
    if (this.stream?.readyState === WebSocket.OPEN) {
      this.stream.send(encode(packet))
      return
    }
    // Keep the newest audio while disconnected. The oldest goes first.
    this.held.push(packet)
    if (this.held.length > HELD_PACKETS) this.held.shift()
  }

  private connect() {
    const stream = new WebSocket(this.url)
    stream.binaryType = 'arraybuffer'
    stream.onopen = () => {
      this.stream = stream
      this.attempts = 0
      for (const packet of this.held.splice(0)) stream.send(encode(packet))
    }
    stream.onclose = () => {
      this.stream = null
      this.retry()
    }
  }

  private retry() {
    if (this.attempts >= MAX_ATTEMPTS) {
      this.onFailed()
      return
    }
    const wait = Math.min(FIRST_RETRY_MS * 2 ** this.attempts, LONGEST_RETRY_MS)
    this.attempts += 1
    setTimeout(() => this.connect(), wait)
  }
}

function encode(packet: Packet): ArrayBuffer {
  const bytes = new ArrayBuffer(8 + packet.audio.byteLength)
  const view = new DataView(bytes)
  view.setUint32(0, packet.sequence)
  view.setUint32(4, packet.sentAt)
  new Int16Array(bytes, 8).set(packet.audio)
  return bytes
}
