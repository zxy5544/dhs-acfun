/**
 * lib/growth.mjs —— 判断账本：思考逻辑 + 成长性
 * ============================================================================
 * 参考「大肥鱼」（@ssamurias/dsh-fish）的成长机制，但**按刷A站这个场景重写**。
 *
 * 大肥鱼那套的核心是五步循环：**表态 → 撞上 → 落差 → 改写 → 回顾**。
 * 它之所以有成长性，不是因为攒了天数，而是因为：
 *   · 判断会**被后来的事实撞上**
 *   · 撞出落差才会**改写**
 *   · 改写过的、反复站住的，才**固化**成"立场"
 *
 * 刷A站的场景里，「撞上」是什么？
 *   - 我判断「这条值得看」→ 真去读了弹幕/评论 → 发现全是刷屏 → **落差**
 *   - 我判断「这个 UP 的东西好」→ 下次他发的很水 → **落差**
 *   - 我说「使用者喜欢猫meme」→ 连着几轮他都没点猫的 → **落差**
 *
 * 所以账本记三样东西：
 *   1. **判断**（claim）：我说了什么、当时凭什么
 *   2. **检验**（check）：后来发生了什么、站住了还是被打脸
 *   3. **立场**（stance）：检验 ≥2 次还站得住的，才升格成"我认下的"
 *
 * ⚠️ 一条铁律：**没被检验过的判断不算数**。写得再漂亮也只是"我猜的"。
 * ============================================================================
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { files } from './store.mjs'

/** 判断总数上限（防止无限膨胀；超了要模型自己收拾） */
export const CLAIM_LIMIT = 60
/** 检验几次才算"站住" */
export const SOLID_THRESHOLD = 2
/** 立场最多几条（固化之后真正影响下一轮的） */
export const STANCE_LIMIT = 12

export function growthPath() {
  return join(files().home, 'growth.json')
}

const EMPTY = () => ({ claims: [], stage: 0, updatedAt: 0 })

export function readGrowth() {
  try {
    const j = JSON.parse(readFileSync(growthPath(), 'utf8'))
    if (!j || typeof j !== 'object') return EMPTY()
    return {
      claims: Array.isArray(j.claims) ? j.claims : [],
      stage: Number(j.stage) || 0,
      updatedAt: Number(j.updatedAt) || 0,
    }
  } catch {
    return EMPTY()
  }
}

export function writeGrowth(g) {
  const file = growthPath()
  const tmp = file + '.' + process.pid + '.tmp'
  const payload = JSON.stringify({
    claims: g.claims || [],
    stage: Number(g.stage) || 0,
    updatedAt: Date.now(),
  }, null, 2) + '\n'
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
  } catch {
    // 原子写失败就直接写（这里不抛，账本坏了不该掀翻插件）
    try { writeFileSync(file, payload, 'utf8') } catch { /* 放弃 */ }
  }
}

/** 短 id：给模型一个能引用的编号 */
function newId() {
  return 'c' + Date.now().toString(36).slice(-6) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')
}

const clip = (s, n) => {
  const t = String(s ?? '').trim()
  return [...t].length > n ? [...t].slice(0, n).join('') + '…' : t
}

/**
 * 记一条判断（表态）。
 * @param {object} p
 * @param {string} p.text   判断本身（一句话）
 * @param {string} [p.basis] 当时凭什么（看到了什么）
 * @param {number} [p.ac]   跟哪个视频有关（可选）
 * @returns {{ok:boolean, id?:string, claims:number, over:boolean, why?:string}}
 */
export function addClaim({ text, basis = '', ac = 0 } = {}) {
  const t = clip(text, 300)
  if (!t) return { ok: false, why: '判断内容不能为空', claims: readGrowth().claims.length, over: false }
  const g = readGrowth()
  const claim = {
    id: newId(),
    text: t,
    basis: clip(basis, 300),
    ac: Number(ac) || 0,
    at: Date.now(),
    checks: 0,      // 被检验过几次
    held: 0,        // 其中站住了几次
    broken: 0,      // 被打脸几次
    state: 'guess', // guess(我猜的) / held(站住过) / solid(固化了) / broken(推翻了)
    history: [],    // [{ at, held, note }]
  }
  g.claims.unshift(claim)
  // 只留最近的，老的挤掉（账本是活的，不是档案）
  if (g.claims.length > CLAIM_LIMIT) g.claims.length = CLAIM_LIMIT
  writeGrowth(g)
  return {
    ok: true,
    id: claim.id,
    claims: g.claims.length,
    over: g.claims.length >= CLAIM_LIMIT,
    why: g.claims.length >= CLAIM_LIMIT ? `判断已满 ${CLAIM_LIMIT} 条 —— 该收拾一下了（用 acfun_growth_compress）` : '',
  }
}

/**
 * 检验一条判断（撞上）。
 * 这是成长的**唯一**来源：没有检验，判断永远是"我猜的"。
 *
 * @param {object} p
 * @param {string} p.id      判断编号（或它的一段原文）
 * @param {boolean} p.held   true=站住了 / false=被打脸了
 * @param {string} [p.note]  后来发生了什么（凭据）
 */
export function checkClaim({ id, held, note = '' } = {}) {
  const key = String(id ?? '').trim()
  if (!key) return { ok: false, why: '需要判断编号' }
  const g = readGrowth()
  // 先按编号找，找不到再按原文片段找（模型可能记不住 id）
  let c = g.claims.find((x) => x.id === key)
  if (!c) {
    const hit = g.claims.filter((x) => x.text.includes(key) || key.includes(x.text.slice(0, 12)))
    if (hit.length === 1) c = hit[0]
    else if (hit.length > 1) {
      return { ok: false, why: `「${key}」对上了 ${hit.length} 条判断，请用编号：${hit.slice(0, 5).map((x) => x.id).join(' / ')}` }
    }
  }
  if (!c) return { ok: false, why: `找不到这条判断：${key}` }

  const ok = held === true
  c.checks = (c.checks || 0) + 1
  if (ok) c.held = (c.held || 0) + 1
  else c.broken = (c.broken || 0) + 1
  c.history = [...(c.history || []), { at: Date.now(), held: ok, note: clip(note, 200) }].slice(-10)

  // 状态机：guess → held → solid；被打脸就 broken（但站住的次数还在，可以翻回来）
  //
  // ⚠️ 2026-12-11 实测修：原来写的是「被打脸但 held>0 就还是 held」——
  //    结果一条被搬运打脸的判断仍显示在"验过一次的"里，而"推翻 0"，
  //    等于把落差藏起来了。有了落差就该显眼地摆出来，才谈得上"改写"。
  if (!ok) {
    c.state = 'broken'
  } else if (c.held >= SOLID_THRESHOLD) {
    c.state = 'solid'
  } else {
    c.state = 'held'
  }

  // 阶段推进：每攒够一批"站住过"的检验就升一级
  const solidCount = g.claims.filter((x) => x.state === 'solid').length
  const heldCount = g.claims.reduce((n, x) => n + (x.held || 0), 0)
  g.stage = Math.min(4, Math.floor(heldCount / 3) + (solidCount >= 3 ? 1 : 0))
  writeGrowth(g)

  return {
    ok: true,
    id: c.id,
    text: c.text,
    state: c.state,
    checks: c.checks,
    held: c.held,
    broken: c.broken,
    stage: g.stage,
    note: ok
      ? (c.state === 'solid' ? '这条站住两次以上了，固化成立场' : '站住了一次')
      : '被推翻了 —— 改写它，或者认下来',
  }
}

/** 改写一条判断（落差之后的重写） */
export function reviseClaim({ id, text, why = '' } = {}) {
  const key = String(id ?? '').trim()
  const t = clip(text, 300)
  if (!key || !t) return { ok: false, why: '需要编号和新内容' }
  const g = readGrowth()
  const c = g.claims.find((x) => x.id === key) || g.claims.find((x) => x.text.includes(key))
  if (!c) return { ok: false, why: `找不到这条判断：${key}` }
  c.history = [...(c.history || []), { at: Date.now(), held: null, note: `改写：${clip(why, 120)}` }].slice(-10)
  c.text = t
  c.state = 'guess'          // 改写过 = 重新开始算
  c.checks = 0
  c.held = 0
  c.broken = 0
  c.revisedAt = Date.now()
  writeGrowth(g)
  return { ok: true, id: c.id, text: c.text, state: c.state }
}

/** 阶段名字（给日报和设置页用） */
export const STAGES = [
  { n: 0, name: '刚开始', desc: '还只会挑，不会判断' },
  { n: 1, name: '有看法了', desc: '开始说得出"为什么值得"' },
  { n: 2, name: '会被打脸', desc: '判断开始被事实检验' },
  { n: 3, name: '开始站得住', desc: '有判断被验证过两次以上' },
  { n: 4, name: '有立场了', desc: '固化的判断开始影响它挑什么' },
]

/** 取当前固化的立场（写日报时要参考） */
export function stances() {
  const g = readGrowth()
  return g.claims.filter((x) => x.state === 'solid').slice(0, STANCE_LIMIT)
}

/** 给提示词用的一段"我的判断"摘要 */
export function growthBrief({ maxClaims = 8 } = {}) {
  const g = readGrowth()
  const solid = g.claims.filter((x) => x.state === 'solid')
  const held = g.claims.filter((x) => x.state === 'held')
  const broken = g.claims.filter((x) => x.state === 'broken')
  const stage = STAGES[Math.min(4, g.stage || 0)]
  const lines = []
  lines.push(`阶段 ${stage.n}「${stage.name}」—— ${stage.desc}`)
  lines.push(`账本：${g.claims.length} 条判断（站住 ${solid.length} · 验过 ${held.length} · 推翻 ${broken.length}）`)
  if (solid.length) {
    lines.push('')
    lines.push('**我认下的（检验 ≥2 次还站得住，这些该影响我怎么挑）**：')
    for (const c of solid.slice(0, maxClaims)) lines.push(`- [${c.id}] ${c.text}（站住 ${c.held} 次）`)
  }
  if (held.length) {
    lines.push('')
    lines.push('**验过一次的**：')
    for (const c of held.slice(0, 4)) lines.push(`- [${c.id}] ${c.text}`)
  }
  if (broken.length) {
    lines.push('')
    lines.push('**被推翻过的（别再这么说）**：')
    for (const c of broken.slice(0, 4)) lines.push(`- [${c.id}] ${c.text}`)
  }
  if (!g.claims.length) {
    lines.push('')
    lines.push('（账本还是空的 —— 这一轮可以下第一条判断，但记住：**没被检验的判断只是"我猜的"**）')
  }
  return lines.join('\n')
}

/** 收拾账本：只留站住的 + 最近几条猜的，其余丢掉（超限时用） */
export function compactGrowth({ keepGuesses = 10 } = {}) {
  const g = readGrowth()
  const solid = g.claims.filter((x) => x.state === 'solid' || x.state === 'held')
  const guesses = g.claims.filter((x) => x.state === 'guess').slice(0, keepGuesses)
  const before = g.claims.length
  g.claims = [...solid, ...guesses].slice(0, CLAIM_LIMIT)
  writeGrowth(g)
  return { ok: true, before, after: g.claims.length }
}
