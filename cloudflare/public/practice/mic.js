// Accumulate fractional input sample intervals across render blocks, including at 44.1 kHz.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.enabled = false
    this.chunk = new DataView(new ArrayBuffer(1280))
    this.port.onmessage = ({data}) => {
      if (data === 'end') {
        if (this.offset) this.port.postMessage(this.chunk.buffer.slice(0, this.offset))
        this.port.postMessage('end')
      }
      this.enabled = data === 'start'
      this.offset = this.sum = this.phase = 0
    }
  }
  process(inputs) {
    const samples = inputs[0][0]
    if (!this.enabled || !samples) return true
    for (const x of samples) {
      this.phase += 16000
      this.sum += x * 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      const average = (this.sum - x * this.phase) / sampleRate
      this.sum = x * this.phase
      this.chunk.setInt16(this.offset, Math.round(Math.max(-1, Math.min(1, average)) * 32767), true)
      this.offset += 2
      if (this.offset === this.chunk.byteLength) {
        this.port.postMessage(this.chunk.buffer)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('mic', Mic)
