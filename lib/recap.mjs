/**
 * lib/recap.mjs —— 回顾（v0.4.0）
 * ============================================================================
 * 日报是每天一份、看完就翻篇的。这一层把**最近 N 天的日报**重新翻出来，
 * 算成一张「回顾」：
 *
 *   · 这段时间挑了几条、几天有日报
 *   · 哪个 UP 被挑中最多、哪个频道最常出现、哪些关注词命中最常
 *   · 逐条列出来（带日期、ac 号、标题、UP）
 *
 * 🔴 三条写死的规矩：
 *   1. **纯函数、零网络**：只读本地已有的日报文本 —— 不重新抓 A站，也不花钱。
 *   2. **只统计日报里真的写了的**：解析不出来的条目不编数字（数据行缺失就不算播放）。
 *   3. **「这一轮没写报告」不是条目**：那种块只算「失败的天」，不进回顾的条数。
 *
 * 日报的格式是模型写的，**不保证完全一致**（标点、加粗、空行都可能变）。
 * 所以解析器宁可少认一点，也要认对 —— 认不出来的保留 ac 号 + 原文首行，别丢。
 * ============================================================================
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** 「这一轮没写报告」那种块 —— 不是条目 */
const FAILED_RE = /^###\s+这一轮没写报告/m

/**
 * 把一份日报文本拆成条目。
 *
 * @param {string} text 日报 markdown
 * @returns {Array<{ac:number,title:string,up:string,channel:string,why:string,seen:string,one:string,stats:object}>}
 */
export function parseReportItems(text) {
  const src = String(text ?? '')
  if (!src.trim()) return []
  // 按 `### ac<号>` 切块：split 带捕获组 → [前言, ac, 块, ac, 块, ...]
  const parts = src.split(/^###\s+ac(\d+)\s*$/m)
  const items = []
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const ac = num(parts[i])
    if (!ac) continue
    const block = parts[i + 1] || ''
    items.push(parseBlock(ac, block))
  }
  return items
}

/** 一个 `### ac<号>` 下面的块 → 条目（缺什么就是空串，不编） */
function parseBlock(ac, block) {
  const lines = String(block).split(/\r?\n/)

  // 标题行：**标题** — UP：xxx（频道）
  let title = ''
  let up = ''
  let channel = ''
  for (const line of lines) {
    const m = /^\s*\*\*(.+?)\*\*/.exec(line)
    if (m) {
      title = m[1].trim()
      const u = /UP\s*[：:]\s*([^（(\n|]+)/.exec(line)
      if (u) up = u[1].trim()
      const c = /UP\s*[：:][^（(\n]*[（(]([^）)]+)[）)]/.exec(line)
      if (c) channel = c[1].trim()
      break
    }
  }
  // 兜底：没有 ** 包裹的标题行（「标题 — UP：…」这种）
  if (!title) {
    const first = lines.find((l) => l.trim() && !/^[-*#>\s]/.test(l.trim()))
    if (first) {
      title = first.split(/\s+[—–-]\s+|UP\s*[：:]/)[0].trim()
      const u = /UP\s*[：:]\s*([^（(\n|]+)/.exec(first)
      if (u) up = u[1].trim()
      const c = /UP\s*[：:][^（(\n]*[（(]([^）)]+)[）)]/.exec(first)
      if (c) channel = c[1].trim()
    }
  }

  const pick = (label) => {
    for (const line of lines) {
      const m = new RegExp(`^\\s*[-*]\\s*${label}\\s*[：:]\\s*(.+)$`).exec(line)
      if (m) return m[1].trim()
    }
    return ''
  }

  const dataLine = pick('数据')
  const stats = {}
  for (const m of dataLine.matchAll(/(播放|赞|蕉|评论|弹幕)\s*(\d+)/g)) {
    const key = { 播放: 'view', 赞: 'like', 蕉: 'banana', 评论: 'comment', 弹幕: 'danmaku' }[m[1]]
    if (key) stats[key] = num(m[2])
  }

  return {
    ac,
    // 模型写的标题偶尔自带《》—— 渲染时还会再包一层，这里剥掉，免得《《…》》
    title: (title || '(无标题)').replace(/^《(.+)》$/, '$1'),
    up,
    channel,
    why: pick('为什么值得'),
    seen: pick('我看到的'),
    one: pick('一句话'),
    stats,
    hasStats: Object.keys(stats).length > 0,
  }
}

/**
 * 汇总一批条目。
 *
 * @param {Array} items
 * @returns {{total:number, upCount:number, topUps:Array, topChannels:Array, topKeywords:Array, totalStats:object}}
 */
export function summarizeItems(items) {
  const list = Array.isArray(items) ? items : []
  const tally = (fn) => {
    const m = new Map()
    for (const it of list) {
      const keys = fn(it)
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        const key = String(k ?? '').trim()
        if (!key) continue
        m.set(key, (m.get(key) || 0) + 1)
      }
    }
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
      .map(([name, count]) => ({ name, count }))
  }

  const totalStats = { view: 0, like: 0, banana: 0, comment: 0, danmaku: 0 }
  for (const it of list) {
    for (const k of Object.keys(totalStats)) totalStats[k] += num(it?.stats?.[k])
  }
  // 跨天去重：同一个 ac 可能在两天都被挑中（实测有过），单独给一个数
  const uniqAcs = new Set(list.map((x) => num(x?.ac)).filter(Boolean)).size

  // 关注词命中：从「为什么值得」里抠「命中关注词：A、B」
  const kwTally = new Map()
  for (const it of list) {
    const m = /命中关注词\s*[：:]\s*([^。；;\n]+)/.exec(it?.why || '')
    if (!m) continue
    for (const w of m[1].split(/[、,，/]/)) {
      const k = w.trim()
      if (!k) continue
      kwTally.set(k, (kwTally.get(k) || 0) + 1)
    }
  }
  const topKeywords = [...kwTally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .map(([name, count]) => ({ name, count }))

  const upCount = new Set(list.map((x) => String(x?.up || '').trim()).filter(Boolean)).size

  return {
    total: list.length,
    uniqAcs,
    upCount,
    topUps: tally((it) => it?.up).slice(0, 10),
    topChannels: tally((it) => it?.channel).slice(0, 10),
    topKeywords,
    totalStats,
  }
}

/**
 * 渲染成 markdown 回顾。
 *
 * @param {{from:string,to:string,days:number,daysWithItems:number,items:Array,summary:object}} p
 */
export function renderRecap({ from = '', to = '', days = 0, daysWithItems = 0, items = [], summary = {} } = {}) {
  const s = summary
  const L = []
  L.push(`# 回顾 ${from} – ${to}`)
  L.push('')
  L.push(`最近 ${days} 天里，它挑出 **${s.total ?? 0} 条**（${daysWithItems} 天有日报）。`)
  L.push('')
  if ((s.topUps || []).length) {
    L.push('**挑得最多的 UP**：' + s.topUps.slice(0, 5).map((x) => `${x.name}（${x.count} 条）`).join('、'))
    L.push('')
  }
  if ((s.topChannels || []).length) {
    L.push('**最常出现的频道**：' + s.topChannels.slice(0, 5).map((x) => `${x.name}（${x.count}）`).join('、'))
    L.push('')
  }
  if ((s.topKeywords || []).length) {
    L.push('**命中最多的关注词**：' + s.topKeywords.slice(0, 5).map((x) => `${x.name}（${x.count}）`).join('、'))
    L.push('')
  }
  if (s.totalStats && (s.totalStats.view || s.totalStats.like)) {
    L.push(`**数据合计**：播放 ${s.totalStats.view} · 赞 ${s.totalStats.like} · 蕉 ${s.totalStats.banana} · 评论 ${s.totalStats.comment} · 弹幕 ${s.totalStats.danmaku}`)
    L.push('')
  }
  if (!items.length) {
    L.push('（这段时间还没有挑过视频。）')
    return L.join('\n') + '\n'
  }
  L.push('## 逐条')
  L.push('')
  for (const it of items) {
    L.push(`- ${it.day} · [ac${it.ac}](https://www.acfun.cn/v/ac${it.ac}) 《${it.title}》${it.up ? ` — ${it.up}` : ''}`)
  }
  L.push('')
  return L.join('\n')
}
