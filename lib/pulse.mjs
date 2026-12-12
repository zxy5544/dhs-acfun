/**
 * lib/pulse.mjs —— 弹幕热度曲线（v0.3.0）
 * ============================================================================
 * 一串弹幕只能告诉你"有人说过这句话"，**时间戳**才能告诉你"在哪一刻所有人都
 * 忍不住了"。这一层就干这件事：把 `[{time:'02:21', text:'…'}]` 算成
 *
 *   · 热度曲线   —— 每 N 秒一格，压成一行 ▁▂▃▄▅▆▇█，一眼看出高潮在哪
 *   · 峰值       —— 最热闹的几段（带时间点、占比）
 *   · 冷场       —— 连着多少秒没人说话（长视频里常常是"这段可以跳"）
 *   · 高频词     —— 观众反复在说的那几个词（带第一次出现的时间 + 例句）
 *
 * 🔴 三件写死的事：
 *   1. **纯函数、零依赖**：不碰网络、不碰浏览器 —— 所以能离线拿合成数据验，
 *      也就能在真机上对同一条视频重算出同一个结果。
 *   2. **只统计手上有的弹幕**：页面上没加载出来的（长视频常见）就不算。
 *      所以 `density` 是"已加载弹幕 / 时长"，不是"全站弹幕密度"—— 别当成后者写进日报。
 *   3. **弹幕是观众说的话，不是视频内容**。这里算出来的是"观众在哪一刻有反应"，
 *      不是"视频在讲什么"。日报里引用必须说清来源。
 *
 * 词频那一块是**子串频次**，不是分词：没引入词典，靠"同一句里只算一次 + 更具体的
 * 长词只要不比短词少太多就顶掉短词"来避免"哈哈 / 哈哈哈哈 / 哈哈哈"刷满整张表。
 * 因此它是"观众反复出现的字面串"，够用来判断"大家在聊同一个点"，不够用来做语义分析。
 * ============================================================================
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** 热度条的 9 档（0 单独用一个点，让"这段没人说话"看得出来） */
const BLOCKS = ['·', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

/**
 * "00:17" / "1:02:21" → 秒。认不出来返回 null（**不要**当 0 —— 那会把它们全堆到开头）。
 */
export function parseTime(text) {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const mm = Number(m[2])
  const ss = Number(m[3])
  if (!Number.isFinite(mm) || !Number.isFinite(ss) || ss > 59) return null
  return h * 3600 + mm * 60 + ss
}

/** 秒 → "mm:ss"（超过一小时给 "h:mm:ss"） */
export function fmtTime(sec) {
  const s = Math.max(0, Math.round(num(sec)))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`
}

/**
 * 把弹幕铺到时间轴上。
 *
 * @param {Array<{time?:string,text?:string}>} danmaku
 * @param {{durationSec?:number, bucketSec?:number, maxBuckets?:number}} opts
 * @returns {{bucketSec:number,durationSec:number,total:number,buckets:Array,items:Array}}
 */
export function heatCurve(danmaku, { durationSec = 0, bucketSec = 30, maxBuckets = 240 } = {}) {
  const items = []
  for (const d of Array.isArray(danmaku) ? danmaku : []) {
    const t = parseTime(d?.time)
    if (t === null) continue
    items.push({ t, text: String(d?.text ?? '').trim() })
  }
  const last = items.reduce((m, x) => Math.max(m, x.t), 0)

  // 时长优先用播放器报的；拿不到就用"最后一条弹幕 + 一格"，并如实标出来
  let total = Math.max(0, Math.round(num(durationSec)))
  const guessed = !(total > 0)
  if (!total) total = last + Math.max(10, Math.round(num(bucketSec) || 30))
  if (total <= last) total = last + Math.max(10, Math.round(num(bucketSec) || 30))

  let bs = Math.max(5, Math.round(num(bucketSec) || 30))
  while (Math.ceil(total / bs) > Math.max(8, Math.round(num(maxBuckets) || 240))) bs *= 2

  const n = Math.max(1, Math.ceil(total / bs))
  const counts = new Array(n).fill(0)
  for (const x of items) {
    const i = Math.min(n - 1, Math.floor(x.t / bs))
    counts[i] += 1
  }
  const buckets = counts.map((count, i) => ({
    index: i,
    from: i * bs,
    to: Math.min(total, (i + 1) * bs),
    count,
  }))
  return { bucketSec: bs, durationSec: total, total: items.length, buckets, items, durationGuessed: guessed }
}

/** 一行热度条：每格按「相对最高那格」分 8 档 */
export function sparkline(curve) {
  const max = curve.buckets.reduce((m, b) => Math.max(m, b.count), 0)
  if (!max) return '·'.repeat(curve.buckets.length)
  return curve.buckets.map((b) => {
    if (!b.count) return BLOCKS[0]
    const level = Math.max(1, Math.min(8, Math.round((b.count / max) * 8)))
    return BLOCKS[level]
  }).join('')
}

/** 最热闹的几段 */
export function peaks(curve, { top = 4 } = {}) {
  const total = curve.total || 1
  return [...curve.buckets]
    .filter((b) => b.count > 0)
    .sort((a, b) => b.count - a.count || a.from - b.from)
    .slice(0, Math.max(1, num(top) || 4))
    .map((b) => ({
      from: fmtTime(b.from),
      to: fmtTime(b.to),
      count: b.count,
      share: Math.round((b.count / total) * 1000) / 10,
    }))
}

/** 冷场：连着 minGapSec 秒一条弹幕都没有（长视频里常常是"这段可以跳"） */
export function quietGaps(curve, { minGapSec = 90, top = 3 } = {}) {
  const want = Math.max(1, num(minGapSec) || 90)
  const gaps = []
  let run = null
  for (const b of curve.buckets) {
    if (b.count === 0) {
      if (!run) run = { from: b.from, to: b.to }
      else run.to = b.to
    } else if (run) {
      gaps.push(run)
      run = null
    }
  }
  if (run) gaps.push(run)
  return gaps
    .map((g) => ({ from: fmtTime(g.from), to: fmtTime(g.to), sec: g.to - g.from }))
    .filter((g) => g.sec >= want)
    .sort((a, b) => b.sec - a.sec)
    .slice(0, Math.max(1, num(top) || 3))
}

/* ─────────────────────────── 高频词 ─────────────────────────── */

/**
 * 纯虚词/连接词：它们出现频率天然高，但没有信息量。
 * ⚠️ 故意**不收**「哈哈 / 笑死 / 好家伙 / 名场面」这类 —— 那正是"观众有反应"的证据。
 */
const STOP = new Set([
  '这个', '那个', '什么', '怎么', '就是', '可以', '真的', '没有', '我们', '你们', '他们',
  '自己', '一个', '一下', '时候', '现在', '因为', '所以', '但是', '如果', '这样', '那样',
  '知道', '觉得', '还是', '已经', '应该', '不是', '还有', '这些', '那些', '这么', '那么',
  '的话', '东西', '事情', '一样', '这种', '那种', '直接', '然后', '而且', '或者', '不过',
  '其实', '这里', '那里', '有点', '一点', '第一', '第二', '是不是', '有没有', '能不能',
  '会不会', '为什么', '怎么办', '什么样', '多少', '几个', '这是', '那是', '我要', '我也',
])

/** 去掉表情标记 / 标点 / 多余空白，留干净正文（词频和整句都基于它） */
function cleanText(text) {
  return String(text ?? '')
    .replace(/\[[^\]]*\]/g, ' ')          // [emot=acfun,2797/] 这种内嵌表情
    // A站 把重复弹幕合并成 "美美美x2" —— 那个 x2 是计数，不是观众说的话
    .replace(/\s*x\d+\s*$/i, ' ')
    .replace(/[^\u3400-\u4dbf\u4e00-\u9fffa-zA-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 纯数字 / 纯符号串不算"在聊什么"。
 * 实测：「1111」「666」这类会挤进词频表 —— 它们是**反应**不是**话题**，
 * 留在表里只会让模型以为"大家在聊 1111"。
 */
function isNoiseTerm(term) {
  const t = String(term ?? '')
  if (!t) return true
  if (/^[\d\s]+$/.test(t)) return true
  if (/^[a-zA-Z]{1,2}$/.test(t)) return true
  return false
}

/** 一条弹幕 → 候选字面串（整句 + CJK 2–4 字 n-gram + 拉丁词） */
function tokensOf(text) {
  const clean = cleanText(text)
  const out = new Set()
  if (!clean) return []
  // 整句也算一个候选：弹幕最常见的形态就是"整句重复"
  out.add(clean)
  for (const m of clean.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
    const run = m[0]
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) out.add(run.slice(i, i + n))
    }
  }
  for (const m of clean.matchAll(/[a-zA-Z][a-zA-Z0-9']{1,}/g)) {
    const w = m[0].toLowerCase()
    if (w.length >= 2) out.add(w)
  }
  return [...out]
}

/** 两个串最长的公共子串有多长（只用来判断"是不是同一个短语的重叠窗口"） */
function overlapLen(a, b) {
  const s = String(a)
  const t = String(b)
  let best = 0
  for (let i = 0; i < s.length; i += 1) {
    for (let j = 0; j < t.length; j += 1) {
      let k = 0
      while (i + k < s.length && j + k < t.length && s[i + k] === t[j + k]) k += 1
      if (k > best) best = k
    }
  }
  return best
}

/**
 * 观众反复在说的那几个字面串。
 *
 * 三条抑制规则（都是实测出来的必要性，不是想当然）：
 *   1. **同一句里只算一次** —— 否则一条刷屏的弹幕能把某个词顶到第一
 *   2. **整句优先** —— 整句重复（"名场面来了"×60）比它的任何一个 4 字窗口都更具体，
 *      所以被整句包住、次数又没明显更多的 n-gram 一律让位
 *   3. **重叠窗口只留一个** —— 「名场面来」和「场面来了」是同一句话的两个滑动窗口，
 *      公共子串 3 字以上、次数又相近时，只留先选中的那个（次数高的那个）
 *
 * @returns {Array<{term:string,count:number,firstAt:string,example:string}>}
 */
export function topTerms(danmaku, { limit = 8, minCount = 2 } = {}) {
  const want = Math.max(1, Math.min(num(limit) || 8, 20))
  const need = Math.max(1, num(minCount) || 2)
  const map = new Map()

  for (const d of Array.isArray(danmaku) ? danmaku : []) {
    const t = parseTime(d?.time)
    const text = cleanText(d?.text)
    if (!text) continue
    for (const term of tokensOf(d?.text)) {
      const hit = map.get(term)
      if (hit) {
        hit.count += 1
        if (t !== null && (hit.firstSec === null || t < hit.firstSec)) hit.firstSec = t
      } else {
        map.set(term, { term, count: 1, firstSec: t, example: String(d?.text ?? '').trim() })
      }
    }
  }

  // 整句候选排在前面：次数相同时长的先选，保证"整句"赢过它的窗口
  const cands = [...map.values()]
    .filter((c) => c.count >= need && !STOP.has(c.term) && !isNoiseTerm(c.term))
    .sort((a, b) => b.count - a.count || b.term.length - a.term.length)

  const picked = []
  for (const c of cands) {
    const dup = picked.find((p) => {
      const close = c.count <= p.count * 1.5 && p.count <= c.count * 1.5
      if (!close) return false
      if (p.term.includes(c.term) || c.term.includes(p.term)) return true
      return overlapLen(p.term, c.term) >= 3
    })
    if (dup) continue
    picked.push(c)
    if (picked.length >= want) break
  }

  return picked.slice(0, want).map((c) => ({
    term: c.term,
    count: c.count,
    firstAt: c.firstSec === null ? '' : fmtTime(c.firstSec),
    example: [...String(c.example)].slice(0, 40).join(''),
  }))
}

/* ─────────────────────────── 汇总 ─────────────────────────── */

/**
 * 一次算全。给 `acfun_pulse` 直接用。
 *
 * @returns {{ok:boolean, why?:string, durationSec:number, durationGuessed:boolean,
 *   bucketSec:number, total:number, density:number, spark:string,
 *   peaks:Array, quiet:Array, terms:Array, notes:string[], buckets?:Array}}
 */
export function summarizePulse(danmaku, {
  durationSec = 0,
  bucketSec = 30,
  topPeaks = 4,
  minGapSec = 90,
  terms = 8,
  minTermCount = 2,
  includeCurve = false,
  knownTotal = 0,
} = {}) {
  const curve = heatCurve(danmaku, { durationSec, bucketSec })
  const notes = []

  /**
   * 覆盖率：页面上加载出来几条 / 接口说总共有几条。
   *
   * 🔴 为什么要算（2026-12-12 实测 ac49073523）：详情接口说 33 条弹幕，
   *    页面上只加载出 12 条 —— 只有 36%。不把这个缺口写出来，
   *    模型会把"12 条里的峰值"当成"全片峰值"，把"没人说话"当成"冷场"。
   */
  const known = Math.max(0, Math.round(num(knownTotal)))
  const coverage = known > 0
    ? { loaded: curve.total, known, percent: Math.round((curve.total / known) * 100) }
    : { loaded: curve.total, known: null, percent: null }
  if (known > 0 && curve.total < known) {
    const pct = coverage.percent
    notes.push(
      `⚠️ 页面上只加载出 ${curve.total} 条弹幕，接口说这条总共有 ${known} 条（约 ${pct}%）。`
      + '**曲线只反映这已加载的一部分** —— 别把它的峰值当成全片峰值，也别把"没人说话"当成整段冷场。',
    )
  }

  if (!curve.total) {
    return {
      ok: false,
      why: '页面上一条带时间戳的弹幕都没读到 —— 这条可能关弹幕了、太新还没人发，或者播放器没加载出来',
      durationSec: curve.durationSec,
      durationGuessed: curve.durationGuessed,
      bucketSec: curve.bucketSec,
      total: 0,
      density: 0,
      spark: '',
      peaks: [],
      quiet: [],
      terms: [],
      coverage,
      notes: [
        known > 0
          ? `接口说这条有 ${known} 条弹幕，但页面上一段时间戳都没读出来 —— 多半是播放器没加载出来，不是没人发。`
          : '**没有弹幕 ≠ 视频不好看**：A站 有些视频就是关着弹幕的，别拿这个当差评依据。',
      ],
    }
  }
  if (curve.durationGuessed) {
    notes.push('播放器没报时长，曲线长度按"最后一条弹幕 + 一格"估的 —— 结尾那一段是补出来的，别当成"后面很冷"。')
  }
  if (curve.total < 10) {
    notes.push(`只有 ${curve.total} 条弹幕，样本太少 —— 峰值和词频都只能当参考，别下结论。`)
  }
  const density = curve.durationSec > 0
    ? Math.round((curve.total / (curve.durationSec / 60)) * 10) / 10
    : 0
  const quiet = quietGaps(curve, { minGapSec, top: 3 })
  if (quiet.length) {
    notes.push('冷场段是"已加载弹幕里没人说话"，不等于视频无聊 —— 也可能只是大家在看。')
  }

  const out = {
    ok: true,
    durationSec: curve.durationSec,
    durationGuessed: curve.durationGuessed,
    bucketSec: curve.bucketSec,
    total: curve.total,
    density,
    coverage,
    spark: sparkline(curve),
    peaks: peaks(curve, { top: topPeaks }),
    quiet,
    terms: topTerms(danmaku, { limit: terms, minCount: minTermCount }),
    notes,
  }
  if (includeCurve) out.buckets = curve.buckets
  return out
}
