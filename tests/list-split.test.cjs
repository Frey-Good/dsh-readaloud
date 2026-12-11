// Harness: does a list now become one unit per item, and does each item's span
// cover only its own <li>? Runs the real functions sliced out of client.js.
const fs = require('fs')
const path = require('path')

const CLIENT = path.join(__dirname, '..', 'client.js')
const src = fs.readFileSync(CLIENT, 'utf8')

/**
 * Slice `function name(` … its closing `    }`. The file puts every top-level function
 * at four spaces, so the first `\n    }` after the header is its end (blocks inside are
 * indented deeper, and regex/template literals cannot fake it at that indent).
 */
function grabFunction(name) {
  const header = src.indexOf(`function ${name}(`)
  if (header < 0) throw new Error(`找不到函数 ${name}`)
  const close = src.indexOf('\n    }\n', header)
  if (close < 0) throw new Error(`函数 ${name} 找不到收尾`)
  const slice = src.slice(header, close + '\n    }'.length)
  if (slice.includes('\n    function ')) throw new Error(`函数 ${name} 切多了`)
  return slice
}

/** Slice the literal expression after `const name =` (string or regex literal). */
function grabConst(name) {
  const at = src.indexOf(`const ${name} =`)
  if (at < 0) throw new Error(`找不到常量 ${name}`)
  let i = at + `const ${name} =`.length
  while (/\s/.test(src[i])) i += 1
  const first = src[i]
  if (first === "'" || first === '"' || first === '`') {
    const quote = first
    let j = i + 1
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === quote) return src.slice(i, j + 1)
      j += 1
    }
  }
  if (first === '/') {
    let j = i + 1
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue }
      if (src[j] === '/') {
        // 正则的字面量还包括后面的 flag（m / u / g），别丢
        let end = j + 1
        while (end < src.length && /[a-z]/i.test(src[end])) end += 1
        return src.slice(i, end)
      }
      j += 1
    }
  }
  throw new Error(`常量 ${name} 的字面量取不出来`)
}

// ---------------------------------------------------------------- fake DOM
class FNode {
  constructor(type) {
    this.nodeType = type
    this.parentElement = null
    this._children = []
  }
  get firstChild() {
    return this._children[0] || null
  }
  get nextSibling() {
    const parent = this.parentElement
    if (!parent) return null
    const index = parent._children.indexOf(this)
    return parent._children[index + 1] || null
  }
  get isConnected() {
    return true
  }
}
class TextNode extends FNode {
  constructor(value) {
    super(3)
    this.nodeValue = value
  }
}
function matchesSelector(el, selector) {
  return selector.split(',').some((raw) => {
    const part = raw.trim()
    if (!part) return false
    if (part.startsWith('[')) {
      const match = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(part)
      if (!match) return false
      const key = match[1]
      if (!(key in el.attrs)) return false
      return match[2] === undefined ? true : el.attrs[key] === match[2]
    }
    if (part.startsWith('.')) return el.cls.includes(part.slice(1))
    if (part.startsWith('#')) return el.attrs.id === part.slice(1)
    return el.tag.toLowerCase() === part.toLowerCase()
  })
}
class Elem extends FNode {
  constructor(tag, attrs = {}, cls = []) {
    super(1)
    this.tag = tag
    this.attrs = attrs
    this.cls = cls
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parentElement = this
      this._children.push(node)
    }
    return this
  }
  matches(selector) {
    return matchesSelector(this, selector)
  }
  closest(selector) {
    let node = this
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node
      node = node.parentElement
    }
    return null
  }
  contains(node) {
    let walk = node
    while (walk) {
      if (walk === this) return true
      walk = walk.parentElement
    }
    return false
  }
  get classList() {
    const self = this
    return {
      add: (name) => { if (!self.cls.includes(name)) self.cls.push(name) },
      remove: (...names) => { self.cls = self.cls.filter((c) => !names.includes(c)) },
    }
  }
}
class FakeRange {
  constructor() {
    this.startContainer = null
    this.startOffset = 0
    this.endContainer = null
    this.endOffset = 0
    this.collapsed = true
  }
  setStart(node, offset) {
    if (node.nodeType === 3 && offset > node.nodeValue.length) throw new Error('start offset 越界')
    this.startContainer = node
    this.startOffset = offset
    this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset
  }
  setEnd(node, offset) {
    if (node.nodeType === 3 && offset > node.nodeValue.length) throw new Error('end offset 越界')
    this.endContainer = node
    this.endOffset = offset
    this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset
  }
  getClientRects() {
    return [{ left: 0, top: 0, right: 100, bottom: 20 }]
  }
}
global.document = { createRange: () => new FakeRange() }

const body = [
  `const SKIP_SELECTOR = ${grabConst('SKIP_SELECTOR')}`,
  `const BLOCK_SELECTOR = ${grabConst('BLOCK_SELECTOR')}`,
  `const LIST_ITEM_LINE = ${grabConst('LIST_ITEM_LINE')}`,
  ...['speakable', 'chunkText', 'squash', 'speechChar', 'collectTextNodes', 'buildTextModel',
    'spanOfElement', 'elementSpan', 'spansFor', 'paragraphPlan'].map(grabFunction),
  'return { speakable, chunkText, squash, buildTextModel, spansFor, paragraphPlan, LIST_ITEM_LINE }',
].join('\n\n')
const api = new Function(body)()

// ---------------------------------------------------------------- build replies
function reply(children) {
  const message = new Elem('div', { 'data-slot': 'conversation.chat.node' })
  for (const child of children) message.append(child)
  return message
}
function para(text) {
  return new Elem('p').append(new TextNode(text))
}
function list(items) {
  const ul = new Elem('ul')
  for (const item of items) {
    const li = new Elem('li')
    if (typeof item === 'string') li.append(new TextNode(item))
    else for (const child of item) li.append(child)
    ul.append(li)
  }
  return ul
}
function textOf(model, span) {
  return model.text.slice(span.start, span.end)
}
function ownerTag(model, span) {
  const entry = model.map[span.start]
  const el = entry.node.parentElement
  return el ? `${el.tag}${el.cls.length ? '.' + el.cls.join('.') : ''}` : '?'
}

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`PASS  ${name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

// ---- T1: 有序列表，四条各自成段，span 只盖自己的 li
const md1 = [
  '先说结论。',
  '',
  '1. 快捷键用哪几个键、要不要全局生效',
  '2. 划词朗读的小按钮放选区哪一侧',
  '3. 「结论段」怎么认',
  '4. 朗读中切换会话，是否自动停',
  '',
  '收尾一句。',
].join('\n')
const dom1 = reply([
  para('先说结论。'),
  list([
    '快捷键用哪几个键、要不要全局生效',
    '划词朗读的小按钮放选区哪一侧',
    '「结论段」怎么认',
    '朗读中切换会话，是否自动停',
  ]),
  para('收尾一句。'),
])
const plan1 = api.paragraphPlan(md1, {})
const model1 = api.buildTextModel(dom1)
const spans1 = api.spansFor(model1, plan1)
check('T1 列表拆成 6 个朗读单元（段 + 4 条 + 段）', plan1.length === 6, `实际 ${plan1.length}：${plan1.map((p) => p.text.slice(0, 8)).join(' | ')}`)
check('T1 序号没有念出来', plan1[1] && !/^\d/.test(plan1[1].text), plan1[1] && plan1[1].text)
const itemSpans = [1, 2, 3, 4].map((i) => spans1[i])
check('T1 四条都精确匹配到（没有走兜底）', itemSpans.every(Boolean) && !(spans1.soft || []).some((i) => i >= 1 && i <= 4), JSON.stringify(spans1.soft || []))
check('T1 每条 spans 只落在自己的 li 里', itemSpans.every((span, i) => ownerTag(model1, span) === 'li'), itemSpans.map((span) => (span ? ownerTag(model1, span) : 'null')).join(','))
check(
  'T1 每条的标记文字 = 那条的正文',
  itemSpans.every((span, i) => textOf(model1, span) === api.squash(plan1[i + 1].text)),
  itemSpans.map((span, i) => (span ? textOf(model1, span) === api.squash(plan1[i + 1].text) : false)).join(','),
)
check('T1 四条互不重叠', (() => {
  for (let i = 0; i < itemSpans.length - 1; i += 1) if (itemSpans[i].end > itemSpans[i + 1].start) return false
  return true
})())

// ---- T2: 无序列表 + 嵌套项 + 条目内的续行
const md2 = [
  '- 第一条，说明一件事',
  '  续行还是第一条的',
  '- 第二条',
  '  - 嵌套子项',
  '',
  '普通段落。',
].join('\n')
const dom2 = reply([
  list(['第一条，说明一件事续行还是第一条的', '第二条']),
  para('普通段落。'),
])
const plan2 = api.paragraphPlan(md2, {})
check('T2 续行并进同一条，嵌套子项单独一条', plan2.length === 4, `实际 ${plan2.length}：${plan2.map((p) => p.text.slice(0, 10)).join(' | ')}`)
check('T2 有列表的块后面的普通段落没被切碎', plan2[3] && plan2[3].text === '普通段落。', plan2[3] && plan2[3].text)

// ---- T3: 超长条目 → 多个音频块，但仍是同一个朗读单元
const long = '这一条很长'.repeat(60)
const md3 = `- ${long}\n- 短的一条`
const plan3 = api.paragraphPlan(md3, {})
check('T3 长条目只占一个单元', plan3.length === 2, `实际 ${plan3.length}`)
check('T3 长条目被切成多个音频块', plan3[0].chunks.length > 1, `chunks=${plan3[0].chunks.length}`)

// ---- T4: 代码块里的 `- ` 不当成列表
const md4 = ['来看代码：', '', '```bash', '- npm publish', '- npm login', '```', '', '就这些。'].join('\n')
const plan4 = api.paragraphPlan(md4, { readCode: true })
check('T4 代码块整体保留，没被拆成两条', plan4.length === 3 && plan4[1].text.includes('npm publish'), `实际 ${plan4.length}：${plan4.map((p) => p.text.slice(0, 12)).join(' | ')}`)

// ---- T5: 破折号 / 减号开头的正文不误判
const md5 = '第一句正文\n—— 这是个破折号，不是列表'
const plan5 = api.paragraphPlan(md5, {})
check('T5 破折号开头的行没被当成列表', plan5.length === 1, `实际 ${plan5.length}`)

// ---- T6: 列表前有引导行，引导行单独一段
const md6 = ['清单如下：', '- 甲', '- 乙'].join('\n')
const plan6 = api.paragraphPlan(md6, {})
check('T6 引导行 + 两条 = 3 个单元', plan6.length === 3, `实际 ${plan6.length}：${plan6.map((p) => p.text).join(' | ')}`)

// ---- T7: 没有列表的回答，行为和以前一样（按空行切）
const md7 = ['第一段。', '', '第二段。', '', '第三段。'].join('\n')
const plan7 = api.paragraphPlan(md7, {})
check('T7 普通多段回答仍是 3 段', plan7.length === 3, `实际 ${plan7.length}`)

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0