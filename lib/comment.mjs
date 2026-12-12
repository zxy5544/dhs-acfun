/**
 * lib/comment.mjs —— 发评论的闸门（v0.3.0）
 * ============================================================================
 * 🔴 为什么单独一个文件：
 *   这是整个插件里**唯一会拿使用者的账号、在别人视频底下留下字**的地方。
 *   别的功能最坏结果是"日报写得不好"；这个最坏结果是"用他的号刷屏"。
 *   所以它不跟抓取逻辑混在一起，闸门和真正的发送分开写、分开测。
 *
 * 七道闸，**按顺序全过才发**（fail-closed：任何一项说不清就不发）：
 *   1. 总开关 `autoComment` 必须是开着的（默认关）
 *   2. 必须登录（cookie 里得有 acPass_ticket / acPasstoken）—— 没登录一定发不出去
 *   3. 必须填了 `mentionName`（@ 谁）—— 留空说明使用者没打算让它说话
 *   4. 这一轮还没发满 `commentPerRound`
 *   5. 今天还没发满 `commentPerDay`
 *   6. 这条视频**今天挑进过日报**（不许跑到没看过的视频底下乱说）
 *   7. 这条视频**从没发过**（同一个视频只许一次，跨天也算）
 *
 * 另外两条不是闸但同样写死：
 *   · 正文里必须带上使用者的昵称（@ 那一下是它存在的理由）
 *   · 字数按 `commentLength` 卡死（short ≤15 / medium ≤40 / long ≤100）
 *
 * ⚠️ 诚实说明（别在文档里含糊）：`postComment` 那条 REST 路径
 *    **没有在本机实测成功过** —— 开发时手上没有能用的登录态，
 *    未登录时接口稳定回 `HTTP 401 {"result":-401,"error_msg":"user not login"}`。
 *    这说明路径和 form 编码是对的，但"真能发出去"只能靠登录后试一次。
 *    所以：发完一定要 `verifyComment` 复核，并且**没看到就如实说"没看到"**，
 *    不许写"已发出"。
 * ============================================================================
 */
import { postedTo, commentsToday, markComment, dayKey } from './store.mjs'
import { looksLoggedIn } from './acfunqr.mjs'

/** 本地小工具：别为了一个 Number() 去引一个模块 */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

/** 三种长度档的字数上限（按 Unicode 码点算） */
export const COMMENT_LIMITS = { short: 15, medium: 40, long: 100 }

const len = (s) => [...String(s ?? '')].length

/** 把 @ 那一句拼进正文；已经带了就不重复拼 */
export function withMention(text, mentionName) {
  const body = String(text ?? '').trim()
  const name = String(mentionName ?? '').trim()
  if (!name) return body
  const at = '@' + name
  if (body.includes(at)) return body
  return `${at} ${body}`.trim()
}

/**
 * 逐条过闸。**纯判断，不发请求** —— 所以能离线把每条拒绝路径都测一遍。
 *
 * ⚠️ 第七道闸（同一个视频只许一次）这里只能查**本地台账**；
 *    线上还要再查一次（见 `checkRemoteDuplicate`），因为台账可能漏记
 *    （比如上一次是别的方式发的、或者台账写失败）。两道一起才挡得住。
 *
 * @param {object} p
 * @param {object} p.cfg        当前设置
 * @param {number} p.ac         要评论的 ac 号
 * @param {string} p.text       正文（还没拼 @）
 * @param {string[]} [p.pickedToday] 今天日报里挑过的 ac 号（字符串）
 * @param {number} [p.sentThisRound] 这一轮已经发了几条
 * @param {boolean} [p.force]   本人当场让发的（只跳过"今天挑过"这一条，别的闸照旧）
 * @param {boolean} [p.remoteAlready] 线上已经查到自己在这个视频下说过话
 * @returns {{ok:boolean, why?:string, gate?:string, text?:string, chars?:number, limit?:number}}
 */
export function checkGate({
  cfg = {},
  ac = 0,
  text = '',
  pickedToday = [],
  sentThisRound = 0,
  force = false,
  remoteAlready = false,
} = {}) {
  const id = num(ac)
  if (!id) return { ok: false, gate: 'args', why: '需要 ac 号' }

  // 1. 总开关
  if (!cfg.autoComment) {
    return {
      ok: false, gate: 'switch',
      why: '「自动评论并 @ 你」是关着的 —— 关着就不许拿使用者的号说话。要发得他自己在设置里开。',
    }
  }
  // 2. 登录
  if (!looksLoggedIn(cfg.cookie)) {
    return { ok: false, gate: 'login', why: '没有可用的 A站 登录态（缺 acPass_ticket / acPasstoken）—— 发不出去，先去设置页扫码。' }
  }
  // 3. @ 谁
  const name = String(cfg.mentionName ?? '').trim()
  if (!name) {
    return { ok: false, gate: 'mention', why: '设置里没填「要 @ 谁」—— 留空说明他没打算让它说话。' }
  }
  // 4. 这一轮的限额
  const perRound = Math.max(0, num(cfg.commentPerRound) || 0)
  if (perRound <= 0) return { ok: false, gate: 'quota-round', why: '设置里每轮最多 0 条 —— 等于不许发。' }
  if (num(sentThisRound) >= perRound) {
    return { ok: false, gate: 'quota-round', why: `这一轮已经发了 ${sentThisRound} 条（上限 ${perRound}），不再发。` }
  }
  // 5. 今天的限额
  const perDay = Math.max(0, num(cfg.commentPerDay) || 0)
  const today = commentsToday().length
  if (perDay <= 0) return { ok: false, gate: 'quota-day', why: '设置里每天最多 0 条 —— 等于不许发。' }
  if (today >= perDay) {
    return { ok: false, gate: 'quota-day', why: `今天已经发了 ${today} 条（上限 ${perDay}），不再发。` }
  }
  // 6. 只许评论今天真的挑进过日报的
  if (!force) {
    const picked = new Set((pickedToday || []).map((x) => String(x)))
    if (!picked.has(String(id))) {
      return {
        ok: false, gate: 'not-picked',
        why: `ac${id} 不在今天的日报里 —— 不许跑到没挑过的视频底下说话。`,
      }
    }
  }
  // 7. 同一个视频只许一次（本地台账 + 线上各查一遍）
  const prev = postedTo(id)
  if (prev) {
    return {
      ok: false, gate: 'duplicate',
      why: `ac${id} 在 ${prev.day} 已经评论过了（${len(prev.text)} 字）—— 同一个视频只许一次。`,
    }
  }
  if (remoteAlready) {
    return {
      ok: false, gate: 'duplicate-remote',
      why: `线上查到这个视频下面已经有我的评论了 —— 同一个视频只许一次（本地台账没记上，但线上有）。`,
    }
  }

  // 正文：拼 @、卡字数
  const merged = withMention(text, name)
  const limit = COMMENT_LIMITS[String(cfg.commentLength || 'medium')] ?? COMMENT_LIMITS.medium
  const chars = len(merged)
  if (!String(text ?? '').trim()) {
    return { ok: false, gate: 'empty', why: '评论正文是空的。' }
  }
  if (chars > limit) {
    return {
      ok: false, gate: 'too-long',
      why: `正文 ${chars} 字，超过「${cfg.commentLength || 'medium'}」档的上限 ${limit} 字 —— 先缩短。`,
      chars, limit,
    }
  }
  // A站 自己的硬上限是 500，这里再兜一次（配置被改坏时不至于被接口打回来）
  if (chars > 500) return { ok: false, gate: 'too-long', why: 'A站 上限 500 字。', chars, limit }

  return { ok: true, text: merged, chars, limit, gate: 'pass' }
}

/**
 * 线上查重：这个视频下面有没有**我自己**发过的评论。
 *
 * 🔴 为什么本地台账不够（2026-12-12 真实踩到）：
 *    测试时我先直接调 `postComment` 发了一条（没经过 sendComment ⇒ 没进台账），
 *    然后走正常链路再发 —— 第七道闸只查本地台账，**没挡住，又发出去一条**。
 *    台账是"我以为我发过什么"，线上才是"我到底说过什么"。
 *    所以发之前必须问一次线上：拿我的昵称去比对。
 *
 * @param {object} p
 * @param {(ac:number)=>Promise<{list:object[]}>} p.fetchComments  取评论（注入，方便测）
 * @param {number} p.ac
 * @param {string} p.me   我的昵称（从 cookie 的 ac_username 解出来，或者登录时拿到的）
 * @returns {Promise<{known:boolean, found:boolean, why?:string}>}
 *   known=false 表示**没查成**（网络错/没昵称），调用方要如实说出来，不能当成"没有"。
 */
export async function checkRemoteDuplicate({ fetchComments, ac, me } = {}) {
  const name = String(me ?? '').trim()
  if (!name) return { known: false, found: false, why: '不知道自己的昵称，没法在线上查重' }
  if (!num(ac)) return { known: false, found: false, why: '没有 ac 号' }
  if (typeof fetchComments !== 'function') {
    return { known: false, found: false, why: '没有可用的取评论函数' }
  }
  try {
    const r = await fetchComments(num(ac))
    const list = Array.isArray(r?.list) ? r.list : []
    const hit = list.find((c) => String(c?.user ?? '').trim() === name)
    return { known: true, found: Boolean(hit), commentId: hit?.id ?? 0, text: hit?.text ?? '' }
  } catch (e) {
    return { known: false, found: false, why: String(e?.message ?? e) }
  }
}

/**
 * 从 cookie 里抠出自己的昵称（A站 登录后 cookie 里有 `ac_username`，URL 编码）。
 * 解不出来就返回空串 —— 调用方要能接受"不知道"，而不是瞎猜一个。
 */
export function myNameFromCookie(cookie) {
  const m = /(?:^|;\s*)ac_username=([^;]+)/.exec(String(cookie ?? ''))
  if (!m) return ''
  try { return decodeURIComponent(m[1]).trim() } catch { return String(m[1]).trim() }
}

/**
 * 过闸 + 真发 + 复核 + 记账。
 *
 * @param {object} p
 * @param {object} p.client   createClient() 的实例（要带 cookie）
 * @param {object} p.cfg
 * @param {number} p.ac
 * @param {string} p.text
 * @param {string[]} [p.pickedToday]
 * @param {number} [p.sentThisRound]
 * @param {boolean} [p.force]
 * @param {(ac:number,text:string)=>Promise<object>} p.send    真正的发送函数（注入，方便测）
 * @param {(ac:number,text:string)=>Promise<object>} [p.verify] 复核函数
 * @param {()=>Promise<{known:boolean,found:boolean,why?:string}>} [p.checkRemote] 线上查重
 */
export async function sendComment({
  client, cfg = {}, ac, text, pickedToday = [], sentThisRound = 0, force = false,
  send, verify, checkRemote,
} = {}) {
  // 线上查重先做（本地台账那一道在 checkGate 里）
  let remoteAlready = false
  let remoteNote = ''
  if (typeof checkRemote === 'function') {
    const rc = await checkRemote()
    if (rc?.known) {
      remoteAlready = Boolean(rc.found)
    } else {
      // 查不成要说出来，但**不拦**（网络抖动不该让整轮发不出去）；交给下面记账
      remoteNote = `线上查重没做成：${rc?.why || '未知原因'} —— 只靠本地台账`
    }
  }

  const gate = checkGate({ cfg, ac, text, pickedToday, sentThisRound, force, remoteAlready })
  if (!gate.ok) {
    // 被闸挡掉也记一笔（state=blocked），这样设置页能看见"它想发但被拦了"
    markComment({ ac, text: String(text ?? ''), state: 'blocked', why: `${gate.gate}: ${gate.why}` })
    return { ok: false, sent: false, ...gate }
  }

  let posted
  try {
    posted = await send(ac, gate.text)
  } catch (e) {
    const why = String(e?.message ?? e)
    markComment({ ac, text: gate.text, state: 'failed', why })
    return { ok: false, sent: false, gate: 'send', why: `发的时候出错了：${why}`, text: gate.text }
  }

  // 发出去了要复核 —— 「没查到」≠「没发出去」，别断言成功也别断言失败
  let check = null
  if (typeof verify === 'function') {
    try { check = await verify(ac, gate.text) } catch (e) { check = { found: false, note: String(e?.message ?? e) } }
  }

  const state = 'posted'
  markComment({ ac, text: gate.text, state, why: check?.note || '' })

  return {
    ok: true,
    sent: true,
    ac: num(ac),
    text: gate.text,
    chars: gate.chars,
    commentId: posted?.commentId || 0,
    verified: check ? Boolean(check.found) : null,
    remoteCheck: remoteNote || '',
    note: check
      ? (check.found
        ? '评论列表里已经能看到它了。'
        : '发出去了，但最近一页评论里没看到它 —— 可能还在审核。**别写"已确认发出去"**。')
      : '没做复核。',
  }
}

/** 今天还能发几条（设置页显示用） */
export function commentBudget(cfg = {}) {
  const perDay = Math.max(0, num(cfg.commentPerDay) || 0)
  const used = commentsToday().length
  return { perDay, used, left: Math.max(0, perDay - used), day: dayKey() }
}
