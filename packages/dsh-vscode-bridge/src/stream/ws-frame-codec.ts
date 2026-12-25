import { createHash } from 'node:crypto'
import { WS_MAX_FRAME_BYTES } from '../models/bridge-config.js'

const WS_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export type DecodedWsFrame = {
  readonly opcode: number
  readonly fin: boolean
  readonly payload: Buffer
}

export function computeWebSocketAccept(key: string): string {
  return createHash('sha1').update(`${key}${WS_ACCEPT_GUID}`).digest('base64')
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength
  const finOpcode = 0x80 | opcode

  if (len < 126) {
    const out = Buffer.allocUnsafe(2 + len)
    out[0] = finOpcode
    out[1] = len
    payload.copy(out, 2)
    return out
  }

  if (len <= 0xffff) {
    const out = Buffer.allocUnsafe(4 + len)
    out[0] = finOpcode
    out[1] = 126
    out.writeUInt16BE(len, 2)
    payload.copy(out, 4)
    return out
  }

  const out = Buffer.allocUnsafe(10 + len)
  out[0] = finOpcode
  out[1] = 127
  out.writeBigUInt64BE(BigInt(len), 2)
  payload.copy(out, 10)
  return out
}

export function encodeTextFrame(text: string): Buffer {
  return encodeWsFrame(0x1, Buffer.from(text, 'utf8'))
}

export function encodePongFrame(payload: Buffer): Buffer {
  return encodeWsFrame(0xA, payload)
}

export function encodeCloseFrame(code = 1000): Buffer {
  const payload = Buffer.allocUnsafe(2)
  payload.writeUInt16BE(code, 0)
  return encodeWsFrame(0x8, payload)
}

export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): DecodedWsFrame[] {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const frames: DecodedWsFrame[] = []
    for (;;) {
      const frame = this.readNext()
      if (!frame) return frames
      frames.push(frame)
    }
  }

  private readNext(): DecodedWsFrame | undefined {
    if (this.buffer.byteLength < 2) return undefined
    const b0 = this.buffer.readUInt8(0)
    const b1 = this.buffer.readUInt8(1)
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let payloadLen = b1 & 0x7f
    let offset = 2

    if (payloadLen === 126) {
      if (this.buffer.byteLength < 4) return undefined
      payloadLen = this.buffer.readUInt16BE(2)
      offset = 4
    }

    if (payloadLen === 127) {
      if (this.buffer.byteLength < 10) return undefined
      const bigLen = this.buffer.readBigUInt64BE(2)
      if (bigLen > BigInt(WS_MAX_FRAME_BYTES)) {
        throw new Error('ws-frame-decoder: frame exceeds max byte limit')
      }
      payloadLen = Number(bigLen)
      offset = 10
    }

    if (payloadLen > WS_MAX_FRAME_BYTES) {
      throw new Error('ws-frame-decoder: frame exceeds max byte limit')
    }

    const maskLen = masked ? 4 : 0
    const total = offset + maskLen + payloadLen
    if (this.buffer.byteLength < total) return undefined

    const payload = Buffer.from(this.buffer.subarray(offset + maskLen, total))
    if (masked) {
      const mask = this.buffer.subarray(offset, offset + 4)
      for (let i = 0; i < payload.byteLength; i += 1) {
        payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0)
      }
    }

    this.buffer = this.buffer.subarray(total)
    return { opcode, fin, payload }
  }
}
