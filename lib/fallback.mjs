/**
 * lib/fallback.mjs —— 兜底日报（v0.4.1）
 * ============================================================================
 * 🔴 为什么要有它（2026-12-21 看真实日志发现的痛点）：
 *    值班轮用 headless 模型写日报，但模型会失败（实测连续 12 天 `code=1`，
 *    DeepSeek 账号 `ACCOUNT_QUOTA: Insufficient Balance`）。
 *    失败时原来的处理只写一句「这一轮没写报告」—— 用户打开日报，
 *    看到的是空的，等于这一天白刷了。
 *
 *    可是：**宿主在起模型之前，已经把候选抓回来、打过分了**。
 *    这些数据是好的，只是没有模型来挑。兜底日报就用这份数据，
 *    按确定性口径挑出前 N 条，写一份「无模型版」日报 ——
 *    不编、不猜、不替它下判断，只把"已经看到的"如实列出来。
 *
 * 三条写死的规矩：
 *   1. **只用宿主已抓到的数据**：不额外抓站、不调模型、不花钱。
 *   2. **如实标明是兜底**：日报顶部写清"模型没跑成，这是自动挑的"，
 *      绝不伪装成模型认真看过的版本。
 *   3. **不编理由**：`why` 是 pick() 打的分（互动率/新鲜度/关注词），
 *      不是"我看到的"那种判断；没有评论/弹幕就说没看。
 * ============================================================================
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
const pad = (n) => String(n).padStart(2, '0')

/** 毫秒时间戳 → 本地日期（用传入的 now，方便测） */
export function dayOf(ts, now = new Date()) {
  const d = ts > 0 ? new Date(ts) : now
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 一条候选 → 日报段落标题（沿用 `### ac<号>`，这样 countPickedToday 能数到） */
export function fallbackItem(v) {
  const mins = num(v.durationSec) ? Math.max(1, Math.round(num(v.durationSec) / 60)) : 0
  const stats = v.hasEngagement === false
    ? `播放 ${num(v.view)} · 评论 ${num(v.comment)} · 弹幕 ${num(v.danmaku)}（搜索没给赞/蕉）`
    : `播放 ${num(v.view)} · 赞 ${num(v.like)} · 蕉 ${num(v.banana)} · 弹幕 ${num(v.danmaku)} · 评论 ${num(v.comment)}`
  const why = Array.isArray(v.why) && v.why.length ? v.why.join('；') : '（没有评分理由）'
  return [
    `### ac${num(v.ac)}`,
    '',
    `**${String(v.title || '(无标题)').replace(/^《(.+)》$/, '$1')}**${v.up ? ` — UP：${v.up}` : ''}`,
    '',
    `- 数据：${stats}${mins ? ` · ${mins} 分钟` : ''}`,
    `- 为什么入选：${why}`,
    `- 我看到的范围：只看了标题、简介、标签和互动数据 —— 没读评论、没看弹幕（模型没跑成）`,
    `- 来源：${v.from === 'search' ? '关键词搜索' : '榜单'}`,
    '',
  ].join('\n')
}

/**
 * 把宿主抓到的候选写成一份兜底日报。
 *
 * @param {object} p
 * @param {string} p.day        今天日期 YYYY-MM-DD
 * @param {Array}  p.candidates 已打分的候选（pick() 的 picked）
 * @param {number} p.limit      最多写几条
 * @param {number} p.code       子进程的退出码（如实写出来）
 * @param {string[]} p.notes    抓数说明
 * @param {number} p.dropped    被筛掉几条
 * @param {number} p.calls      请求 A站 几次
 * @returns {string} markdown
 */
export function renderFallbackReport({ day, candidates = [], limit = 3, code = 1, manual = false, notes = [], dropped = 0, calls = 0 } = {}) {
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((v) => v && num(v.ac))
    .slice(0, Math.max(1, Math.min(num(limit) || 3, 10)))

  const L = [
    `# ${day} · A站日报`,
    '',
    manual
      ? '> ⚠️ **这是手动生成的兜底版日报（没调模型）。**'
      : `> ⚠️ **这一轮的模型没跑成，下面是自动挑的兜底版。**`,
    manual
      ? '> 你自己触发了 acfun_fallback —— 下面按互动率/新鲜度/关注词直接排了候选，没有模型判断。'
      : `> 原因：值班那一轮以 code=${code} 退出（多半是模型/余额问题，不是没抓到数据）。`
        + '这份日报没有模型判断，只有按互动率/新鲜度/关注词排出来的候选。',
    '',
  ]
  if (!list.length) {
    L.push('这一轮也没抓到候选 —— 不是模型的问题，是 A站 那边没取到东西。')
    L.push('')
    if (notes.length) L.push('取数说明：' + notes.join('；'))
    return L.join('\n') + '\n'
  }

  L.push(`今天先给你看这 ${list.length} 条（按确定性口径排的，没读评论/弹幕）：`)
  L.push('')
  for (const v of list) L.push(fallbackItem(v))

  L.push('---')
  L.push('')
  L.push(`兜底版说明：${calls ? `${calls} 次请求、` : ''}`
    + `${dropped ? `筛掉 ${dropped} 条、` : ''}候选按分数排了序。`
    + '**这些只是"数据上值得看"，不是"我看过觉得好"** —— 想看判断版，等模型恢复后重跑。')
  L.push('')
  return L.join('\n')
}
