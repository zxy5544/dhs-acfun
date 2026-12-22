/**
 * lib/poster.mjs —— 日报海报（v0.4.2）
 * ============================================================================
 * 这个插件从 v0.1 到 v0.4.1，所有输出都是**文字** —— 日报、曲线、回顾、兜底，
 * 全是字符。这一层第一次把"今天刷了什么"变成一张**看得见的图**：
 * 一张杂志封面风的 PNG 海报，挑中的视频排成卡片，带标题 / UP / 数据 / 一句话。
 *
 * 🔴 三条写死的规矩：
 *   1. **纯 SVG、零依赖**：不下载封面图（A站 图片有防盗链、会失败），
 *      用色块 + 排版 + 大字做出杂志感 —— 图一定出得来，不靠外部资源。
 *   2. **只画日报里真的写了的**：条目来自 parseReportItems（复用 recap 的解析器），
 *      没有的字段就不画，不编。
 *   3. **具象但不失真**：数据照抄日报里的数字，一句话照抄，不替模型改判断。
 *
 * 生成的 SVG 交给 browser.mjs 的 renderSvgToPng 用 Chrome 截图成 PNG。
 * ============================================================================
 */

import { parseReportItems } from './recap.mjs'

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/** 一行里截取 n 个码点（中文按字算，别用 slice 切出半个代理对） */
const clip = (s, n) => {
  const t = String(s ?? '')
  return [...t].length > n ? [...t].slice(0, n).join('') + '…' : t
}

/** 从日报文本里取条目（最多 limit 条） */
export function itemsFromReport(text, limit = 3) {
  return parseReportItems(text).slice(0, Math.max(1, Math.min(Number(limit) || 3, 6)))
}

/** 数据行 → 一组小标签 */
function statBadges(stats = {}) {
  const parts = []
  if (stats.view) parts.push({ label: '播放', value: stats.view, color: '#38bdf8' })
  if (stats.like) parts.push({ label: '赞', value: stats.like, color: '#f472b6' })
  if (stats.banana) parts.push({ label: '蕉', value: stats.banana, color: '#fbbf24' })
  if (stats.comment) parts.push({ label: '评论', value: stats.comment, color: '#a78bfa' })
  if (stats.danmaku) parts.push({ label: '弹幕', value: stats.danmaku, color: '#34d399' })
  return parts
}

/**
 * 生成一张海报 SVG。
 *
 * @param {object} p
 * @param {string} p.day      日期
 * @param {Array}  p.items    条目（parseReportItems 的形状）
 * @param {string} [p.brand]  品牌名
 * @param {boolean} [p.fallback] 是不是兜底版（顶部标个记号）
 * @returns {{svg:string, width:number, height:number, count:number}}
 */
export function renderPosterSvg({ day = '', items = [], brand = '刷 A 站', fallback = false } = {}) {
  const list = Array.isArray(items) ? items.filter((x) => x && x.ac) : []
  const W = 900
  const TOP = 210
  const CARD_H = 168
  const GAP = 18
  const FOOT = 46
  const H = TOP + Math.max(1, list.length) * (CARD_H + GAP) + FOOT
  const CARD_W = W - 72
  const X = 36

  const out = []
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`)
  // 渐变背景
  out.push(`<defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/><stop offset="55%" stop-color="#1e1b4b"/><stop offset="100%" stop-color="#0c4a6e"/>
    </linearGradient>
    <linearGradient id="card" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.13"/><stop offset="100%" stop-color="#ffffff" stop-opacity="0.05"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#f472b6"/><stop offset="100%" stop-color="#38bdf8"/>
    </linearGradient>
  </defs>`)
  out.push(`<rect width="${W}" height="${H}" fill="url(#bg)"/>`)

  // 顶部：品牌 + 日期
  out.push(`<rect x="0" y="0" width="${W}" height="6" fill="url(#accent)"/>`)
  out.push(`<text x="${X}" y="62" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="16" fill="#94a3b8" letter-spacing="3">${esc(brand)} · 今日精选</text>`)
  out.push(`<text x="${X}" y="120" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="46" font-weight="700" fill="#f8fafc">${esc(day || '今天')}</text>`)
  out.push(`<text x="${X}" y="160" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="18" fill="#cbd5e1">${list.length ? `今天挑了 ${list.length} 条，先看这些` : '今天没挑到东西'}</text>`)
  if (fallback) {
    out.push(`<rect x="${X}" y="174" width="150" height="26" rx="13" fill="#f59e0b" fill-opacity="0.2"/>`)
    out.push(`<text x="${X + 12}" y="192" font-family="'Microsoft YaHei',sans-serif" font-size="13" fill="#fbbf24">无模型判断 · 兜底版</text>`)
  }

  // 卡片
  list.forEach((it, i) => {
    const y = TOP + i * (CARD_H + GAP)
    out.push(`<g transform="translate(${X},${y})">`)
    out.push(`<rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" rx="18" fill="url(#card)" stroke="#ffffff" stroke-opacity="0.12"/>`)
    // 序号（大数字，具象化"第几条"）
    out.push(`<circle cx="52" cy="52" r="30" fill="url(#accent)" fill-opacity="0.9"/>`)
    out.push(`<text x="52" y="62" text-anchor="middle" font-family="'Microsoft YaHei',sans-serif" font-size="28" font-weight="700" fill="#0f172a">${i + 1}</text>`)
    // 标题
    out.push(`<text x="100" y="42" font-family="'Microsoft YaHei','PingFang SC',sans-serif" font-size="22" font-weight="700" fill="#f8fafc">${esc(clip(it.title, 34))}</text>`)
    // UP + 频道
    const upLine = [it.up ? `UP ${it.up}` : '', it.channel].filter(Boolean).join(' · ')
    if (upLine) out.push(`<text x="100" y="70" font-family="'Microsoft YaHei',sans-serif" font-size="14" fill="#94a3b8">${esc(clip(upLine, 40))}</text>`)
    // 数据小标签
    let bx = 100
    for (const b of statBadges(it.stats)) {
      const label = `${b.label} ${b.value}`
      const w = label.length * 12 + 20
      out.push(`<rect x="${bx}" y="86" width="${w}" height="26" rx="7" fill="${b.color}" fill-opacity="0.16"/>`)
      out.push(`<text x="${bx + 10}" y="104" font-family="'Microsoft YaHei',sans-serif" font-size="13" fill="${b.color}">${esc(label)}</text>`)
      bx += w + 8
      if (bx > CARD_W - 120) break
    }
    // 一句话（高亮，斜体感用颜色区分）
    if (it.one) {
      const one = String(it.one).replace(/\*\*/g, '')
      out.push(`<text x="24" y="140" font-family="'Microsoft YaHei',sans-serif" font-size="15" fill="#e2e8f0">${esc(clip('" ' + one, 46))}</text>`)
    }
    // 右下角 ac 号链接提示
    out.push(`<text x="${CARD_W - 20}" y="152" text-anchor="end" font-family="monospace" font-size="12" fill="#64748b">ac${it.ac}</text>`)
    out.push(`</g>`)
  })

  // 底部
  out.push(`<text x="${X}" y="${H - 16}" font-family="'Microsoft YaHei',sans-serif" font-size="12" fill="#64748b">${esc(brand)} · 每天替你看一眼 A站 · 图为数据摘要，非视频画面</text>`)
  out.push(`</svg>`)
  return { svg: out.join('\n'), width: W, height: H, count: list.length }
}
