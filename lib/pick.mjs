/**
 * lib/pick.mjs —— 从一堆候选里挑出「值得占用你一次注意力」的那几条
 * ============================================================================
 * 这一层是**确定性**的：同样的候选、同样的设置，永远挑出同样的东西。
 * 真正需要判断力的部分（这条到底值不值得看）留给那一轮的模型 ——
 * 但模型看到的是这里已经筛过、打过分的候选，不是全站原始流。
 *
 * 打分口径（都能在设置里调）：
 *   · 互动率 = (赞 + 蕉 + 弹幕 + 评论) / 播放      ← 小 UP 的高互动比大 UP 的播放量更有意思
 *   · 时长   ← 太长的不适合「刷一眼」，太短的没内容
 *   · 新鲜度 ← 越新越好（榜单本来就是新的，搜索则不然）
 *   · 关键词命中 ← 你自己填的关注词
 *   · 排除词 / 重复 ← 直接扔掉，不参与打分
 * ============================================================================
 */
import { readSeen, dayKey } from './store.mjs'

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** 内置的几组关注词：使用者不填时用这些，别让它无从下手 */
export const DEFAULT_KEYWORDS = [
  '动画', '手书', '鬼畜', 'MMD', '虚拟偶像', '游戏', '科技', '搞笑',
]

/** 标题/简介/标签里出现这些词 ⇒ 整条跳过（默认就能挡掉最常见的一类噪音） */
const HARD_NOISE = ['带货', '广告', '抽奖', '代打', '代肝', '搬运工']

export function hits(text, words) {
  const t = String(text || '').toLowerCase()
  return words.filter((w) => {
    const k = String(w || '').trim().toLowerCase()
    return k && t.includes(k)
  })
}

/**
 * 互动率：0–1 之间。播放很低时用 +20 平滑，避免「1 播放 1 赞 = 100%」这种假高分。
 *
 * ⚠️ 返回 null 表示**这条根本没给赞/蕉**（搜索结果就是如此）。
 *    以前这里把 null 当成 0，等于给所有搜索来的候选判了「互动率 0 分」——
 *    结果是搜索永远打不过榜单，等于白搜（2026-12-08 实测发现并修掉）。
 */
export function engagement(v) {
  if (v?.hasEngagement === false) return null
  const play = Math.max(0, num(v.view))
  const act = num(v.like) + num(v.banana) + num(v.danmaku) + num(v.comment)
  if (!play && !act) return null
  return act / (play + 20)
}

/** 单条打分：返回 { score, why: [] }，why 是给日报用的人话理由 */
export function scoreOf(v, { keywords = [], now = Date.now() } = {}) {
  const why = []
  let score = 0

  // ① 互动率（权重最大：A站 的播放量小，互动率反而更能说明「这条戳到人了」）
  const e = engagement(v)
  if (e !== null) {
    score += Math.min(1, e) * 45
    if (e >= 0.05) why.push(`互动率高（${(e * 100).toFixed(1)}%，${num(v.like)} 赞 / ${num(v.comment)} 评论 / ${num(v.banana)} 蕉）`)
  } else {
    // 没给赞/蕉的数据 ⇒ 这一项不打分也不扣分，改用评论数当弱信号
    score += Math.min(20, num(v.comment) * 0.6)
    if (num(v.comment) >= 20) why.push(`评论 ${num(v.comment)} 条（这条没给赞/蕉数据，只能按评论看）`)
  }

  // ② 绝对量：评论和弹幕是「有人在聊」的证据
  const chat = num(v.comment) + num(v.danmaku)
  if (chat >= 100) { score += 12; why.push(`讨论多（${num(v.comment)} 评论 / ${num(v.danmaku)} 弹幕）`) }
  else if (chat >= 30) { score += 6 }

  // ③ 时长：1–20 分钟最合适「刷一眼」
  const sec = num(v.durationSec)
  if (sec >= 60 && sec <= 1200) score += 10
  else if (sec > 3600) { score -= 12; why.push(`很长（${Math.round(sec / 60)} 分钟），要专门留时间`) }
  else if (sec > 0 && sec < 20) { score -= 15; why.push('很短，基本是片段') }

  // ④ 新鲜度：三天内加分，超过一个月明显减分
  const at = num(v.createdAt)
  if (at > 0) {
    const days = (now - at) / 86400000
    if (days <= 3) { score += 14; why.push('很新') }
    else if (days <= 7) score += 8
    else if (days > 30) score -= 10
  }

  // ⑤ 关键词命中
  const kw = hits([v.title, v.desc, (v.tags || []).join(' ')].join(' '), keywords)
  if (kw.length) { score += Math.min(18, kw.length * 7); why.push(`命中关注词：${kw.slice(0, 3).join('、')}`) }

  // ⑥ 简介/标签的「有信息量」程度：空简介通常意味着没什么可说的
  if ((v.desc || '').length >= 20) score += 4
  if ((v.tags || []).length >= 2) score += 3

  return { score: Math.round(score * 10) / 10, why }
}

/**
 * 过滤 + 打分 + 排序。
 *
 * ⭐ UP 多样性：A站 的榜单和搜索经常被同一个 UP 刷屏（实测综合榜里「九星之歌」
 *    一人占了好几条）。如果不管，日报会变成「今天又是他」。
 *    ⇒ 同一批候选里，**同一个 UP 的第 2、3 条会被逐级降权**（不是删掉，是压后），
 *    让不同 UP 的内容能挤进前排。降权幅度可以用设置里的 upDiversity 调。
 *
 * @returns {{ picked: object[], dropped: {ac:number,title:string,why:string}[] }}
 */
export function pick(candidates, cfg, { now = Date.now() } = {}) {
  const keywords = (cfg.keywords?.length ? cfg.keywords : DEFAULT_KEYWORDS).map(String)
  const excludes = [...HARD_NOISE, ...(cfg.excludeWords || [])].map(String).filter(Boolean)
  const seen = readSeen()[dayKey()] || {}
  // 每多一条同一个 UP 的，扣多少分（0 = 不降权）
  const penalty = Math.max(0, Math.min(num(cfg.upDiversity), 100))

  const byAc = new Map()
  const dropped = []

  for (const v of candidates) {
    if (!v || !v.ac) continue
    // 同一个 ac 号在一轮里出现两次（榜单 + 搜索）⇒ 合并，别重复占位
    if (byAc.has(v.ac)) continue
    const blob = [v.title, v.desc, (v.tags || []).join(' '), v.up].join(' ')

    const ex = hits(blob, excludes)
    if (ex.length) { dropped.push({ ac: v.ac, title: v.title, why: `含排除词：${ex.join('、')}` }); continue }
    if (seen[String(v.ac)]) { dropped.push({ ac: v.ac, title: v.title, why: '今天已经看过' }); continue }
    if (!v.title) { dropped.push({ ac: v.ac, title: '(无标题)', why: '没有标题' }); continue }

    const { score, why } = scoreOf(v, { keywords, now })
    byAc.set(v.ac, { ...v, score, why })
  }

  // ⭐ UP 降权：按「这个 UP 在本轮已经出现几次」递减
  if (penalty > 0) {
    const sorted = [...byAc.values()].sort((a, b) => b.score - a.score)
    const seenUp = new Map()
    for (const v of sorted) {
      const key = String(v.up || v.upId || '').trim()
      if (!key) continue
      const n = seenUp.get(key) || 0
      seenUp.set(key, n + 1)
      if (n > 0) {
        v.score = Math.round((v.score - penalty * n) * 10) / 10
        v.why = [...(v.why || []), `同一 UP 本轮第 ${n + 1} 条，降 ${penalty * n} 分`]
        v.upRepeat = n + 1
      }
    }
  }

  const picked = [...byAc.values()].sort((a, b) => b.score - a.score)
  return { picked, dropped }
}

/** 把一批候选压成给模型看的一行行（省 token，但该有的都在） */
export function outline(list, limit = 20) {
  return list.slice(0, limit).map((v, i) => {
    const mins = v.durationSec ? Math.max(1, Math.round(v.durationSec / 60)) : 0
    // 搜索来的没有赞/蕉 —— 别印一排 0 让模型以为「零互动」
    const stats = v.hasEngagement === false
      ? `   播放 ${v.view} · 评论 ${v.comment} · 弹幕 ${v.danmaku}（搜索不给赞/蕉数）`
      : `   播放 ${v.view} · 赞 ${v.like} · 蕉 ${v.banana} · 弹幕 ${v.danmaku} · 评论 ${v.comment}`
    // 榜单来的能说清"哪个分区榜"；搜索来的没有分区概念
    const where = v.from === 'search'
      ? '搜索'
      : (v.channel || v.parentChannel || (v.channelFrom !== undefined ? `分区榜 ${v.channelFrom}` : '榜单'))
    return [
      `${i + 1}. ac${v.ac} 《${v.title}》`,
      `   UP：${v.up || '?'}（${v.upId || '?'}）· 来源：${where}`,
      stats,
      mins ? `   时长 ${mins} 分钟` : '',
      v.tags?.length ? `   标签：${v.tags.slice(0, 6).join('、')}` : '',
      v.desc ? `   简介：${v.desc.replace(/\s+/g, ' ').slice(0, 160)}` : '',
      `   评分 ${v.score}${v.why?.length ? ' · ' + v.why.join(' · ') : ''}`,
      `   链接 ${v.url}`,
    ].filter(Boolean).join('\n')
  }).join('\n\n')
}
