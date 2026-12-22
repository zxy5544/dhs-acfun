/**
 * lib/growth-auto.mjs —— 让成长"事实上成立"（v0.4.3）
 * ============================================================================
 * 🔴 为什么要这个（2026-12-22 看真实数据发现的硬伤）：
 *    成长机制从 v0.2 就写在章程和提示词里（表态→撞上→落差→改写→回顾），
 *    但**它完全依赖 headless 模型在每轮里调 acfun_claim_add**。
 *    实测：模型连续十几天因 `ACCOUNT_QUOTA` 跑挂（code=1），
 *    `growth.json` **从来没被创建过一次** —— 账本从头到尾是空的。
 *    章程写得再漂亮，事实没跑起来，等于没有。
 *
 * 这一层让成长**脱离模型也能运转**：用宿主自己的确定性数据
 * （历史日报里反复出现的 UP）来"表态 + 检验"，走的是同一套账本和状态机。
 *
 * 两条诚实红线：
 *   1. **不自己记自己验来造假立场**：bootstrap 只用"前半段"的历史下判断，
 *      用"后半段"检验 —— 真有后来的数据才验，没有就不验，绝不自封 solid。
 *   2. **自举只检验 1 次**（held），不直接固化。固化要靠后续每轮真的又撞上
 *      （advance）攒够 2 次才成立 —— 和模型走的是同一条规则，不搞特殊。
 * ============================================================================
 */

import { parseReportItems } from './recap.mjs'
import { addClaim, checkClaim, readGrowth } from './growth.mjs'

/** 从判断文本里抠出 UP 名（格式为 `UP「xxx」...`） */
export function upOfClaim(text) {
  const m = /^UP「(.+?)」/.exec(String(text ?? ''))
  return m ? m[1] : ''
}

/** 一条判断的关键信息：是关于哪个 UP 的、现在什么状态 */
export function claimTargets() {
  const g = readGrowth()
  return g.claims
    .filter((c) => c.state === 'guess' || c.state === 'held')
    .map((c) => ({ id: c.id, up: upOfClaim(c.text), state: c.state, held: c.held || 0 }))
    .filter((c) => c.up)
}

/**
 * 把"按日期分好的日报条目"变成可下判断的材料。
 *
 * @param {Array<{day:string,items:Array}>} byDay
 * @returns {{claims:Array, earlyDays:string[], lateDays:string[], why?:string}}
 */
export function analyzeUpPattern(byDay) {
  const days = [...(Array.isArray(byDay) ? byDay : [])]
    .filter((d) => d && Array.isArray(d.items))
    .sort((a, b) => String(a.day).localeCompare(String(b.day)))
  if (days.length < 2) return { claims: [], earlyDays: [], lateDays: [], why: '至少需要 2 天有日报才能检验判断' }

  /**
   * 不用死板对半分：每天只挑 2–3 条、UP 又分散，前半天常常凑不出"出现≥2次"的常客
   * （实测 12-08 那天就没有）。改成：
   *   早段 = 除最后一天外的全部历史（用来下判断）
   *   检验段 = 最后一天（用来验证判断）
   * 这样只要有 2 天数据就能开始，且判断永远只用"过去"、检验永远用"后来"，
   * 不违反"没被检验的判断不算数"这条铁律。
   */
  const early = days.slice(0, -1)
  const late = days.slice(-1)

  const tally = new Map()
  for (const d of early) for (const it of d.items) {
    const up = String(it?.up || '').trim()
    if (up) tally.set(up, (tally.get(up) || 0) + 1)
  }
  // 早段出现过就算候选（>=1）；检验段又出现 ⇒ held，没出现 ⇒ broken
  const claims = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .slice(0, 6)
    .map(([up, n]) => {
      const later = late.filter((d) => d.items.some((it) => String(it?.up || '').trim() === up))
      return {
        up,
        earlyCount: n,
        heldLater: later.length > 0,
        laterDays: later.map((d) => d.day),
      }
    })
  return { claims, earlyDays: early.map((d) => d.day), lateDays: late.map((d) => d.day) }
}

/**
 * 账本冷启动：从历史日报里提取判断，用后半段数据检验一次。
 * 只在账本**还没有这种 UP 判断**时做，避免重复下同一条。
 *
 * @param {Array<{day:string,items:Array}>} byDay
 * @returns {{created:number, checked:number, held:number, broken:number, why?:string}}
 */
export function bootstrapGrowth(byDay) {
  const existing = new Set(claimTargets().map((c) => c.up))
  const a = analyzeUpPattern(byDay)
  if (a.why) return { created: 0, checked: 0, held: 0, broken: 0, why: a.why }
  let created = 0, checked = 0, held = 0, broken = 0
  for (const c of a.claims) {
    if (existing.has(c.up)) continue
    // 文案要诚实：前段只出现 1 次就别说"常客"，也别断言"后面一定还会出现"
    // —— 那会被大量的"再没出现"打脸，账本虽然活了但全是乱下的判断。
    const text = c.earlyCount >= 2
      ? `UP「${c.up}」是常客（此前出现 ${c.earlyCount} 次），后面大概率还会再出现`
      : `UP「${c.up}」之前出现过 ${c.earlyCount} 次，后面可能还会再出现`
    const basis = `从 ${a.earlyDays[0]} 到 ${a.earlyDays[a.earlyDays.length - 1]} 的日报里统计到 ${c.earlyCount} 次`
    const add = addClaim({ text, basis })
    if (!add.ok) continue
    created += 1
    // 用后半段检验：真有后来的数据才验
    const r = checkClaim({
      id: add.id,
      held: c.heldLater,
      note: c.heldLater
        ? `${c.laterDays.join('、')} 又出现了（${c.laterDays.length} 天）—— 站住一次`
        : `后半段 ${a.lateDays.length} 天里没再出现 —— 被打脸一次`,
    })
    if (r.ok) { checked += 1; if (c.heldLater) held += 1; else broken += 1 }
  }
  return { created, checked, held, broken, earlyDays: a.earlyDays, lateDays: a.lateDays }
}

/**
 * 每轮增量检验：拿今天的 UP 集合，去撞已有判断。
 * 今天出现了 → held+1（攒够 2 次会固化）；没出现 → 不动
 * （**不能**因为某一天没挑到就说判断错了 —— 日报本来就挑不完）。
 *
 * @param {string[]} todayUps 今天的日报里出现的 UP
 * @returns {{checked:number, solid:number, held:number, notes:string[]}}
 */
export function advanceGrowth(todayUps) {
  const set = new Set((Array.isArray(todayUps) ? todayUps : []).map((x) => String(x || '').trim()).filter(Boolean))
  const notes = []
  let checked = 0, solid = 0, held = 0
  for (const t of claimTargets()) {
    if (!set.has(t.up)) continue
    // 今天又撞上了 —— 检验一次
    const r = checkClaim({
      id: t.id,
      held: true,
      note: `今天的日报里又出现了「${t.up}」—— 再站住一次`,
    })
    if (!r.ok) continue
    checked += 1
    if (r.state === 'solid') solid += 1
    else held += 1
    notes.push(`${r.text} → ${r.state}`)
  }
  return { checked, solid, held, notes }
}
