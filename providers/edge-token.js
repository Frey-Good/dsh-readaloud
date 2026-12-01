/**
 * 微软朗读接口的 `Sec-MS-GEC` 签名（v2），纯 JS 实现，不需要 Python。
 *
 * 服务端要求每次连接带一个按 5 分钟窗口滚动的签名：`<16 位 hex>-<64 位 hex>`。
 * 前 16 位是微软自己那套 CS64 摘要，后 64 位是带固定盐的 SHA-256。
 * 这里是对 edge-tts 7.3.1 `drm.py` 的逐位移植（MIT），结果用它做对照验证过。
 */

const U32 = 0xffffffff
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const WIN_EPOCH = 11644473600

const imul = (a, b) => Math.imul(a, b) >>> 0
const add = (a, b) => (a + b) >>> 0
const rol16 = (v) => ((v << 16) | (v >>> 16)) >>> 0
const ror = (v, n) => ((v >>> n) | (v << (32 - n))) >>> 0

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
]
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
]
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]
const SHA256_ADJUSTMENT = 0xc9dc06a7
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0

/** 第 14 个轮常量被替换过的那份表（首块专用）。 */
const SHA256_BLOCK_CONSTANTS = [...SHA256_ROUND_CONSTANTS]
SHA256_BLOCK_CONSTANTS[14] = SHA256_ADJUSTMENT

const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf], [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb], [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167],
]
const CS64_FACTOR = 0x82893933
const CS64_ADJUSTMENT0 = 0xf2f90b1a
const CS64_ADJUSTMENT1 = 0x0b1a0000

/** SHA-256 小 sigma（等价于 edge-tts 里合并写法的旋转组合）。 */
const sigma0 = (v) => (ror(v, 7) ^ ror(v, 18) ^ (v >>> 3)) >>> 0
const sigma1 = (v) => (ror(v, 17) ^ ror(v, 19) ^ (v >>> 10)) >>> 0

/**
 * 走 64 轮压缩（a..h 标准轮函数）。
 * @param {number[]} state
 * @param {number[]} words
 * @param {number} start
 * @param {number[]} constants
 * @returns {number[]}
 */
function rounds(state, words, start, constants) {
  let [a, b, c, d, e, f, g, h] = state
  for (let i = start; i < 64; i++) {
    const t1 = add(add(add(add(h, ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)), g ^ (e & (f ^ g))), constants[i]), words[i])
    const t2 = add(ror(a, 2) ^ ror(a, 13) ^ ror(a, 22), (a & b) | (c & (a | b)))
    h = g
    g = f
    f = e
    e = add(d, t1)
    d = c
    c = b
    b = a
    a = add(t1, t2)
  }
  return [a, b, c, d, e, f, g, h]
}

/** 消息扩展：words[i] = σ1(w[i-2]) + w[i-7] + σ0(w[i-15]) + w[i-16]。 */
function expand(words, from) {
  for (let i = from; i < 64; i++) {
    words[i] = add(add(add(sigma1(words[i - 2]), words[i - 7]), sigma0(words[i - 15])), words[i - 16])
  }
}

/**
 * 首块预处理态：头部 7 个字节先折进状态里，其余块后面再接。
 * @param {Buffer} head
 * @returns {number[]}
 */
function initState(head) {
  const words = new Array(14).fill(0)
  words[14] = (head[0] << 16) | (head[1] << 8) | head[2]
  words[15] = ((head[3] << 24) | (head[4] << 16) | (head[5] << 8) | head[6]) >>> 0
  for (let index = 16; index < 30; index++) {
    let value = SHA256_SCHEDULE[index - 16]
    if (index - 2 >= 14) {
      const s1 = sigma1(words[index - 2])
      value += index === 16 ? s1 ^ SHA256_SIGMA1_ADJUSTMENT : s1
    }
    if (index - 7 >= 14) value += words[index - 7]
    if (index - 15 >= 14) {
      const s0 = sigma0(words[index - 15])
      value += index === 29 ? s0 ^ SHA256_SIGMA0_ADJUSTMENT : s0
    }
    words[index] = value >>> 0
  }
  words[30] = (add(add(add(add(sigma1(words[28]), words[23]), sigma0(words[15])), words[14]),
    add(SHA256_ADJUSTMENT, -SHA256_ROUND_CONSTANTS[14] >>> 0))) >>> 0
  expand(words, 31)
  const working = rounds(SHA256_STATE, words, 14, SHA256_BLOCK_CONSTANTS)
  return SHA256_INITIAL.map((x, i) => add(x, working[i]))
}

/**
 * 计算带盐的 SHA-256（edge-tts 的写法：首块取前 7 字节预折叠，长度含 +57 偏移）。
 * @param {Buffer} data
 * @returns {Buffer} 32 字节摘要
 */
function sha256Digest(data) {
  const length = 57 + data.length
  const zeros = ((55 - length) % 64 + 64) % 64
  const padded = Buffer.concat([
    data.subarray(7),
    Buffer.from([0x80]),
    Buffer.alloc(zeros),
    (() => {
      const buf = Buffer.alloc(8)
      buf.writeBigUInt64BE(BigInt(length) * 8n)
      return buf
    })(),
  ])
  let state = initState(data.subarray(0, 7))
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array(16)
    for (let i = 0; i < 16; i++) words[i] = padded.readUInt32BE(offset + i * 4)
    expand(words, 16)
    const working = rounds(state, words, 0, SHA256_ROUND_CONSTANTS)
    state = state.map((x, i) => add(x, working[i]))
  }
  const out = Buffer.alloc(32)
  state.forEach((value, i) => out.writeUInt32BE(value, i * 4))
  return out
}

/** 把数据切成小端 32 位字，零补齐到偶数个。 */
function wordsLe4Even(data) {
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)])
  const words = []
  for (let i = 0; i < padded.length; i += 4) words.push(padded.readUInt32LE(i))
  if (words.length % 2) words.push(0)
  return words
}

/**
 * CS64 摘要：两只 32 位字。
 * @param {Buffer} data
 * @param {Buffer} digest sha256Digest 的结果
 * @returns {[number, number]}
 */
function cs64Digest(data, digest) {
  let keyA = digest.readUInt32LE(0) | 1
  let keyB = digest.readUInt32LE(4) | 1
  const factors = [imul(keyA, CS64_FACTOR), imul(keyB, CS64_FACTOR)]
  const terms = CS64_COEFFICIENTS.map(([coefficient], index) => imul(coefficient, factors[index % 2]))
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset)
  wordsLe4Even(Buffer.concat([Buffer.from([0]), data])).forEach((word, index) => {
    let term = imul(word, index % 2 === 0 ? keyA : keyB)
    let offset = imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db)
    if (index === 0) {
      term = add(term, imul(CS64_ADJUSTMENT0, factors[0]))
      offset = add(offset, CS64_ADJUSTMENT1)
    }
    terms.push(term)
    offsets.push(offset)
  })
  let swapAcc = 0
  let swapLast = 0
  let state = 0
  let acc = 0
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index]
    const y = terms[index + 1]
    let t = rol16(add(offsets[index], x))
    let q = imul(t, 0x76f50f34)
    swapAcc = add(swapAcc, add(imul(rol16(q), 0xc3efea97), q))
    t = rol16(add(offsets[index + 1], y))
    q = imul(t, 0x1881ce3c)
    swapLast = add(imul(rol16(q), 0x35bd1ec9), q)
    swapAcc = add(swapAcc, swapLast)

    state = add(imul(state, keyA), x)
    state = imul(rol16(state), 0xcf98b111)
    state = imul(rol16(state), 0x87085b9f)
    state = imul(rol16(state), 0x12ceb96d)
    state = imul(rol16(state), 0x257e1d83)
    acc = add(acc, state)
    t = add(imul(state, keyB), y)
    t = imul(rol16(t), 0xa27416f5)
    t = imul(rol16(t), 0xd38396ff)
    state = imul(rol16(imul(rol16(t), 0x7c932b89)), 0xbfa49f69)
    acc = add(acc, state)
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0]
}

/**
 * 生成 `Sec-MS-GEC` v2 签名。
 * @param {number} [unixTimestamp] 用固定时间做测试（秒）
 * @param {number} [skewSeconds] 本机时钟偏差补偿（秒）
 * @returns {string}
 */
export function generateSecMsGec(unixTimestamp, skewSeconds = 0) {
  const base = (unixTimestamp === undefined ? Date.now() / 1000 : unixTimestamp) + skewSeconds
  let ticks = base + WIN_EPOCH
  ticks -= ticks % 300
  ticks *= 1e7
  const data = Buffer.from(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, 'ascii')

  const digest = sha256Digest(data)
  const [low, high] = cs64Digest(data, digest)
  const cs64 = Buffer.alloc(8)
  cs64.writeUInt32LE(low, 0)
  cs64.writeUInt32LE(high, 4)
  return `${cs64.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`
}

export { sha256Digest, cs64Digest, TRUSTED_CLIENT_TOKEN }