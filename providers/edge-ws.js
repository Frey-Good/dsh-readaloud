/**
 * 最小 WebSocket 客户端（零依赖），只为连微软朗读接口用：
 *  - 需要自定义头（Origin / Cookie: muid）——浏览器式 WebSocket 不允许
 *  - 不协商 permessage-deflate，帧解码简单
 * 只实现需要的部分：文本帧、二进制帧、ping/pong、close、分片续帧。
 */
import https from 'node:https'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 排查用：DSH_READALOUD_WS_DEBUG=1 时打握手日志到 stderr。 */
function debugLog(...args) {
  if (process.env.DSH_READALOUD_WS_DEBUG) console.error('[edge-ws]', ...args)
}

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const mask = randomBytes(4)
  const len = data.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  header[0] = 0x80 | opcode
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

/**
 * @param {string} url ws:// or wss://
 * @param {Record<string,string>} extraHeaders
 * @param {{ handshakeTimeoutMs?: number }} [options]
 */
export function connectWebSocket(url, extraHeaders = {}, options = {}) {
  const target = new URL(url)
  const key = randomBytes(16).toString('base64')
  const listeners = { open: [], message: [], close: [], error: [] }
  const state = { socket: null, buffer: Buffer.alloc(0), closed: false, fragments: null, fragmentOpcode: 0 }
  debugLog('开始连接', url.slice(0, 80))

  const emit = (name, value) => { for (const fn of listeners[name]) { try { fn(value) } catch {} } }

  const request = https.request({
    host: target.hostname,
    port: target.port || 443,
    path: target.pathname + target.search,
    method: 'GET',
    agent: false,
    headers: {
      Host: target.host,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      'Accept-Encoding': 'identity',
      ...extraHeaders,
    },
  })

  const handshakeTimer = setTimeout(() => {
    try { request.destroy(new Error('WebSocket 握手超时')) } catch {}
  }, options.handshakeTimeoutMs || 15000)

  request.on('socket', (socket) => {
    debugLog('拿到 socket, connecting=', socket.connecting)
    socket.on('connect', () => debugLog('TCP 连上'))
    socket.on('secureConnect', () => debugLog('TLS 完成'))
    socket.on('error', (error) => debugLog('socket error', error && error.code, error && error.message))
    socket.on('close', () => debugLog('socket close'))
  })
  request.on('finish', () => debugLog('请求已发出'))
  request.on('upgrade', (res, socket, head) => {
    debugLog('upgrade 101, accept=', res.headers['sec-websocket-accept'], 'head=', head && head.length)
    clearTimeout(handshakeTimer)
    const expected = createHash('sha1').update(key + GUID).digest('base64')
    if (res.headers['sec-websocket-accept'] !== expected) {
      socket.destroy()
      emit('error', new Error('WebSocket 握手校验失败'))
      return
    }
    state.socket = socket
    socket.setNoDelay(true)
    socket.on('data', (chunk) => onData(chunk))
    socket.on('close', () => {
      state.closed = true
      emit('close', { code: 1006, reason: '' })
    })
    socket.on('error', (error) => emit('error', error))
    if (head && head.length) onData(head)
    emit('open', {})
  })

  request.on('response', (res) => {
    clearTimeout(handshakeTimer)
    emit('error', new Error(`WebSocket 握手被拒：HTTP ${res.statusCode}`))
    res.resume()
  })
  request.on('error', (error) => {
    clearTimeout(handshakeTimer)
    emit('error', error)
  })
  request.end()

  function onData(chunk) {
    state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk
    while (state.buffer.length >= 2) {
      const buf = state.buffer
      const fin = (buf[0] & 0x80) !== 0
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let length = buf[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buf.length < 4) return
        length = buf.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buf.length < 10) return
        length = Number(buf.readBigUInt64BE(2))
        offset = 10
      }
      let mask = null
      if (masked) {
        if (buf.length < offset + 4) return
        mask = buf.slice(offset, offset + 4)
        offset += 4
      }
      if (buf.length < offset + length) return
      let payload = buf.slice(offset, offset + length)
      if (masked) {
        const out = Buffer.allocUnsafe(length)
        for (let i = 0; i < length; i++) out[i] = payload[i] ^ mask[i & 3]
        payload = out
      }
      state.buffer = buf.slice(offset + length)
      handleFrame(fin, opcode, payload)
    }
  }

  function handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      state.closed = true
      try { state.socket && state.socket.end() } catch {}
      emit('close', { code, reason: payload.slice(2).toString() })
      return
    }
    if (opcode === 0x9) { // ping
      if (state.socket && !state.socket.destroyed) state.socket.write(encodeFrame(0xa, payload))
      return
    }
    if (opcode === 0xa) return // pong
    if (opcode === 0x0) { // 续帧
      if (!state.fragments) return
      state.fragments.push(payload)
      if (fin) {
        const whole = Buffer.concat(state.fragments)
        const op = state.fragmentOpcode
        state.fragments = null
        state.fragmentOpcode = 0
        emit('message', { opcode: op, data: whole })
      }
      return
    }
    if (!fin) {
      state.fragments = [payload]
      state.fragmentOpcode = opcode
      return
    }
    emit('message', { opcode, data: payload })
  }

  return {
    get connected() { return !!state.socket && !state.closed },
    on(name, fn) { (listeners[name] || []).push(fn); return this },
    send(text) {
      if (!state.socket || state.closed) throw new Error('WebSocket 未连接')
      state.socket.write(encodeFrame(0x1, text))
    },
    close() {
      if (!state.socket || state.closed) return
      state.closed = true
      try { state.socket.write(encodeFrame(0x8, Buffer.alloc(2))) } catch {}
      try { state.socket.end() } catch {}
    },
    /** 给测试用：随机 32 位十六进制 id（ConnectionId / X-RequestId） */
    randomId: () => randomUUID().replace(/-/g, ''),
  }
}