/**
 * lib/acfun.mjs —— A站（AcFun）只读接口封装
 * ============================================================================
 * 全部接口都在 2026-12-07 实测过（返回 `result: 0`）：
 *
 *   榜单   GET /rest/pc-direct/rank/channel?channelId=0&rankPeriod=DAY&page=1&pageSize=10
 *          channelId=0 是综合榜；有内容的频道 id 见 CHANNELS（实测扫过 0–250）
 *          rankPeriod: DAY / THREE_DAYS / WEEK（MONTH 会报参数错，别用）
 *
 *   搜索   GET /rest/pc-direct/search/video?keyword=..&page=1&pageSize=30&sortType=1
 *          sortType 实测：1 综合 / 2 播放 / 3 弹幕 / 4 收藏 / 5 最新
 *
 *   详情   GET /rest/pc-direct/douga/info?dougaId=<ac 号>
 *          ⚠️ 不是 videoId（那是分 P 的 id）、也不是 /video/detail（404）
 *
 *   评论   GET /rest/pc-direct/comment/list?sourceId=<ac 号>&sourceType=1&page=1&pageSize=30&sortType=1&pcmode=1
 *          ⚠️ 参数名是 sourceId，不是 objectId；objectId 会回 result:21 参数错误
 *          sortType=1 按时间 / 2 按热度（实测 1 能用）
 *
 *   用户   GET /rest/pc-direct/user/userInfo?userId=<uid>
 *
 * 没有「字幕」接口 —— A站 的字幕走的是播放器内部的 WebVTT，站点没有公开的按视频取字幕
 * 的 rest 接口（2026-12-07 试过 subtitle / danmu / photo 等十来条，全 404 或参数错）。
 * 所以这个插件**不假装能读字幕**：它读标题、简介、标签、评论，以及 UP 的签名。
 * ============================================================================
 */

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36'

const ORIGIN = 'https://www.acfun.cn'

/** 实测有内容的频道（channelId → 名字）。用户想按分区刷时从这里选。 */
export const CHANNELS = {
  0: '综合榜',
  1: '动画 / 短片·手书·配音',
  60: '娱乐 / 搞笑',
  63: '文章 / 资讯',
  68: '影视 / 电影杂谈',
  69: '体育 / 搏击·健身',
  70: '科技 / 科技制造',
  123: '舞蹈·偶像 / 宅舞',
  125: '鱼塘 / 新鲜事&正能量',
  155: '剧场 / 剧场动画',
  201: '生活 / 生活日常',
}

export const RANK_PERIODS = { DAY: '日榜', THREE_DAYS: '三日榜', WEEK: '周榜' }
export const SEARCH_SORTS = { 1: '综合', 2: '播放最多', 3: '弹幕最多', 4: '收藏最多', 5: '最新发布' }

export class AcfunError extends Error {
  constructor(message, { code = 'ACFUN_ERROR', status = 0 } = {}) {
    super(message)
    this.name = 'AcfunError'
    this.code = code
    this.status = status
  }
}

/** 单次请求超时：A站 的接口偶尔会挂住不返回（实测遇到过），必须有上限 */
const DEFAULT_TIMEOUT_MS = 15_000

/**
 * 全站节流：A站 对高频请求会直接断连。
 * 这里做一个「同一时刻只发一条、两条之间至少隔 minGapMs」的闸，
 * 顺带统计这一轮发了多少次请求（日报里会写）。
 */
export function createClient({ cookie = '', minGapMs = 1200, timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {} } = {}) {
  let chain = Promise.resolve()
  let lastAt = 0
  let calls = 0
  let lastError = null

  const headers = () => {
    const h = {
      'user-agent': UA,
      referer: `${ORIGIN}/`,
      origin: ORIGIN,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9',
    }
    const c = String(cookie || '').trim()
    if (c) h.cookie = c
    return h
  }

  const once = async (url, { method = 'GET', body, timeout } = {}) => {
    const ms = Math.max(1000, Number(timeout) || timeoutMs)
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), ms)
    timer.unref?.()
    try {
      const res = await fetch(url, {
        method,
        headers: body ? { ...headers(), 'content-type': 'application/x-www-form-urlencoded' } : headers(),
        body,
        signal: ctl.signal,
      })
      const text = await res.text()
      calls += 1
      if (!res.ok) throw new AcfunError(`A站返回 HTTP ${res.status}`, { code: 'HTTP', status: res.status })
      let json
      try {
        json = JSON.parse(text)
      } catch {
        throw new AcfunError('A站返回的不是 JSON（多半是撞上了风控页或被重定向）', { code: 'NOT_JSON', status: res.status })
      }
      return json
    } catch (e) {
      if (e?.name === 'AbortError') throw new AcfunError(`请求超时（${ms} 毫秒没返回）`, { code: 'TIMEOUT' })
      if (e instanceof AcfunError) throw e
      throw new AcfunError('网络请求失败：' + String(e?.message ?? e), { code: 'NETWORK' })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 排队 + 间隔，然后发一条请求，并把 A站 的 result 码翻成人话。
   * method 只放 GET / POST；POST 走 form 编码（A站 的写接口都是 form）。
   */
  const request = (method, path, params = {}, form = null) => {
    const url = new URL(path.startsWith('http') ? path : ORIGIN + path)
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    }
    const job = chain.then(async () => {
      const wait = minGapMs - (Date.now() - lastAt)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      lastAt = Date.now()
      const json = await once(url.toString(), {
        method,
        body: form ? new URLSearchParams(form).toString() : undefined,
      })
      // A站 用 result: 0 表示成功；其它码一律当失败（但把原始码带出去，方便排查）
      if (json && typeof json.result === 'number' && json.result !== 0) {
        const err = new AcfunError(
          `A站接口拒绝：${json.error_msg || '未知原因'}（result=${json.result}）`,
          { code: 'RESULT_' + json.result },
        )
        err.result = json.result
        throw err
      }
      return json
    })
    // 失败也要把链子放掉，否则一次失败会卡死后面所有请求
    chain = job.then(
      () => {},
      (e) => {
        lastError = e
      },
    )
    return job
  }

  return {
    get: (path, params) => request('GET', path, params),
    post: (path, form, params) => request('POST', path, params, form),
    stats: () => ({ calls, lastError: lastError ? String(lastError.message ?? lastError) : '' }),
  }
}

/* ─────────────────────────── 归一化 ─────────────────────────── */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** A站 的「x.x万」→ 数字；已经给了原始字段时优先用原始字段 */
export function countOf(item, key, shownKey) {
  const raw = item?.[key]
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const shown = item?.[shownKey]
  if (typeof shown === 'string') {
    const m = /^([\d.]+)\s*(万|亿)?/.exec(shown.trim())
    if (m) {
      const base = Number(m[1])
      const mul = m[2] === '万' ? 1e4 : m[2] === '亿' ? 1e8 : 1
      if (Number.isFinite(base)) return Math.round(base * mul)
    }
  }
  return num(raw)
}

/**
 * 时长："02:21" / "1:02:21" → 秒。
 * ⚠️ 搜索结果**没有 durationMillis**，只有这个字符串（2026-12-08 实测字段表：
 *    groupId, emTitle, userImg, videoId, channelId, viewCount, commentCount, coverUrl,
 *    contentId, viewCountInfo, danmakuCountInfo, displayInfo, playDuration, userName,
 *    danmuCount, userId, id, itemType, ctime, title）。
 *    以前只读 durationMillis ⇒ 搜索结果的时长恒为 0，那一项打分（1–20 分钟）永远不触发。
 */
function parseDuration(text) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(String(text || '').trim())
  if (!m) return 0
  const h = m[1] ? Number(m[1]) : 0
  return h * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/** 榜单条目 / 搜索条目 → 统一的视频形状 */
export function normalizeVideo(item, { from = 'rank' } = {}) {
  if (!item || typeof item !== 'object') return null
  // 榜单用 dougaId / contentId；搜索用 contentId 与 id
  const ac = num(item.contentId || item.dougaId || item.id)
  if (!ac) return null
  const ms = num(item.durationMillis ?? item.duration)
  // 时长：榜单给毫秒，搜索给 "mm:ss" 字符串 —— 两条路都要认
  const durationSec = ms > 0 ? Math.round(ms / 1000) : parseDuration(item.playDuration)
  // 弹幕：榜单 danmakuCount，搜索 danmuCount
  const danmaku = item.danmakuCount !== undefined
    ? countOf(item, 'danmakuCount', 'danmakuCountShow')
    : num(item.danmuCount)
  return {
    ac,
    url: `https://www.acfun.cn/v/ac${ac}`,
    title: String(item.title || item.contentTitle || '').trim(),
    up: String(item.userName || item.user?.name || '').trim(),
    upId: num(item.userId || item.user?.id),
    channel: String(item.channel?.name || item.channelName || '').trim(),
    parentChannel: String(item.channel?.parentName || '').trim(),
    view: countOf(item, 'viewCount', 'viewCountShow'),
    // ⚠️ 搜索结果**不提供** like / banana —— 这里只能是 0，见下面 hasEngagement
    like: countOf(item, 'likeCount', 'likeCountShow'),
    banana: countOf(item, 'bananaCount', 'bananaCountShow'),
    danmaku,
    comment: countOf(item, 'commentCount', 'commentCountShow'),
    stow: countOf(item, 'stowCount', 'stowCountShow'),
    durationSec,
    createdAt: num(item.createTimeMillis || item.ctime),
    cover: String(item.coverUrl || item.videoCover || '').trim(),
    tags: (item.tagList || []).map((t) => String(t?.name ?? '').trim()).filter(Boolean),
    desc: String(item.description ?? item.contentDesc ?? item.decr ?? '').replace(/<br\s*\/?>/gi, '\n').trim(),
    /**
     * 这一条**有没有**赞/蕉这两个数。
     * 搜索结果没有 ⇒ false：打分时不能把「缺数据」当成「互动率 0」来扣分，
     * 否则搜索来的候选会被系统性地压到榜单候选下面（这是个真 bug，2026-12-08 修）。
     */
    hasEngagement: item.likeCount !== undefined || item.bananaCount !== undefined,
    from,
  }
}

/* ─────────────────────────── 具体接口 ─────────────────────────── */

/**
 * 榜单：channelId 见 CHANNELS，period 见 RANK_PERIODS。
 *
 * 🔴 实测（2026-12-07，三种周期 × 第 1/2/3 页，逐条比对过 dougaId）：
 *    · `pageSize` **不生效** —— 不管传 1 还是 20，都回 10 条
 *    · `page` **也不生效** —— 第 1、2、3 页回的是**同一批** 10 条（首尾 id 完全一致）
 *    ⇒ 榜单就是「每个频道每个周期 10 条」，翻页是假的。
 *    所以这里**不翻页**（翻了只是白花请求），并在返回里把这件事说清楚。
 *    想要更多候选：换频道、换周期，或者走搜索。
 */
export async function rank(client, { channelId = 0, period = 'DAY' } = {}) {
  const p = String(period || 'DAY').toUpperCase()
  if (!RANK_PERIODS[p]) throw new AcfunError(`rankPeriod 只支持 ${Object.keys(RANK_PERIODS).join(' / ')}`)
  const j = await client.get('/rest/pc-direct/rank/channel', {
    channelId, rankPeriod: p, page: 1, pageSize: 10,
  })
  const list = (j.rankList || []).map((x) => normalizeVideo(x, { from: 'rank' })).filter(Boolean)
  return {
    channelId,
    period: p,
    list,
    // 给调用方（和模型）一句明白话，免得它以为"只回 10 条是因为没翻页"
    capped: true,
    note: `A站 榜单每个频道每个周期固定 ${list.length} 条，page/pageSize 都不生效（实测过）`,
  }
}

/** 搜索：sortType 见 SEARCH_SORTS。搜索的 pageSize 实测生效（30 条/页）。 */
export async function search(client, { keyword, sortType = 5, page = 1, pageSize = 30 } = {}) {
  const kw = String(keyword || '').trim()
  if (!kw) throw new AcfunError('关键词不能为空')
  const j = await client.get('/rest/pc-direct/search/video', {
    keyword: kw, page, pageSize: Math.max(1, Math.min(num(pageSize) || 30, 50)), sortType,
  })
  const list = (j.videoList || []).map((x) => normalizeVideo(x, { from: 'search' })).filter(Boolean)
  return { keyword: kw, sortType, total: num(j.totalNum), list, page }
}

/** 视频详情（简介 / 分P / 互动数）。douga/info 是唯一实测可用的详情接口 */
export async function videoInfo(client, ac) {
  const id = num(ac)
  if (!id) throw new AcfunError('需要 ac 号（形如 49055252）')
  const j = await client.get('/rest/pc-direct/douga/info', { dougaId: id })
  const base = normalizeVideo(j, { from: 'detail' }) || { ac: id, url: `https://www.acfun.cn/v/ac${id}` }
  const parts = (j.videoList || []).map((v) => ({
    id: num(v.id),
    title: String(v.title || ''),
    durationSec: Math.round(num(v.durationMillis) / 1000),
    danmaku: num(v.danmakuCount),
  }))
  return {
    ...base,
    up: base.up || String(j.user?.name || ''),
    upId: base.upId || num(j.user?.id),
    upSignature: String(j.user?.signature || ''),
    upFans: num(j.user?.fanCountValue) || null,
    parts,
    // 详情接口里没有 tags 时退回列表里的 tagList
    tags: base.tags.length ? base.tags : (j.tagList || []).map((t) => String(t?.name ?? '')).filter(Boolean),
  }
}

/** 评论：sortType=1 按时间、2 按热度。⚠️ 实测 pageSize 不生效，一页固定回 50 条。 */
export async function comments(client, { ac, page = 1, pageSize = 50, sortType = 1 } = {}) {
  const id = num(ac)
  if (!id) throw new AcfunError('需要 ac 号（形如 49055252）')
  const j = await client.get('/rest/pc-direct/comment/list', {
    sourceId: id, sourceType: 1, page, pageSize: 50, sortType, pcmode: 1,
  })
  const all = (j.rootComments || []).map((c) => ({
    id: num(c.commentId),
    user: String(c.userName || ''),
    text: String(c.content || '')
      .replace(/<br\s*\/?>/gi, '\n')
      // A站 的表情是 [emot=acfun,2797/] 这种内嵌标记，留着只会占字数
      .replace(/\[emot=[^\]]*\]/g, '')
      .trim(),
    like: num(c.likeCount),
    replies: num(c.subCommentCount),
    at: num(c.timestamp || c.postDate),
    ip: String(c.ipLocation || ''),
  })).filter((c) => c.text)
  return {
    ac: id,
    total: num(j.commentCount),
    page,
    // 表情被清掉之后可能剩空串，已经 filter 过；这里再按调用方要的条数截断
    list: all.slice(0, Math.max(1, Math.min(num(pageSize) || 50, 50))),
    fetched: all.length,
  }
}

/**
 * UP 主信息。
 * ⚠️ 实测 userInfo 的 profile 里**没有粉丝数**（只有 contentCount / following / likeCount），
 *    粉丝数只有榜单条目里带（user.fanCountValue）—— 所以这里把能拿到的都给出去，
 *    拿不到的字段就是 null，不编一个 0 出来冒充。
 */
export async function userInfo(client, userId) {
  const id = num(userId)
  if (!id) throw new AcfunError('需要 userId')
  const j = await client.get('/rest/pc-direct/user/userInfo', { userId: id })
  const p = j.profile || {}
  return {
    id: num(p.userId) || id,
    name: String(p.name || ''),
    signature: String(p.signature || ''),
    verified: String(p.verifiedText || '').trim(),
    contentCount: num(p.contentCount),
    following: num(p.following),
    likeCount: num(p.likeCount),
    ip: String(p.ipLocation || ''),
    comeFrom: String(p.comeFrom || ''),
    gender: num(p.gender),
    // 这几个接口里没有 —— 明确给 null，别拿 0 糊弄
    fans: null,
    registerTime: num(p.registerTime) || null,
  }
}

/* ─────────────────────────── 发评论（需要登录） ─────────────────────────── */

/**
 * 给一批候选补上真实互动数（赞 / 蕉 / 弹幕）。
 *
 * 🔴 为什么必须有这一步（2026-12-08 实测发现的结构性偏差）：
 *    搜索接口**不返回 likeCount / bananaCount**，只有 viewCount / commentCount / danmuCount。
 *    而打分里「互动率」是最重的一项（最多 45 分）—— 榜单候选拿得到，搜索候选永远拿不到。
 *    实测后果：188 条候选里，前 7 名**全是榜单来的**，搜索来的 180 条最高才 43 分，
 *    等于「你填的关键词根本不起作用」。
 *
 * 做法：只给**初排后靠前的那几条**补（详情接口 `douga/info` 有全套互动数），
 *      补完重新打分。数量可控（默认 12 条 ≈ 15 秒），不会把一轮拖垮。
 */
export async function enrich(client, list, { limit = 12, onNote = () => {} } = {}) {
  const targets = list.filter((v) => v.hasEngagement === false).slice(0, Math.max(0, limit))
  if (!targets.length) return { enriched: 0, failed: 0 }
  let enriched = 0
  let failed = 0
  for (const v of targets) {
    try {
      const d = await videoInfo(client, v.ac)
      if (d.hasEngagement !== false) {
        v.like = d.like
        v.banana = d.banana
        v.danmaku = d.danmaku || v.danmaku
        v.stow = d.stow || v.stow
        v.comment = d.comment || v.comment
        v.hasEngagement = true
        // 详情还顺手给了标签/简介/分区 —— 有就用上，别浪费这次请求
        if (!v.tags?.length && d.tags?.length) v.tags = d.tags
        if (!v.desc && d.desc) v.desc = d.desc
        if (!v.parentChannel && d.parentChannel) v.parentChannel = d.parentChannel
        if (!v.channel && d.channel) v.channel = d.channel
        enriched += 1
      } else {
        failed += 1
      }
    } catch {
      // 补不到就保持原样（hasEngagement 仍是 false，打分时按「没数据」处理，不扣分）
      failed += 1
    }
  }
  if (enriched) onNote(`给 ${enriched} 条搜索候选补了真实互动数（详情接口）`)
  if (failed) onNote(`有 ${failed} 条没补到互动数，按「没数据」处理（不扣分）`)
  return { enriched, failed }
}

/**
 * 发一条评论（顶层，或回复某条评论）。
 *
 * ⚠️ 诚实说明：这条路径**没有在本机实测成功过** —— 发评论需要登录态，
 *    而开发时手上没有 A站 账号。未登录时接口稳定返回
 *    `HTTP 401 {"result":-401,"error_msg":"user not login"}`，
 *    说明接口存在、路径正确（/rest/pc-direct/comment/add，form 编码）。
 *    真能发出去与否，要靠使用者登录后自己试一次；插件不会假装成功。
 */
export async function postComment(client, { ac, text, replyToId = 0 }) {
  const id = num(ac)
  const body = String(text || '').trim()
  if (!id) throw new AcfunError('需要 ac 号')
  if (!body) throw new AcfunError('评论内容不能为空')
  if (body.length > 500) throw new AcfunError('评论超过 500 字（A站 上限），先缩短')
  const form = {
    objectId: String(id),
    objectType: '2',
    sourceType: '1',
    content: body,
  }
  if (num(replyToId)) {
    form.replyId = String(num(replyToId))
    form.parentId = String(num(replyToId))
  }
  const j = await client.post('/rest/pc-direct/comment/add', form)
  return {
    ok: true,
    commentId: num(j.commentId),
    raw: j,
  }
}

/** 发评论之后复核：按时间排序翻最新一页，看那条评论在不在（「没查到」≠「没发出去」） */
export async function verifyComment(client, { ac, text }) {
  const want = String(text || '').trim().slice(0, 40)
  if (!want) return { found: false, checked: 0, note: '没有可比对的正文' }
  const r = await comments(client, { ac, page: 1, pageSize: 50, sortType: 1 })
  const hit = r.list.find((c) => c.text.slice(0, 40) === want)
  return {
    found: Boolean(hit),
    checked: r.list.length,
    commentId: hit?.id ?? 0,
    note: hit ? '' : '最近一页里没看到它 —— 可能是还在审核，也可能是没发出去；别断言失败',
  }
}
