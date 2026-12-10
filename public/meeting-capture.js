/**
 * 录音采样的搬运工。
 *
 * 为什么不用 `createScriptProcessor`：它跑在主线程，界面一边渲染段落、一边识别，
 * 一旦主线程被占住超过一个缓冲周期，音频回调就整块跳过 —— 表现出来就是
 * 「中间某一段话凭空消失」。而且这个 API 早已废弃。
 *
 * AudioWorklet 跑在音频线程上，不抢主线程。这里把 128 帧的输入攒成 4096 帧再发，
 * 主线程每秒只收十来条消息，开销可以忽略。
 */
class MeetingCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.chunk = new Float32Array(4096)
    this.length = 0
    this.alive = true
    this.port.onmessage = (event) => {
      // 主线程收工时通知一声，避免处理器继续攒数据
      if (event.data === 'stop') this.alive = false
    }
  }

  process(inputs) {
    if (!this.alive) return false
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const left = input[0]
    const right = input.length > 1 ? input[1] : null
    if (!left) return true

    for (let i = 0; i < left.length; i += 1) {
      this.chunk[this.length] = right ? (left[i] + right[i]) * 0.5 : left[i]
      this.length += 1
      if (this.length === this.chunk.length) {
        this.port.postMessage(this.chunk.slice(0))
        this.length = 0
      }
    }
    return true
  }
}

registerProcessor('meeting-capture', MeetingCapture)
