/**
 * dsh-acfun-scroll —— 刷A站（AcFun）宿主半端
 * ============================================================================
 * 一句话：**每天替你在 A站 刷一轮，挑出值得的写成日报，特别值得的 @ 你。**
 *
 * 三块：
 *   1. **工具**：acfun_rank / acfun_search / acfun_video / acfun_comments / acfun_user
 *      / acfun_pick / acfun_duty_report / acfun_duty_seen / acfun_run / acfun_status / acfun_config
 *   2. **定时器**：在设置里开的窗口里，到点自己起一轮
 *   3. **设置页**：`/api/acfun-duty/*` 路由 + 设置里的「刷A站」那一栏（client.js）
 *
 * 一轮怎么跑：起一个 `dsh --profile <p> <提示词>`，把 prompts/duty.md（章程）
 * 和**宿主已经筛过、打过分的候选清单**一起交给它 —— 模型只做判断，不重复抓站。
 *
 * ⚠️ 工具定义**直接注册原始 JSON Schema**，不用 `@deepseek-ai/dsh-tools` 的 defineTool：
 *    那个包在桌面版 profile 里是 optional peer（autoInstallPeers: false）⇒ 可能根本不在，
 *    裸 import 会让整条插件不激活。register() 收的就是原始 JSON Schema，不需要它。
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, appendFileSync,
  openSync, closeSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import {
  createClient, rank, rankMany, search, videoInfo, comments, userInfo, enrich,
  postComment, verifyComment, danmakuList,
  CHANNELS, RANK_PERIODS, SEARCH_SORTS,
} from './lib/acfun.mjs'
import { pick, outline, DEFAULT_KEYWORDS } from './lib/pick.mjs'
import { createQrLogin, looksLoggedIn } from './lib/acfunqr.mjs'
import { inspectVideoPage, browserAvailable, renderSvgToPng } from './lib/browser.mjs'
import { summarizePulse } from './lib/pulse.mjs'
import { parseReportItems, summarizeItems, renderRecap } from './lib/recap.mjs'
import { renderFallbackReport } from './lib/fallback.mjs'
import { renderPosterSvg, itemsFromReport } from './lib/poster.mjs'
import { bootstrapGrowth, advanceGrowth, analyzeUpPattern, claimTargets } from './lib/growth-auto.mjs'
import { checkGate, sendComment, commentBudget, checkRemoteDuplicate, myNameFromCookie, COMMENT_LIMITS } from './lib/comment.mjs'
import {
  growthBrief, addClaim, checkClaim, reviseClaim, compactGrowth,
  stances, readGrowth, SOLID_THRESHOLD, STANCE_LIMIT, CLAIM_LIMIT,
} from './lib/growth.mjs'
import {
  DEFAULTS, WINDOWS, files, homeDir, readConfig, writeConfig, log, tailLog,
  dayKey, inWindow, readSeen, markSeen, seenToday, countPickedToday,
  readReport, writeReport, reportPath, listReports, readState, bumpState,
  MEMORY_LIMIT, charCount, readMemory, appendMemory, writeMemory,
  commentsToday, postedTo, recentComments,
} from './lib/store.mjs'

export const name = 'acfun-scroll'
/** webServer 给设置页用；tools 注册工具。别的服务一个都不列，缺了也不该让插件装不上。 */
export const inject = ['webServer', 'tools']

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')) } catch { return {} }
})()

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
const cfg = () => readConfig()

/** 客户端按 cookie 建；cookie 变了要换一个（不然发评论会一直 401） */
let clientCache = { cookie: null, client: null }
function acfun() {
  const cookie = String(cfg().cookie || '').trim()
  if (clientCache.client && clientCache.cookie === cookie) return clientCache.client
  clientCache = { cookie, client: createClient({ cookie, minGapMs: 1200 }) }
  return clientCache.client
}
const resetClient = () => { clientCache = { cookie: null, client: null } }

/** 值班轮跑在 headless profile，只有这两条 DeepSeek 路由 —— 别的都不要列进去诱导用户 */
const USABLE_PROVIDERS = ['deepseek-account', 'deepseek-official']

/** 「用哪个模型跑」下拉的数据：从宿主 llm 服务问，5 分钟缓存，按 provider 兜住异常 */
let modelCatalogCache = { at: 0, data: null }
async function listModelCatalog() {
  const t = Date.now()
  if (modelCatalogCache.data && t - modelCatalogCache.at < 5 * 60_000) return modelCatalogCache.data
  let providers = []
  try {
    const llm = ctxRef?.get?.('llm')
    const routes = (llm?.listProviders?.() || [])
      .map((p) => ({ id: String(p?.id || ''), name: String(p?.name || p?.id || '') }))
      .filter((p) => p.id && USABLE_PROVIDERS.includes(p.id))
    const ask = async (route) => {
      let models = []
      try {
        models = await Promise.race([
          Promise.resolve(llm.listModels(route.id)),
          new Promise((resolve) => { const timer = setTimeout(() => resolve([]), 4000); timer.unref?.() }),
        ])
      } catch { models = [] }
      if (!Array.isArray(models) || !models.length) return null
      return {
        id: route.id,
        name: route.name,
        models: models.map((m) => ({ id: String(m?.id ?? ''), name: String(m?.name || m?.id || '') }))
          .filter((m) => m.id),
      }
    }
    providers = (await Promise.all(routes.map(ask))).filter(Boolean)
  } catch { /* 拿不到 llm 服务 ⇒ 只留「跟随当前会话」 */ }
  const data = { providers }
  modelCatalogCache = { at: t, data }
  return data
}

/** apply 里把它指向当前 ctx（listModelCatalog 在 apply 外定义，需要它） */
let ctxRef = null

/* ─────────────────────────── 扫码登录 ─────────────────────────── */

/**
 * A站 的扫码登录是**三步握手**（读 A站 登录页 JS 反推，2026-12-08）：
 *   start → scanResult（长轮询，没人扫就挂满 120 秒）→ acceptResult（cookie 在这步下发）
 * 细节见 lib/acfunqr.mjs。
 *
 * 安全：cookie 只活在内存里，**人点了「确认」才写进 config.json**。
 */
const qr = createQrLogin({ log: (m) => log(m) })

/** 把扫码拿到的 cookie 存进设置（只存 cookie，不动别的） */
function saveCookie(cookie, account) {
  const next = { ...cfg(), cookie: String(cookie || '') }
  const saved = writeConfig(next)
  resetClient()
  log(`A站 登录凭证已保存${account?.name ? `（${account.name}）` : ''}`)
  return saved
}

/* ─────────────────────────── 一轮的原料：候选清单 ─────────────────────────── */

async function gather(c) {
  const client = acfun()
  const notes = []
  const all = []

  const wantRank = c.source === 'rank' || c.source === 'both'
  const wantSearch = c.source === 'search' || c.source === 'both'

  if (wantRank) {
    // v0.3.0：可以一次看多个分区。空数组 ⇒ 用 channelId 那一个（兼容旧配置）
    const ids = (Array.isArray(c.channelIds) && c.channelIds.length)
      ? c.channelIds
      : [num(c.channelId)]
    try {
      const r = await rankMany(client, { channelIds: ids, period: c.rankPeriod })
      all.push(...r.list)
      const okOnes = r.channels.filter((x) => x.ok)
      const badOnes = r.channels.filter((x) => !x.ok)
      notes.push(
        `榜单 ${okOnes.length} 个分区（${okOnes.map((x) => x.name).join(' / ')}）`
        + `${RANK_PERIODS[r.period] || r.period}：${r.total} 条，去重后 ${r.list.length} 条`
        + `（每个分区固定 10 条，翻页无效）`,
      )
      if (r.deduped > 0) notes.push(`有 ${r.deduped} 条在多个分区榜上重复出现，已合并`)
      for (const b of badOnes) {
        notes.push(`分区「${b.name}」没取到：${b.why || '未知原因'}`)
        log(`分区榜失败（${b.name}）：${b.why || ''}`)
      }
    } catch (e) {
      notes.push(`榜单没取到：${e?.message ?? e}`)
      log('榜单失败：' + String(e?.message ?? e))
    }
  }

  if (wantSearch) {
    const keywords = (c.keywords?.length ? c.keywords : DEFAULT_KEYWORDS).slice(0, 6)
    const pages = Math.max(1, Math.min(num(c.searchPages) || 1, 3))
    let ok = 0
    for (const kw of keywords) {
      for (let p = 1; p <= pages; p += 1) {
        try {
          const r = await search(client, { keyword: kw, sortType: num(c.searchSort) || 5, page: p, pageSize: 30 })
          all.push(...r.list)
          ok += 1
        } catch (e) {
          notes.push(`搜「${kw}」第 ${p} 页没取到：${e?.message ?? e}`)
          log(`搜索失败（${kw} p${p}）：` + String(e?.message ?? e))
        }
      }
    }
    notes.push(`关键词搜索：${keywords.join(' / ')}（每词 ${pages} 页，排序 ${SEARCH_SORTS[num(c.searchSort)] || c.searchSort}；成功 ${ok} 次）`)
  }

  // ⭐ 搜索接口不给赞/蕉 ⇒ 先按现有数据粗排，再给靠前的几条补真实互动数，最后重排。
  //    不这么做的话，搜索结果永远打不过榜单结果（实测：前 7 名全是榜单来的）。
  const first = pick(all, c)
  let enrichInfo = { enriched: 0, failed: 0 }
  const need = first.picked.filter((v) => v.hasEngagement === false)
  if (need.length) {
    const limit = Math.max(0, Math.min(num(c.enrichPerRound) ?? 12, 20))
    const wantAcs = new Set(need.slice(0, limit).map((v) => v.ac))
    // 🔴 关键：要补的是 `all` 里**那些对象本身**，不是 pick() 造出来的副本 ——
    //    pick() 用 {...v} 复制，改副本的话重排时数据会丢（2026-12-08 实测踩过）。
    const targets = []
    const seenAc = new Set()
    for (const v of all) {
      if (!wantAcs.has(v.ac) || v.hasEngagement !== false || seenAc.has(v.ac)) continue
      seenAc.add(v.ac)
      targets.push(v)
    }
    enrichInfo = await enrich(client, targets, { limit, onNote: (n) => notes.push(n) })
    // 同一个 ac 在 `all` 里可能出现两次（榜单 + 搜索）—— 补到的数要抄给所有同名对象
    if (enrichInfo.enriched) {
      const done = new Map(targets.filter((v) => v.hasEngagement !== false).map((v) => [v.ac, v]))
      for (const v of all) {
        const src = done.get(v.ac)
        if (!src || src === v) continue
        v.like = src.like
        v.banana = src.banana
        v.danmaku = src.danmaku || v.danmaku
        v.stow = src.stow || v.stow
        v.hasEngagement = true
        if (!v.tags?.length && src.tags?.length) v.tags = src.tags
      }
    }
  }
  // 补完数据要重新打分（互动率这一项的分量变了）
  const { picked, dropped } = enrichInfo.enriched ? pick(all, c) : first
  return { candidates: picked, dropped, notes, stats: client.stats(), gathered: all.length, enrichInfo }
}

/* ─────────────────────────── 回顾：最近 N 天的日报 ─────────────────────────── */

/**
 * 把最近 N 天的日报翻出来，汇总成一张「回顾」。
 *
 * 🔴 只读本地已有的日报文本 —— 不重新抓 A站，也不花钱。
 *    失败轮（「这一轮没写报告」）不算条目，只算「那天没挑」。
 *    跨天重复的 ac 号照实各算一条（但 `uniqAcs` 给出去重数）。
 *
 * @param {number} days  最近多少天（含今天）
 * @returns {{from:string,to:string,days:number,daysWithItems:number,items:Array,summary:object,markdown:string,missingDays:string[]}}
 */
function buildRecap(days = 7) {
  const n = Math.max(1, Math.min(num(days) || 7, 60))
  const now = new Date()
  const list = []
  const missing = []
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    const key = dayKey(d)
    const text = readReport(key)
    if (!text.trim()) { missing.push(key); continue }
    for (const it of parseReportItems(text)) list.push({ ...it, day: key })
  }
  const summary = summarizeItems(list)
  const from = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1)))
  const to = dayKey(now)
  const daysWithItems = new Set(list.map((x) => x.day)).size
  return {
    from, to, days: n, daysWithItems,
    items: list,
    summary,
    missingDays: missing,
    markdown: renderRecap({ from, to, days: n, daysWithItems, items: list, summary }),
  }
}

/* ─────────────────────────── 自动成长（v0.4.3） ─────────────────────────── */

/**
 * 从已有的日报里读出按天分组的条目 —— 给自动成长做"表态 + 检验"的材料。
 * 只读最近 N 天，不重新抓站。
 */
function growthDaysFromReports(limit = 30) {
  const n = Math.max(2, Math.min(num(limit) || 30, 60))
  const now = new Date()
  const out = []
  for (let i = n - 1; i >= 0; i -= 1) {
    const key = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i))
    const text = readReport(key)
    if (!text.trim()) continue
    const items = parseReportItems(text)
    if (items.length) out.push({ day: key, items })
  }
  return out
}

/**
 * 每轮结束（不管模型成功失败）都跑一次自动成长：
 *   1. 账本没有 UP 判断时，从历史日报冷启动几条（会用后段检验一次）
 *   2. 拿今天日报里的 UP 去撞已有判断（今天又出现 ⇒ 再站住一次）
 * 🔴 这不依赖模型 —— 模型连续挂掉时账本也能慢慢长起来。
 */
function autoGrowthTick() {
  try {
    let boot = null
    if (!claimTargets().length) {
      boot = bootstrapGrowth(growthDaysFromReports())
      if (boot.created || boot.checked) {
        log(`自动成长·冷启动：写 ${boot.created} 条判断，检验 ${boot.checked} 条（站住 ${boot.held} / 打脸 ${boot.broken}）`)
      }
    }
    const todayUps = parseReportItems(readReport(dayKey())).map((x) => String(x.up || '').trim()).filter(Boolean)
    const adv = advanceGrowth(todayUps)
    if (adv.checked) {
      log(`自动成长·增量：撞上 ${adv.checked} 条判断，固化 ${adv.solid} 条 → ${adv.notes.join('；')}`)
    }
    return { boot, adv }
  } catch (e) {
    log('自动成长出错（不影响这一轮）：' + String(e?.message ?? e))
    return null
  }
}

/* ─────────────────────────── 日报里挑过哪些 ─────────────────────────── */

/**
 * 今天日报里挑过的 ac 号（`### ac<号>` 那种标题行）。
 * 这是"它到底看过哪些"的唯一事实来源 —— 发评论的第六道闸就靠它，
 * 所以**别用内存里的候选清单代替它**：日报才是它真正写下来的东西。
 */
function pickedAcsToday() {
  const text = readReport(dayKey())
  if (!text) return []
  return [...new Set((text.match(/^###\s+ac(\d+)/gm) || [])
    .map((m) => (/\d+/.exec(m) || [''])[0])
    .filter(Boolean))]
}

/**
 * 这一轮发了几条。
 *
 * ⚠️ 宿主半端没有"轮次"这个概念（每个工具调用是独立的），
 *    所以用**时间窗**近似：这一轮开始的时间（dutyStartedAt）之后发出的才算。
 *    手动单条调用（acfun_comment 在会话里被直接调）时 dutyStartedAt 是 0，
 *    那就退回"最近 10 分钟内发出的"——足够挡住连点两下，也不会误伤下一轮。
 */
function roundSentCount() {
  const since = dutyStartedAt > 0 ? dutyStartedAt : Date.now() - 10 * 60_000
  return commentsToday().filter((x) => num(x.at) >= since).length
}

/* ─────────────────────────── 弹幕热度（v0.4.4：API 优先） ─────────────────────────── */

/**
 * 取一条视频的弹幕热度曲线。
 *
 * v0.4.4 起**优先走弹幕接口**（`new-danmaku/list`，见 lib/acfun.mjs 的 danmakuList）：
 *   · 500 毫秒左右，拿到的是 **全量**（覆盖 100%）
 *   · 浏览器从页面上读要 12 秒，而且只加载一部分（实测 27%–73%）
 * 接口失败（风控/改版）才退回浏览器那条老路 —— 两条都失败才报错。
 *
 * @returns {{ok:boolean, source?:'api'|'browser', title?:string, durationSec?:number,
 *   pulse?:object, part?:number, parts?:Array, error?:string, elapsedMs?:number}}
 */
async function buildPulse(ac, opts = {}) {
  const t0 = Date.now()
  const acNum = num(ac)
  if (!acNum) return { ok: false, error: '需要 ac 号' }
  const bucketSec = num(opts.bucketSec) || 30
  const topPeaks = num(opts.topPeaks) || 4
  const minGapSec = num(opts.minGapSec) || 90
  const terms = num(opts.terms) || 8
  const includeCurve = Boolean(opts.includeCurve)
  const part = num(opts.part) || 1

  let dm = null
  let apiError = ''
  try {
    dm = await danmakuList(acfun(), acNum, { part })
  } catch (e) {
    apiError = String(e?.message ?? e)
    log(`弹幕接口没取到 ac${acNum}（${apiError}）→ 退回浏览器读页面`)
  }

  if (dm) {
    const pulse = summarizePulse(dm.list, {
      durationSec: dm.durationSec,
      bucketSec, topPeaks, minGapSec, terms, includeCurve,
      knownTotal: dm.total,
    })
    if (!pulse.ok) pulse.why = '接口返回的弹幕是 0 条 —— 可能关了弹幕，或者太新还没人发'
    return {
      ok: true, source: 'api', ac: acNum, title: dm.title,
      part: dm.part, parts: dm.parts,
      durationSec: dm.durationSec, elapsedMs: Date.now() - t0,
      pulse,
      list: dm.list,
    }
  }

  // ── 浏览器兜底（老路）──
  let knownTotal = 0
  let apiDuration = 0
  try {
    const d = await videoInfo(acfun(), acNum)
    knownTotal = num(d.danmaku)
    apiDuration = num(d.durationSec)
  } catch { /* 拿不到就少这两项 */ }
  const r = await inspectVideoPage(acNum, { wantScreenshot: false, log: (m) => log(m) })
  if (!r.ok) return { ok: false, error: apiError ? `${apiError}；浏览器兜底也失败：${r.error}` : r.error, title: r.title || '' }
  const pulse = summarizePulse(r.danmaku, {
    durationSec: r.durationSec || apiDuration || 0,
    bucketSec, topPeaks, minGapSec, terms, includeCurve,
    knownTotal,
  })
  return {
    ok: true, source: 'browser', ac: acNum, title: r.title,
    durationSec: r.durationSec || apiDuration || 0,
    elapsedMs: Date.now() - t0,
    pulse,
    list: r.danmaku,
  }
}

/**
 * 给兜底日报的条目补上「评论 + 弹幕热度」（v0.4.4）。
 *
 * 全走只读接口（评论 API + 弹幕 API）—— 快、全量、不花钱、不开浏览器。
 * 每一条都独立 try：一条没读到不影响别的条目，更不影响日报本身。
 *
 * @param {Array} candidates 已排好序的候选（取前几个）
 * @returns {Promise<object>} 按 ac 索引的 extras
 */
async function enrichFallback(candidates) {
  const extras = {}
  for (const v of candidates) {
    const ex = {}
    try {
      const cm = await comments(acfun(), { ac: v.ac, pageSize: 50, sortType: 1 })
      ex.comments = cm.list.slice(0, 3).map((c) => ({ user: c.user, text: c.text, like: c.like }))
      ex.commentTotal = cm.total
    } catch (e) { ex.commentsError = String(e?.message ?? e) }
    try {
      const dm = await danmakuList(acfun(), v.ac)
      ex.pulse = summarizePulse(dm.list, { durationSec: dm.durationSec, knownTotal: dm.total, terms: 5 })
      if (!ex.pulse.ok) ex.pulse.why = '接口返回的弹幕是 0 条 —— 可能关了弹幕，或者太新还没人发'
      ex.danmakuTotal = dm.total
    } catch (e) { ex.pulseError = String(e?.message ?? e) }
    extras[String(v.ac)] = ex
  }
  return extras
}

/* ─────────────────────────── 给模型看的这一轮提示词 ─────────────────────────── */

function charterText() {
  try { return readFileSync(join(HERE, 'prompts', 'duty.md'), 'utf8') } catch { return '' }
}

function promptFor(c, g) {
  const f = files()
  const want = Math.max(1, Math.min(num(c.pickPerRound) || 3, 10))
  const memory = readMemory()
  const memChars = charCount(memory)
  const rankIds = (Array.isArray(c.channelIds) && c.channelIds.length) ? c.channelIds : [num(c.channelId)]
  const budget = commentBudget(c)
  return [
    charterText(),
    '',
    '---',
    '',
    '## 这一轮的具体参数（宿主填的，别改）',
    `- 今天：${dayKey()}`,
    `- 最多挑：${want} 条`,
    `- 日报：${reportPath()}（用 acfun_duty_report 追加，不要自己写文件）`,
    `- 判重表：${f.seen}（用 acfun_duty_seen 记，不要自己写）`,
    `- 记忆：${memory ? `${memChars} 字，全文在下面` : '（空的，这是第一天）'}`,
    `- 榜单分区：${rankIds.map((id) => CHANNELS[id] || id).join(' / ')}（${rankIds.length} 个）`,
    c.autoComment
      ? `- 自动评论：**开着** · 这一轮最多 ${num(c.commentPerRound)} 条 · 今天还剩 ${budget.left}/${budget.perDay} 条`
        + ` · 要 @ ${c.mentionName || '（没填，发不出去）'} · 长度档 ${c.commentLength || 'medium'}`
        + `（≤${COMMENT_LIMITS[String(c.commentLength || 'medium')] ?? 40} 字）`
        + ' —— **写完日报再发**，发之前可以先用 dryRun 试闸'
      : '- 自动评论：关着（这一轮不许发评论）',
    c.ownerName ? `- 使用者在这边叫：${c.ownerName}` : '',
    c.personaPrompt ? `\n## 使用者要你怎么说话\n${String(c.personaPrompt).slice(0, 4000)}` : '',
    '',
    '## 记忆（之前几轮攒下来的，写日报前先读）',
    memory || '（还没有记忆 —— 这一轮结束后写第一条）',
    memChars > MEMORY_LIMIT
      ? `\n⚠️ 记忆已经 ${memChars} 字，超过 ${MEMORY_LIMIT} 字上限了！这一轮请务必用 acfun_memory_compress 压到 ${MEMORY_LIMIT} 字以内（把重复的、过时的、没有长期价值的合掉，保留"使用者口味 / 反复出现的 UP / 踩过的坑"）。`
      : '',
    '',
    '## 我的判断账本（思考与成长 —— 每轮先读）',
    growthBrief(),
    '',
    '⚠️ 账本里的判断分三档：「我认下的」（检验≥2次还站得住）要影响你怎么挑；'
    + '「验过一次的」还在观察；「被推翻过的」别再这么说。'
    + '**没被检验过的判断只是"我猜的"** —— 别拿它当立场。',
    '',
    `## 候选清单（宿主已按设置筛过、打过分；${g.candidates.length} 条进榜）`,
    '',
    g.candidates.length
      ? outline(g.candidates, 20)
      : '（这一轮没抓到候选 —— 如实写「今天没抓到东西」，并照实转述下面的取数说明）',
    '',
    '### 取数说明（宿主写的，照实转述进日报）',
    ...g.notes.map((n) => '- ' + n),
    g.dropped.length ? `- 被筛掉 ${g.dropped.length} 条（排除词 / 今天看过 / 无标题）` : '',
    g.stats.calls ? `- 这一轮一共请求 A站 ${g.stats.calls} 次` : '',
    '',
    '## 现在开始',
    '从上面的候选里挑，真的去看一眼（acfun_video / acfun_comments），然后写日报。',
    '拿不准的那两三条，用 **acfun_pulse** 看弹幕热度曲线（哪几秒最热闹、观众反复在说什么），'
      + '比读一串散弹幕省事，也比只看互动数准。',
    '看完的记进判重表。',
    `最后**更新记忆**：用 acfun_memory_append 把"今天值得长期记住的东西"添进去`
      + `（使用者的口味变化、反复出现的 UP、踩过的坑、挑中/挑错的教训）；`
      + `如果上面提示了超限，就用 acfun_memory_compress 压回 ${MEMORY_LIMIT} 字以内。`
      + '记忆只记有长期价值的，不要把整份日报抄进去。',
    '',
    '## 思考与成长（这一轮要做的事）',
    '别只是"挑了三条然后写日报" —— 要真的想一遍，并按五步走：',
    '1. **表态**：这一轮先下 1–2 条判断（acfun_claim_add），说清"我以为什么、凭什么"。'
      + '比如「我以为这个 UP 的搬运不值得挑，因为他上次那条就是搬的」。'
      + '判断里带上依据（basis），并尽量带上 ac 号。',
    '2. **撞上**：去看（acfun_video / acfun_comments / acfun_pulse）。'
      + '如果你之前的某条判断跟今天看到的东西对上了 —— **就去检验它**：'
      + `acfun_claim_check 传编号、held=true（站住）或 false（被打脸），并写清后来发生了什么。`
      + `一条判断要被检验 ≥${SOLID_THRESHOLD} 次才"固化"成立场。`,
    '3. **落差**：被打脸的判断别藏着 —— 用 acfun_claim_revise 改写它，写清为什么改。'
      + '改写过就要重新检验，不能算数。',
    '4. **回顾**：看一眼账本（acfun_growth），想想"我现在认下什么了、哪些还在猜"。',
    '5. 账本超限时用 acfun_growth_compress 收拾（只留站住的 + 几条最新的猜）。',
    '',
    '挑不出来就如实说今天没什么值得看的 —— 这本身也可以是一条判断。',
  ].filter((x) => x !== '').join('\n')
}

/* ─────────────────────────── 起一轮（headless 会话） ─────────────────────────── */

/**
 * 找 dsh 的 bin.js。
 *
 * 🔴 桌面版实测（2026-12-07，Electron 24.21 + app.asar）：
 *    `process.resourcesPath` 下面**只有 app.asar 这个文件**（不是目录），
 *    dsh 本体在 `app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js` ——
 *    Electron 的 fs 能穿 asar 读，但 `readdirSync(resources)` 只能看到 asar 本身。
 *    ⇒ 老写法「在 resources 里递归找 dsh 目录」永远找不到。
 *    现在：① 先按已知的 asar 布局直接探（最可靠，零成本）
 *          ② 再走 createRequire / 全局 npm / PATH
 *          ③ 最后才做有界递归（真·source checkout 时有用）
 */
function findDshCli() {
  const explicit = String(cfg().dshBin || '').trim()
  if (explicit && existsSync(explicit)) return explicit

  // ① 桌面版（Electron + asar）的已知布局
  const roots = []
  if (process.resourcesPath) roots.push(process.resourcesPath)
  try { roots.push(join(dirname(process.execPath), 'resources')) } catch { /* 没有 */ }
  for (const root of [...new Set(roots)].filter(Boolean)) {
    for (const rel of [
      join('app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join('app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join('app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join('app.asar', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    ]) {
      const p = join(root, rel)
      if (existsSync(p)) return p
    }
  }

  // ② 让 Node 的解析器替我们找（npm 安装 / source checkout 都可能命中）
  try {
    const req = createRequire(import.meta.url)
    for (const spec of ['@deepseek-ai/dsh/lib/bin.js', '@deepseek-ai/dsh']) {
      try { const p = req.resolve(spec); if (p && existsSync(p)) return p } catch { /* 下一个 */ }
    }
  } catch { /* 解析器不可用 */ }

  // ③ npm 全局 / POSIX 常见位置
  const guesses = [
    join(process.env.APPDATA || '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(process.env.ProgramFiles || '', 'nodejs', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
  ].filter(Boolean)
  for (const p of guesses) if (existsSync(p)) return p

  // ④ 最后才是有界递归（真·source checkout：<root>/apps/cli 之类）
  const tried = new Set()
  for (const root of [...new Set(roots)].filter(Boolean)) {
    if (tried.has(root) || !existsSync(root)) continue
    tried.add(root)
    const hit = scanForDsh(root, 0, { n: 0 })
    if (hit) return hit
  }
  return ''
}

function scanForDsh(dir, depth, budget) {
  if (depth > 7 || budget.n > 4000) return ''
  let ents = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return '' }
  for (const d of ents) {
    if (!d.isDirectory()) continue
    if (++budget.n > 4000) return ''
    const p = join(dir, d.name)
    if (d.name === 'dsh') {
      const bin = join(p, 'lib', 'bin.js')
      if (existsSync(bin)) return bin
    }
    const hit = scanForDsh(p, depth + 1, budget)
    if (hit) return hit
  }
  return ''
}

let dutyChild = null
let dutyStartedAt = 0
let dutyWatchdog = null
let roundNotes = []

const runLockFile = () => join(homeDir(), 'run-lock.json')

function acquireRunLock(why) {
  const f = runLockFile()
  try {
    if (existsSync(f)) {
      let lock = null
      try { lock = JSON.parse(readFileSync(f, 'utf8')) } catch { lock = null }
      const age = Date.now() - num(lock?.ts)
      const pid = num(lock?.pid)
      let alive = false
      if (pid > 0) { try { process.kill(pid, 0); alive = true } catch { alive = false } }
      if (alive && age < 10 * 60_000) {
        log(`这一轮没跑（${why}）：另一个宿主正在跑（pid=${pid}）`)
        return false
      }
      if (age >= 10 * 60_000) log(`运行锁已过期（${Math.round(age / 60000)} 分钟前那个），照跑`)
    }
    writeFileSync(f, JSON.stringify({ pid: process.pid, ts: Date.now(), why }), 'utf8')
    return true
  } catch (e) {
    log('运行锁读写失败（照跑）：' + String(e?.message ?? e))
    return true
  }
}

function releaseRunLock() {
  try {
    const f = runLockFile()
    const lock = JSON.parse(readFileSync(f, 'utf8'))
    if (num(lock?.pid) === process.pid) writeFileSync(f, '{"pid":0,"ts":0}', 'utf8')
  } catch { /* 没有锁也无所谓 */ }
}

const killDuty = (why) => {
  const c = dutyChild
  if (!c) return false
  log(`⚠️ 这一轮被中止（${why}）`)
  try { c.kill('SIGTERM') } catch { /* 已经没了 */ }
  const t = setTimeout(() => { try { c.kill('SIGKILL') } catch { /* 已经没了 */ } }, 5000)
  t.unref?.()
  return true
}

/**
 * 给这一轮写一份 overlay，解决「headless 起不来」这一类问题。
 *
 * 🔴 2026-12-08 实测（本机 0.2.2-rc.5）：
 *    `dsh --profile headless "<task>"` 直接死在
 *    `MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"` ——
 *    因为出厂的 headless 把 `agent-default-model.provider` 钉在 `deepseek-official`（要 API key），
 *    而桌面版是用账号登录的（`deepseek-account`），没有 key。
 *    ⇒ 跟 dsh-bili-scroll 踩的是同一个坑：**启动时用 --patch 叠一层**，
 *      把 `credentials` / `authorization` / `deepseek-account` 打开，再把默认模型指到账号那条。
 *
 * 这一层只作用于「我们起的这一轮」，用户自己的 profile 一个字都不用改。
 */
function ensureOverlay(c) {
  const file = join(homeDir(), 'headless-overlay.yml')
  const yq = (v) => "'" + String(v).replace(/'/g, "''") + "'"
  const yml = [
    '# dsh-acfun-scroll 每轮生成的 overlay —— 用户 profile 不用改',
    '',
    '# 把 headless 默认关掉的服务打开（桌面版靠它们拿到账号凭据）',
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '',
    '# 默认模型：设置里指定了就用指定的，没指定就用账号那条（不用 API key）',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${yq(String(c.modelProvider || 'deepseek-account').trim() || 'deepseek-account')}`,
    `    model: ${yq(String(c.modelName || 'deepseek-flash').trim() || 'deepseek-flash')}`,
    '',
  ]
  try {
    writeFileSync(file, yml.join('\n'), 'utf8')
    return file
  } catch (e) {
    log('写 overlay 失败：' + String(e?.message ?? e))
    return null
  }
}

async function runRound(why = 'window') {
  const c = cfg()
  if (dutyChild && dutyChild.exitCode === null && !dutyChild.killed) {
    const msg = `上一轮还没跑完（pid=${dutyChild.pid}，已跑 ${Math.round((Date.now() - dutyStartedAt) / 1000)} 秒）`
    log(`这一轮没跑（${why}）：` + msg)
    return { started: false, busy: true, error: msg }
  }
  dutyChild = null

  if (why === 'manual') {
    const st = readState()
    const last = num(st.lastManualAt)
    const cd = Math.max(0, num(c.manualCooldownMin)) * 60_000
    if (last && cd > 0 && Date.now() - last < cd) {
      const wait = Math.ceil((cd - (Date.now() - last)) / 60_000)
      log(`手动轮刚跑过 ⇒ 再等 ${wait} 分钟`)
      return { started: false, error: `手动轮刚跑过，再等 ${wait} 分钟（防手滑狂点）` }
    }
  }

  const cli = findDshCli()
  if (!cli) {
    const msg = '找不到 dsh 的 bin.js —— 没法起 headless 那一轮。'
      + '可以在设置里填「dsh 路径」，或 npm 全局装一份 dsh。'
    log(msg)
    return { started: false, error: msg }
  }
  if (!acquireRunLock(why)) return { started: false, busy: true, error: '另一个宿主正在跑这一轮' }

  roundNotes = []
  let prompt
  let roundGather = null   // v0.4.1：留着给"模型失败时的兜底日报"用
  try {
    const g = await gather(c)
    roundGather = g
    roundNotes = [...g.notes]
    prompt = promptFor(c, g)
    log(`候选 ${g.candidates.length} 条（抓到 ${g.gathered}，筛掉 ${g.dropped.length}），请求 A站 ${g.stats.calls} 次`)
  } catch (e) {
    releaseRunLock()
    const msg = '抓候选时出错：' + String(e?.message ?? e)
    log(msg)
    return { started: false, error: msg }
  }

  const profile = String(c.headlessProfile || 'headless').trim() || 'headless'
  const cwd = homeDir()
  const overlay = ensureOverlay(c)
  const args = [cli, '--profile', profile]
  if (overlay) args.push('--patch', overlay)
  args.push(prompt)
  log(`刷A站开跑（${why}）：${process.execPath} ${cli} --profile ${profile}`
    + `${overlay ? ' --patch ' + overlay : ''} … cwd=${cwd}`)

  /**
   * 子进程的 stdout/stderr 直接接到日志文件的 fd 上，**不用 pipe**。
   *
   * 为什么（2026-12-07 实测）：`stdio: ['ignore','pipe','pipe']` 在某些受限环境里
   * 直接 `spawn EPERM`（Windows 的命名管道被策略挡住）；而 `stdio: ['ignore', fd, fd]`
   * 和 `stdio: 'ignore'` 都正常。我们要的本来也只是「把它说的话写进日志」——
   * 交给内核去写，比在宿主里接 data 事件再 appendFileSync 更省、更不会丢，
   * 也顺带绕开了那个限制。唯一代价：日志里的行不再带我们自己的时间戳前缀。
   */
  let logFd = null
  try {
    logFd = openSync(files().log, 'a')
    appendFileSync(files().log, `\n===== 一轮开始 ${new Date().toLocaleString('zh-CN')}（${why}）=====\n`, 'utf8')
  } catch { logFd = null }

  const child = spawn(process.execPath, args, {
    cwd,
    windowsHide: true,
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    // 桌面版（Electron）里 spawn 出去的 node 必须带这个，
    // 否则它当成"再开一个 Electron 应用"、什么都不干就以 0 退出
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  })
  if (logFd !== null) { try { closeSync(logFd) } catch { /* 子进程已经继承了 */ } }

  child.on('error', (e) => log('子进程起不来：' + String(e?.code || e?.message || e)))

  dutyChild = child
  dutyStartedAt = Date.now()
  const minutes = Math.max(1, Math.min(num(c.runTimeoutMinutes) || 20, 120))
  dutyWatchdog = setTimeout(() => killDuty(`超过 ${minutes} 分钟没跑完`), minutes * 60_000)
  dutyWatchdog.unref?.()

  if (why === 'manual') bumpState({ lastManualAt: Date.now() })
  bumpState({ lastRunAt: Date.now(), lastRunWhy: why, running: true })

  child.on('exit', async (code) => {
    releaseRunLock()
    if (dutyWatchdog) { clearTimeout(dutyWatchdog); dutyWatchdog = null }
    if (dutyChild === child) dutyChild = null
    log(`刷A站结束（${why}，code=${code}）`)
    try {
      if (!readReport(dayKey()).trim()) {
        const c2 = cfg()
        // v0.4.1：模型失败时用已抓到的候选写一份兜底日报，别让这一天空白。
        // 只在"日报确实空"时写 —— 要是模型写了一半再崩，已有的内容优先，不覆盖。
        if (c2.fallbackOnFailure !== false && roundGather && roundGather.candidates.length) {
          const picks = roundGather.candidates.slice(0, Math.max(1, Math.min(num(c2.fallbackPicks) || 3, 10)))
          // v0.4.4：兜底时补上「评论 + 弹幕热度」—— 走接口，快、全量
          let extras = {}
          if (c2.fallbackEnrich !== false) {
            try { extras = await enrichFallback(picks) } catch (e) { log('兜底补弹幕/评论失败（照写）：' + String(e?.message ?? e)) }
          }
          // 补数据要等几秒——期间可能已有新一轮写了日报，那就别覆盖它
          if (readReport(dayKey()).trim()) {
            log('补弹幕期间日报已被写入，跳过兜底写入')
          } else {
            writeReport(renderFallbackReport({
              day: dayKey(),
              candidates: roundGather.candidates,
              limit: num(c2.fallbackPicks) || 3,
              code,
              notes: roundGather.notes || [],
              dropped: (roundGather.dropped || []).length,
              calls: num(roundGather.stats?.calls),
              extras,
            }))
            log(`模型没跑成（code=${code}），已用已抓到的候选写了兜底日报（${roundGather.candidates.length} 条候选）`
              + (Object.keys(extras).length ? '，含评论/弹幕热度' : ''))
          }
        } else {
          writeReport(
            `# ${dayKey()} · A站日报\n\n### 这一轮没写报告\n\n`
            + `- 原因：那一轮以 code=${code} 退出，且没有写任何内容。\n`
            + `- 已经抓到的：${roundNotes.length ? roundNotes.join('；') : '（没有记录）'}\n`
            + `- 详情看日志：${files().log}\n`,
          )
        }
      }
    } catch (e) { log('兜底日报也没写成：' + String(e?.message ?? e)) }
    // v0.4.3：不管模型成功失败，每轮结束都让账本走一次（不依赖模型）
    autoGrowthTick()
    bumpState({ running: false, lastExitCode: code })
  })

  return { started: true }
}

/* ─────────────────────────── 定时器 ─────────────────────────── */

let tickTimer = null

function startScheduler(ctx) {
  const tick = () => {
    try {
      const c = cfg()
      if (!c.peakValley) return
      const limit = Math.max(0, num(c.perDay))
      if (!limit) return
      const st = readState()
      const ranToday = num(st.autoDay === dayKey() ? st.autoCount : 0)
      if (ranToday >= limit) return
      const now = new Date()
      const open = (c.noon && inWindow(now, WINDOWS.noon)) || (c.night && inWindow(now, WINDOWS.night))
      if (!open) return
      if (dutyChild) return
      log(`到点了（${dayKey()} 第 ${ranToday + 1}/${limit} 次）`)
      bumpState({ autoDay: dayKey(), autoCount: ranToday + 1 })
      runRound('window').catch((e) => log('自动轮出错：' + String(e?.message ?? e)))
    } catch (e) {
      log('定时器出错（不影响下一次）：' + String(e?.message ?? e))
    }
  }
  tickTimer = setInterval(tick, 60_000)
  tickTimer.unref?.()
  ctx.effect(() => () => {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
  }, 'acfun-scroll: 定时器')
}

/* ─────────────────────────── 工具 ─────────────────────────── */

const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
}

/** 工具返回值必须是无损 JSON —— 函数 / 循环引用 / 类实例会被宿主拒收 */
const safe = (v) => {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}

export function apply(ctx) {
  ctxRef = ctx
  mkdirSync(homeDir(), { recursive: true })
  log(`已挂载（版本 ${PKG.version || '?'}，家=${homeDir()}）`)

  // 热重载时 apply 会再跑一遍；同名工具直接注册会抛 ⇒ 收好注销器
  const disposers = []
  ctx.effect(() => () => {
    for (const d of disposers.splice(0)) {
      try { d() } catch { /* 服务已经拆了 */ }
    }
  }, 'acfun-scroll: 注销工具')

  const tool = (spec) => {
    const registered = ctx.tools.register({ ...spec, output: spec.output || textOutput })
    if (typeof registered === 'function') disposers.push(registered)
    return registered
  }

  tool({
    name: 'acfun_rank',
    description: '看 A站 榜单。channelId 见设置页的分区（0 = 综合榜）；period 只支持 DAY / THREE_DAYS / WEEK。'
      + '传 channelIds 可以**一次看多个分区**（每个分区固定 10 条、翻页无效，所以多打几个分区是唯一能扩候选的办法）。',
    parameters: {
      channelId: { type: 'number', description: '频道 id，默认 0（综合榜）' },
      channelIds: {
        type: 'array',
        description: '一次看多个分区（给这个就忽略 channelId），最多 12 个',
        items: { type: 'number' },
      },
      period: { type: 'string', description: 'DAY（默认）/ THREE_DAYS / WEEK' },
    },
    async execute(args) {
      const many = Array.isArray(args.channelIds) && args.channelIds.length > 0
      const shape = (v) => ({
        ac: v.ac, title: v.title, up: v.up, view: v.view, like: v.like,
        banana: v.banana, comment: v.comment, danmaku: v.danmaku,
        durationSec: v.durationSec, tags: v.tags, desc: v.desc.slice(0, 200), url: v.url,
        ...(v.channelFrom !== undefined ? { from: CHANNELS[v.channelFrom] || String(v.channelFrom) } : {}),
      })
      if (many) {
        const r = await rankMany(acfun(), { channelIds: args.channelIds, period: String(args.period || 'DAY') })
        return safe({
          ok: true,
          channels: r.channels,
          period: RANK_PERIODS[r.period],
          count: r.list.length,
          total: r.total,
          deduped: r.deduped,
          note: `每个分区固定 10 条、翻页无效（实测过）；这次打了 ${r.channels.length} 个分区，合并后 ${r.list.length} 条`,
          list: r.list.map(shape),
        })
      }
      const r = await rank(acfun(), {
        channelId: num(args.channelId),
        period: String(args.period || 'DAY'),
      })
      return safe({
        ok: true,
        channel: CHANNELS[num(args.channelId)] || String(args.channelId),
        period: RANK_PERIODS[r.period],
        count: r.list.length,
        note: r.note,
        list: r.list.map(shape),
      })
    },
  })

  tool({
    name: 'acfun_search',
    description: '搜 A站 视频。sortType：1 综合 / 2 播放最多 / 3 弹幕最多 / 4 收藏最多 / 5 最新发布（默认）。',
    parameters: {
      keyword: { type: 'string', description: '关键词' },
      sortType: { type: 'number', description: '1–5，默认 5（最新）' },
      pageSize: { type: 'number', description: '返回几条，默认 20，最大 50' },
    },
    async execute(args) {
      const kw = String(args.keyword || '').trim()
      if (!kw) throw new Error('keyword 不能为空')
      const r = await search(acfun(), {
        keyword: kw,
        sortType: Math.max(1, Math.min(num(args.sortType) || 5, 5)),
        page: 1,
        pageSize: Math.max(1, Math.min(num(args.pageSize) || 20, 50)),
      })
      return safe({
        ok: true, keyword: r.keyword, total: r.total, count: r.list.length,
        list: r.list.map((v) => ({
          ac: v.ac, title: v.title, up: v.up, view: v.view, like: v.like,
          banana: v.banana, comment: v.comment, danmaku: v.danmaku,
          durationSec: v.durationSec, createdAt: v.createdAt, tags: v.tags,
          desc: v.desc.slice(0, 200), url: v.url,
        })),
      })
    },
  })

  tool({
    name: 'acfun_video',
    description: '看一个 A站 视频的详情（简介、分P、UP 签名、各项互动数）。参数是 ac 号（形如 49055252，不是分P的 videoId）。',
    parameters: { ac: { type: 'number', description: 'ac 号（视频号）' } },
    async execute(args) {
      const v = await videoInfo(acfun(), num(args.ac))
      return safe({ ok: true, ...v, desc: v.desc.slice(0, 2000) })
    },
  })

  tool({
    name: 'acfun_comments',
    description: '看一个 A站 视频的评论（含点赞/回复数）。sortType=1 按时间（默认）、2 按热度。',
    parameters: {
      ac: { type: 'number', description: 'ac 号' },
      pageSize: { type: 'number', description: '取几条，默认 20，最大 50' },
      sortType: { type: 'number', description: '1 时间（默认）/ 2 热度' },
    },
    async execute(args) {
      const r = await comments(acfun(), {
        ac: num(args.ac),
        pageSize: Math.max(1, Math.min(num(args.pageSize) || 30, 50)),
        sortType: num(args.sortType) === 2 ? 2 : 1,
      })
      return safe({ ok: true, ...r })
    },
  })

  tool({
    name: 'acfun_user',
    description: '看一个 A站 UP 主（昵称、签名、认证、投稿数、获赞、关注数）。'
      + '⚠️ A站 这个接口里**没有粉丝数**，所以 fans 恒为 null —— 别拿它当 0 用。',
    parameters: { userId: { type: 'number', description: '用户 id' } },
    async execute(args) {
      return safe({ ok: true, ...(await userInfo(acfun(), num(args.userId))) })
    },
  })

  tool({
    name: 'acfun_pick',
    description: '按设置里的口径（互动率 / 时长 / 新鲜度 / 关注词 / 排除词 / 判重）抓一轮候选并打分排序。'
      + '刷一轮时**先调它**，再从中挑；不要自己一条条搜。',
    parameters: { limit: { type: 'number', description: '返回前几名，默认 15' } },
    async execute(args) {
      const g = await gather(cfg())
      const limit = Math.max(1, Math.min(num(args.limit) || 15, 50))
      return safe({
        ok: true,
        gathered: g.gathered,
        candidates: g.candidates.length,
        dropped: g.dropped.length,
        notes: g.notes,
        list: g.candidates.slice(0, limit),
      })
    },
  })

  tool({
    name: 'acfun_duty_report',
    description: '把今天日报的正文追加进去（宿主负责文件路径与格式）。传 markdown 片段即可；每条以 ### ac<号> 开头，宿主靠它数条数。',
    parameters: {
      markdown: { type: 'string', description: '要追加的 markdown' },
      replace: { type: 'boolean', description: 'true = 覆盖今天那份（默认追加）' },
    },
    async execute(args) {
      const text = String(args.markdown || '').trim()
      if (!text) throw new Error('markdown 不能为空')
      const day = dayKey()
      const header = `# ${day} · A站日报\n\n`
      const body = args.replace
        ? header + text + '\n'
        : (readReport(day) || header) + '\n' + text + '\n'
      const p = writeReport(body, day)
      return safe({ ok: true, path: p, picked: countPickedToday(), day })
    },
  })

  tool({
    name: 'acfun_duty_seen',
    description: '把看过的 ac 号记进判重表（明天不会再挑它）。',
    parameters: {
      items: {
        type: 'array',
        description: '要记的条目 [{ ac, title }]',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: { ac: { type: 'number' }, title: { type: 'string' } },
        },
      },
    },
    async execute(args) {
      const list = Array.isArray(args.items) ? args.items : []
      let n = 0
      for (const it of list) {
        const ac = num(it?.ac)
        if (!ac) continue
        markSeen(ac, String(it?.title || ''))
        n += 1
      }
      return safe({ ok: true, marked: n, total: Object.keys(seenToday()).length })
    },
  })

  /* ── 记忆（跨天累积，上限 2000 字） ── */

  tool({
    name: 'acfun_memory',
    description: '读刷A站的长期记忆（之前几轮攒下来的：使用者口味、反复出现的 UP、踩过的坑等）。'
      + '写日报前先读一眼，看看今天有没有跟以前呼应的。返回 { text, chars, limit, over }。',
    parameters: {},
    async execute() {
      const text = readMemory()
      return safe({
        ok: true,
        text,
        chars: charCount(text),
        limit: MEMORY_LIMIT,
        over: charCount(text) > MEMORY_LIMIT,
      })
    },
  })

  tool({
    name: 'acfun_memory_append',
    description: '往长期记忆里追加一段（只记有长期价值的东西：口味变化、反复出现的 UP、踩过的坑、挑中/挑错的教训）。'
      + '不要把整份日报抄进去。返回 over=true 表示已超 2000 字，该用 acfun_memory_compress 压缩。',
    parameters: {
      text: { type: 'string', description: '要记下的内容（建议一两行，带日期）' },
    },
    async execute(args) {
      return safe(appendMemory(args.text))
    },
  })

  tool({
    name: 'acfun_memory_compress',
    description: '压缩长期记忆：把精简后的全文整体写回（上限 2000 字）。'
      + '先调 acfun_memory 读全文，再决定保留什么 —— 合并重复的、删过时的，保留使用者口味/常出现的 UP/踩过的坑。'
      + '压完还是 over=true 就再压一次。',
    parameters: {
      text: { type: 'string', description: '压缩后的记忆全文（不要超过 2000 字）' },
    },
    async execute(args) {
      return safe(writeMemory(args.text))
    },
  })

  /* ── 用浏览器看页面（弹幕 / 字幕 / 画面） ── */

  tool({
    name: 'acfun_pulse',
    description: '把**弹幕的时间戳**算成一条热度曲线：哪几秒/哪几分钟最热闹（带占比）、'
      + '哪几段冷场、观众反复在说哪几个词（带第一次出现的时间）。'
      + '比一串散弹幕更能说明"这条到底戳没戳到人" —— 判断值不值得看时优先用它。'
      + 'v0.4.4 起走弹幕接口（快、全量）；接口失败才退回浏览器读页面。'
      + '⚠️ 冷场 ≠ 视频无聊；弹幕是观众说的话，不是视频内容。',
    parameters: {
      ac: { type: 'number', description: 'ac 号' },
      bucketSec: { type: 'number', description: '每格多少秒，默认 30' },
      topPeaks: { type: 'number', description: '给几个最热闹的段落，默认 4' },
      minGapSec: { type: 'number', description: '连续多少秒没弹幕算冷场，默认 90' },
      terms: { type: 'number', description: '给几个高频词，默认 8' },
      includeCurve: { type: 'boolean', description: '是否返回逐格原始计数（默认不返回，省地方）' },
      part: { type: 'number', description: '第几个分P（默认 1）' },
    },
    async execute(args) {
      const ac = num(args.ac)
      if (!ac) throw new Error('需要 ac 号')
      const r = await buildPulse(ac, args)
      if (!r.ok) return safe({ ok: false, ac, error: r.error, title: r.title || '' })
      const pulse = r.pulse
      return safe({
        ok: pulse.ok,
        ac,
        title: r.title,
        source: r.source,
        elapsedMs: r.elapsedMs,
        part: r.part,
        parts: r.parts,
        ...pulse,
        hint: pulse.ok
          ? '拿这条曲线去跟日报里"为什么值得"对照：峰值在哪儿、观众在聊什么。'
            + '引用时要说清是**弹幕**，不是视频内容。'
            + (pulse.coverage?.percent !== null && pulse.coverage?.percent < 80
              ? '⚠️ 覆盖率不高，别把峰值当成全片峰值。'
              : '')
          : '',
      })
    },
  })

  tool({
    name: 'acfun_danmaku',
    description: '读一个 A站 视频的**弹幕原文**（带时间戳）。'
      + 'v0.4.4 起走弹幕接口（快、全量）；接口失败才退回浏览器读页面（那时才有字幕/正在飘的弹幕）。'
      + '弹幕是观众说的话，不是视频内容 —— 引用时要说清来源。',
    parameters: {
      ac: { type: 'number', description: 'ac 号' },
      limit: { type: 'number', description: '最多返回几条弹幕，默认 40' },
      keepMerged: { type: 'boolean', description: '是否保留被 A站 合并的重复弹幕（仅浏览器兜底时有效）' },
      part: { type: 'number', description: '第几个分P（默认 1）' },
    },
    async execute(args) {
      const ac = num(args.ac)
      if (!ac) throw new Error('需要 ac 号')
      const limit = Math.max(1, Math.min(num(args.limit) || 40, 200))
      let dm = null
      try {
        dm = await danmakuList(acfun(), ac, { part: num(args.part) || 1 })
      } catch (e) {
        log(`弹幕接口没取到 ac${ac}（${String(e?.message ?? e)}）→ 退回浏览器读页面`)
      }
      if (dm) {
        return safe({
          ok: true,
          ac,
          title: dm.title,
          source: 'api',
          count: dm.list.length,
          total: dm.total,
          part: dm.part,
          parts: dm.parts,
          elapsedMs: 0,
          list: dm.list.slice(0, limit),
          note: dm.list.length ? '' : '接口说这条没有弹幕（可能关了弹幕、或太新还没人发）',
        })
      }
      const r = await inspectVideoPage(ac, {
        keepMerged: Boolean(args.keepMerged),
        wantScreenshot: false,
        log: (m) => log(m),
      })
      if (!r.ok) return safe({ ok: false, ac, error: r.error, title: r.title || '' })
      return safe({
        ok: true,
        ac,
        title: r.title,
        source: 'browser',
        count: r.danmaku.length,
        elapsedMs: r.elapsedMs,
        subtitle: r.subtitle || '',
        flying: r.flying || [],
        list: r.danmaku.slice(0, limit),
        note: r.subtitle ? '' : '这条没有字幕（A站 的 .subtitle 是空的）—— 只有弹幕能看',
      })
    },
  })

  tool({
    name: 'acfun_screenshot',
    description: '用浏览器打开 A站 视频页并**截一张图**（返回 PNG 的 base64）。'
      + '想知道"这条到底拍了什么"时用 —— 画面能说明标题和简介说不了的事。'
      + '⚠️ 每次约 10–15 秒，挑准了再用。',
    parameters: {
      ac: { type: 'number', description: 'ac 号' },
    },
    async execute(args) {
      const ac = num(args.ac)
      if (!ac) throw new Error('需要 ac 号')
      const r = await inspectVideoPage(ac, { wantScreenshot: true, log: (m) => log(m) })
      if (!r.ok) return safe({ ok: false, ac, error: r.error })
      return safe({
        ok: true,
        ac,
        title: r.title,
        elapsedMs: r.elapsedMs,
        danmakuCount: r.danmaku.length,
        // 截图可能很大，别塞进工具结果里 —— 给个提示，让模型用 danmaku 工具看内容
        imageBytes: r.screenshot ? Math.round(r.screenshot.length * 0.75) : 0,
        screenshot: r.screenshot,
        note: '这是页面截图（base64 PNG）。想读文字用 acfun_danmaku。',
      })
    },
  })

  /* ── 发评论（唯一的写操作，七道闸） ── */

  tool({
    name: 'acfun_comment',
    description: '在 A站 视频下发一条评论并 @ 使用者（**唯一的写操作**）。'
      + '七道闸按顺序全过才发：总开关开着 / 有登录态 / 填了 @ 谁 / 这一轮没发满 / 今天没发满 / '
      + '这条在今天的日报里 / 这个视频从没发过。任何一项说不清就不发，并告诉你卡在哪一道。'
      + '发完会去评论列表复核，但**"没看到"不等于"没发出去"**（可能还在审核）—— 别写"已确认发出"。',
    parameters: {
      ac: { type: 'number', description: 'ac 号（必须在今天的日报里挑过）' },
      text: { type: 'string', description: '评论正文（不要自己写 @，宿主会拼）' },
      dryRun: { type: 'boolean', description: 'true = 只过闸看会不会被挡，不真发（推荐先跑一次）' },
    },
    async execute(args) {
      const c = cfg()
      const ac = num(args.ac)
      const text = String(args.text || '').trim()
      if (!ac) throw new Error('需要 ac 号')
      if (!text) throw new Error('评论正文不能为空')
      const pickedToday = pickedAcsToday()
      const sentThisRound = commentsToday().length ? roundSentCount() : 0

      if (args.dryRun) {
        const g = checkGate({ cfg: c, ac, text, pickedToday, sentThisRound })
        return safe({ ok: true, dryRun: true, wouldSend: g.ok, gate: g.gate, why: g.why || '', text: g.text || '', chars: g.chars ?? 0 })
      }

      const r = await sendComment({
        client: acfun(),
        cfg: c,
        ac,
        text,
        pickedToday,
        sentThisRound,
        send: (id, body) => postComment(acfun(), { ac: id, text: body }),
        verify: (id, body) => verifyComment(acfun(), { ac: id, text: body }),
        // 线上查重：台账可能漏记，所以发之前再问一次"我到底在不在这个视频下说过话"
        checkRemote: () => checkRemoteDuplicate({
          fetchComments: (id) => comments(acfun(), { ac: id, page: 1, pageSize: 50, sortType: 1 }),
          ac,
          me: myNameFromCookie(c.cookie),
        }),
      })
      if (r.ok) log(`评论已发出：ac${ac}（${r.chars} 字，复核 ${r.verified ? '看到了' : '没看到'}）`)
      else log(`评论被挡：ac${ac} · ${r.gate} · ${r.why}`)
      return safe({ ...r, budget: commentBudget(c) })
    },
  })

  tool({
    name: 'acfun_comment_status',
    description: '看评论额度与台账：今天还能发几条、发过哪几条、被闸挡掉的是为什么。'
      + '发评论之前先看一眼，别撞额度。',
    parameters: {},
    async execute() {
      const c = cfg()
      return safe({
        ok: true,
        enabled: Boolean(c.autoComment),
        loggedIn: looksLoggedIn(c.cookie),
        mentionName: String(c.mentionName || ''),
        commentLength: String(c.commentLength || 'medium'),
        lengthLimit: COMMENT_LIMITS[String(c.commentLength || 'medium')] ?? COMMENT_LIMITS.medium,
        perRound: num(c.commentPerRound),
        budget: commentBudget(c),
        sentToday: commentsToday().map((x) => ({ ac: x.ac, chars: x.len, at: x.at })),
        recent: recentComments(10).map((x) => ({
          day: x.day, ac: x.ac, state: x.state, chars: x.len,
          text: String(x.text || '').slice(0, 80), why: x.why || '',
        })),
        note: '「被挡」的也会记一笔 —— 那是它想发但被闸拦住的证据，不是发失败的评论。',
      })
    },
  })

  /* ── 思考与成长：判断账本 ── */

  tool({
    name: 'acfun_growth',
    description: '看我的判断账本和成长阶段：哪些判断站住了、哪些被推翻、我认下了什么。'
      + '**每轮开始先读它** —— 固化的立场会影响这一轮怎么挑。',
    parameters: {},
    async execute() {
      const g = readGrowth()
      return safe({
        ok: true,
        brief: growthBrief(),
        stage: g.stage,
        claims: g.claims.length,
        stances: stances().map((c) => ({ id: c.id, text: c.text, held: c.held })),
      })
    },
  })

  tool({
    name: 'acfun_claim_add',
    description: '记一条判断（表态）：我以为什么、凭什么。'
      + '⚠️ **没被检验过的判断只是"我猜的"** —— 记下来之后要真的去看，然后用 acfun_claim_check 检验它。',
    parameters: {
      text: { type: 'string', description: '判断本身（一句话，如「这个 UP 的搬运不值得挑」）' },
      basis: { type: 'string', description: '当时凭什么（看到了什么）' },
      ac: { type: 'number', description: '跟哪个视频有关（可选）' },
    },
    async execute(args) {
      return safe(addClaim({ text: args.text, basis: args.basis, ac: num(args.ac) }))
    },
  })

  tool({
    name: 'acfun_claim_check',
    description: '检验一条判断（撞上）：后来发生了什么，它站住了还是被打脸了。'
      + `一条判断要被检验 ≥${SOLID_THRESHOLD} 次还站得住，才固化成立场。`
      + '**这是成长的唯一来源** —— 没检验过的判断永远只是猜的。'
      + 'id 记不住可以传判断原文的一段。',
    parameters: {
      id: { type: 'string', description: '判断编号（如 cixxx）或原文片段' },
      held: { type: 'boolean', description: 'true=站住了 / false=被打脸了' },
      note: { type: 'string', description: '后来发生了什么（凭据）' },
    },
    async execute(args) {
      return safe(checkClaim({ id: args.id, held: args.held === true, note: args.note }))
    },
  })

  tool({
    name: 'acfun_claim_revise',
    description: '改写一条被打脸的判断（落差之后重写）。改写过会回到"猜的"，要重新检验才算数。',
    parameters: {
      id: { type: 'string', description: '判断编号或原文片段' },
      text: { type: 'string', description: '改写后的判断' },
      why: { type: 'string', description: '为什么改（一句话）' },
    },
    async execute(args) {
      return safe(reviseClaim({ id: args.id, text: args.text, why: args.why }))
    },
  })

  tool({
    name: 'acfun_growth_compress',
    description: `判断账本超 ${CLAIM_LIMIT} 条时用：只留站住的 + 最近几条还没验的，其余丢掉。`
      + 'stance（立场）不会被清掉。',
    parameters: {
      keepGuesses: { type: 'number', description: '保留几条还没检验的（默认 10）' },
    },
    async execute(args) {
      return safe(compactGrowth({ keepGuesses: num(args.keepGuesses) || 10 }))
    },
  })

  tool({
    name: 'acfun_growth_status',
    description: '看成长的原始统计（阶段、各档判断数、上限），不含账本正文。',
    parameters: {},
    async execute() {
      return safe({
        ok: true,
        stage: readGrowth().stage,
        solid: stances().length,
        stanceLimit: STANCE_LIMIT,
        claimLimit: CLAIM_LIMIT,
        solidThreshold: SOLID_THRESHOLD,
      })
    },
  })

  tool({
    name: 'acfun_run',
    description: '**立刻跑一轮**（不等窗口）：起一个 headless 会话，把章程和候选清单交给它去刷、写日报。',
    parameters: {},
    async execute() {
      const r = await runRound('manual')
      return safe({ ok: r.started, ...r, report: reportPath() })
    },
  })

  tool({
    name: 'acfun_recap',
    description: '回顾最近几天的日报：一共挑了几条、哪个 UP 被挑中最多、哪个频道/关注词最常出现，逐条列出来。'
      + '只读本地已有的日报文本 —— 不重新抓 A站，也不花钱。',
    parameters: {
      days: { type: 'number', description: '最近多少天（含今天），默认 7，最多 60' },
      markdown: { type: 'boolean', description: '要不要带上渲染好的 markdown（默认带）' },
    },
    async execute(args) {
      const r = buildRecap(num(args.days) || 7)
      return safe({
        ok: true,
        from: r.from, to: r.to, days: r.days,
        daysWithItems: r.daysWithItems,
        missingDays: r.missingDays.length,
        summary: r.summary,
        items: r.items.map((x) => ({
          day: x.day, ac: x.ac, title: x.title, up: x.up, channel: x.channel,
        })),
        markdown: args.markdown === false ? undefined : r.markdown,
        note: '这是从本地日报文本里重新汇总出来的 —— 只统计日报里真的写了的。',
      })
    },
  })

  tool({
    name: 'acfun_growth_bootstrap',
    description: '让判断账本**脱离模型也能真正运转**：从已有日报里按"过去下判断 / 后来检验"的口径'
      + '写几条判断并检验一次，再拿今天的 UP 去撞已有判断（攒够 2 次站住才固化）。'
      + '模型连续挂掉时账本也能慢慢长起来。幂等 —— 重复调不会重复下同一条判断。',
    parameters: {
      days: { type: 'number', description: '从最近多少天日报里取材料，默认 30' },
      dryRun: { type: 'boolean', description: 'true = 只返回将要做什么，不真写账本' },
    },
    async execute(args) {
      const days = growthDaysFromReports(num(args.days) || 30)
      const a = analyzeUpPattern(days)
      if (args.dryRun) {
        return safe({
          ok: true, dryRun: true,
          daysWithItems: days.length,
          earlyDays: a.earlyDays, lateDays: a.lateDays,
          candidates: a.claims.map((c) => ({ up: c.up, earlyCount: c.earlyCount, willHold: c.heldLater })),
          why: a.why || '',
        })
      }
      const r = autoGrowthTick()
      return safe({
        ok: true,
        boot: r?.boot || null,
        advance: r?.adv || null,
        brief: growthBrief(),
        note: '账本里的判断都是"过去下、后来验" —— 没被检验的仍是猜的，固化要攒够 2 次站住。',
      })
    },
  })

  tool({
    name: 'acfun_poster',
    description: '把今天的日报变成一张**海报 PNG**（杂志封面风：标题 / UP / 数据 / 一句话排成卡片）。'
      + '这是插件第一次输出**图片**而不是文字。纯 SVG 排版、不下载封面图，'
      + '用本机 Chrome 渲染成 PNG 存到插件家目录。'
      + '⚠️ 需要 Chrome / Edge；约 3–5 秒。没有日报时如实说没有。',
    parameters: {
      day: { type: 'string', description: '哪一天的日报（YYYY-MM-DD），默认今天' },
      picks: { type: 'number', description: '画几条，默认 3，最多 6' },
      fallback: { type: 'boolean', description: '是不是兜底版日报（顶部加个标记）' },
    },
    async execute(args) {
      let day = /^\d{4}-\d{2}-\d{2}$/.test(String(args.day || '')) ? String(args.day) : ''
      if (!day) {
        const n0 = new Date()
        for (let i = 0; i < 30; i += 1) {
          const k = dayKey(new Date(n0.getFullYear(), n0.getMonth(), n0.getDate() - i))
          if (parseReportItems(readReport(k)).length) { day = k; break }
        }
      }
      if (!day) return safe({ ok: false, error: '最近 30 天都没有可画的日报 —— 先跑一轮' })
      const text = readReport(day)
      if (!text.trim()) {
        return safe({ ok: false, error: `${day} 没有日报 —— 先跑一轮再来做海报` })
      }
      const items = itemsFromReport(text, num(args.picks) || 3)
      if (!items.length) {
        return safe({ ok: false, error: `${day} 的日报里没有可画 ac 条目（可能是失败轮），换一天试试` })
      }
      const { svg, width, height, count } = renderPosterSvg({
        day, items, fallback: Boolean(args.fallback),
      })
      const r = await renderSvgToPng(svg, width, height)
      if (!r.ok) return safe({ ok: false, error: r.error, count, svgChars: svg.length })
      // 落盘到家目录的 out/ 下
      const out = join(files().out, `poster-${day}.png`)
      try {
        writeFileSync(out, Buffer.from(r.image, 'base64'))
      } catch (e) {
        return safe({ ok: false, error: 'PNG 生成了但写盘失败：' + String(e?.message ?? e), bytes: r.image.length })
      }
      log(`海报已生成：${out}（${count} 条，${width}×${height}，${r.elapsedMs}ms）`)
      return safe({
        ok: true,
        day, path: out, count, width, height,
        bytes: Math.round(r.image.length * 0.75),
        elapsedMs: r.elapsedMs,
        items: items.map((x) => ({ ac: x.ac, title: x.title, up: x.up })),
        note: '这是**数据摘要海报**，不是视频截图 —— 图里是日报里的标题/UP/数据/一句话。',
      })
    },
  })

  tool({
    name: 'acfun_fallback',
    description: '不调模型，直接用刚抓到的候选写一份**兜底日报**（模型失败时的自动兜底，也可手动触发）。'
      + 'v0.4.4 起会给前几条补上「评论 + 弹幕热度」（走接口，快、全量）。'
      + '会覆盖今天的日报 —— 只在你想放弃模型版、改用数据版时用。',
    parameters: {
      picks: { type: 'number', description: '写几条，默认按设置里的 fallbackPicks' },
      dryRun: { type: 'boolean', description: 'true = 只返回将要写的内容，不真写' },
      noEnrich: { type: 'boolean', description: 'true = 不补评论/弹幕热度（快，但就是纯数据版）' },
    },
    async execute(args) {
      const c = cfg()
      const g = await gather(c)
      const picks = num(args.picks) || num(c.fallbackPicks) || 3
      let extras = {}
      if (c.fallbackEnrich !== false && !args.noEnrich) {
        const chosen = g.candidates.slice(0, Math.max(1, Math.min(picks, 10)))
        try { extras = await enrichFallback(chosen) } catch (e) { log('手动兜底补弹幕/评论失败（照写）：' + String(e?.message ?? e)) }
      }
      const md = renderFallbackReport({
        day: dayKey(),
        candidates: g.candidates,
        limit: picks,
        manual: true,
        notes: g.notes,
        dropped: g.dropped.length,
        calls: g.stats.calls,
        extras,
      })
      if (args.dryRun) {
        return safe({ ok: true, dryRun: true, chars: md.length, wrote: 0, markdown: md })
      }
      const p = writeReport(md)
      log(`手动写了兜底日报：${picks} 条 → ${p}`)
      return safe({ ok: true, dryRun: false, path: p, wrote: picks, chars: md.length, pickedToday: countPickedToday() })
    },
  })

  tool({
    name: 'acfun_status',
    description: '看它今天的状态：跑没跑、挑了几条、日报在哪、下次窗口什么时候开、登录了没有。',
    parameters: {},
    async execute() {
      const c = cfg()
      const st = readState()
      const now = new Date()
      return safe({
        ok: true,
        version: PKG.version || '',
        home: homeDir(),
        today: dayKey(),
        pickedToday: countPickedToday(),
        autoToday: num(st.autoDay === dayKey() ? st.autoCount : 0),
        perDay: num(c.perDay),
        running: Boolean(dutyChild),
        lastRunAt: num(st.lastRunAt) || null,
        lastExitCode: st.lastExitCode ?? null,
        report: reportPath(),
        reports: listReports(10),
        windows: {
          peakValley: Boolean(c.peakValley),
          noon: { ...WINDOWS.noon, open: Boolean(c.noon) && inWindow(now, WINDOWS.noon) },
          night: { ...WINDOWS.night, open: Boolean(c.night) && inWindow(now, WINDOWS.night) },
        },
        loggedIn: looksLoggedIn(c.cookie),
      })
    },
  })

  tool({
    name: 'acfun_config',
    description: '读 / 改「刷A站」的设置。不给 patch 就是读；给了就改（只认默认值里有的字段）。',
    parameters: {
      patch: { type: 'object', additionalProperties: true, description: '要改的字段' },
    },
    async execute(args) {
      if (!args.patch || typeof args.patch !== 'object') {
        return safe({ ok: true, config: cfg(), defaults: DEFAULTS, channels: CHANNELS })
      }
      const next = { ...cfg() }
      const applied = {}
      for (const [k, v] of Object.entries(args.patch)) {
        if (!(k in DEFAULTS)) continue
        next[k] = v
        applied[k] = v
      }
      const saved = writeConfig(next)
      resetClient()
      log('设置已改：' + Object.keys(applied).join(', '))
      return safe({ ok: true, applied, config: saved })
    },
  })

  startScheduler(ctx)
  log(`定时器已挂上（自动刷：${cfg().peakValley ? '开' : '关'}）`)

  /* ─────────────────────────── 设置页的 HTTP 路由 ─────────────────────────── */

  const json = (res, code, obj) => {
    try {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(obj))
    } catch { /* 已经断了 */ }
  }

  const readBody = (req, limit = 256 * 1024) => new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  /** 只接受本机同源：DSH 的 Web 端口是回环地址，但浏览器里任何网页都能向它发请求 */
  const trusted = (req) => {
    const host = String(req.headers?.host || '').toLowerCase()
    const h = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
    if (h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1') return true
    // 非回环：交给宿主的信任栅栏；拿不到就拒绝（安全组件必须 fail-closed）
    try {
      const conn = ctx.get?.('connection')
      if (conn?.requestRejection) {
        const rej = conn.requestRejection({ headers: req.headers })
        return rej === undefined
      }
    } catch { /* 栅栏坏了 ⇒ 拒绝 */ }
    return false
  }

  const handle = async (req, res, url) => {
    const p = url.pathname.replace(/^\/api\/acfun-duty/, '') || '/'
    const method = String(req.method || 'GET').toUpperCase()

    if (p === '/status' && method === 'GET') {
      const c = cfg()
      const st = readState()
      const now = new Date()
      return json(res, 200, {
        ok: true,
        version: PKG.version || '',
        home: homeDir(),
        today: dayKey(),
        pickedToday: countPickedToday(),
        autoToday: num(st.autoDay === dayKey() ? st.autoCount : 0),
        running: Boolean(dutyChild),
        lastRunAt: num(st.lastRunAt) || null,
        lastExitCode: st.lastExitCode ?? null,
        report: reportPath(),
        reports: listReports(14),
        windows: {
          peakValley: Boolean(c.peakValley),
          noon: { ...WINDOWS.noon, open: Boolean(c.noon) && inWindow(now, WINDOWS.noon) },
          night: { ...WINDOWS.night, open: Boolean(c.night) && inWindow(now, WINDOWS.night) },
        },
        loggedIn: looksLoggedIn(c.cookie),
      })
    }

    if (p === '/models' && method === 'GET') {
      return json(res, 200, { ok: true, ...(await listModelCatalog()) })
    }

    if (p === '/config' && method === 'GET') {
      return json(res, 200, {
        ok: true, config: cfg(), defaults: DEFAULTS,
        channels: CHANNELS, sorts: SEARCH_SORTS, periods: RANK_PERIODS,
        commentLimits: COMMENT_LIMITS,
      })
    }

    if (p === '/config' && method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch {
        return json(res, 400, { ok: false, error: '请求体不是 JSON' })
      }
      const next = { ...cfg() }
      const applied = {}
      for (const [k, v] of Object.entries(body || {})) {
        if (!(k in DEFAULTS)) continue
        next[k] = v
        applied[k] = v
      }
      try {
        const saved = writeConfig(next)
        resetClient()
        log('设置已改（设置页）：' + Object.keys(applied).join(', '))
        return json(res, 200, { ok: true, applied, config: saved })
      } catch (e) {
        return json(res, 500, { ok: false, error: '写不进配置：' + String(e?.message ?? e) })
      }
    }

    if (p === '/run' && method === 'POST') {
      const r = await runRound('manual')
      return json(res, 200, { ok: r.started, ...r })
    }

    if (p === '/stop' && method === 'POST') {
      return json(res, 200, { ok: true, killed: killDuty('使用者点了「停掉这一轮」') })
    }

    /**
     * 回顾（设置页「回顾」页签用）。纯本地，不发网络请求。
     * `days` 默认 7，夹在 1..60。
     */
    if (p === '/recap' && method === 'GET') {
      const r = buildRecap(num(url.searchParams.get('days')) || 7)
      return json(res, 200, { ok: true, ...r })
    }

    /**
     * 弹幕热度（设置页「弹幕」页签用，v0.4.4）。
     * POST { ac, bucketSec?, topPeaks?, minGapSec?, terms? }
     * → 走弹幕接口（快、全量），接口失败才退回浏览器。
     * 还回一小段弹幕原文（sample，最多 40 条）给页面显示。
     */
    if (p === '/pulse' && method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch { return json(res, 400, { ok: false, error: '请求体不是 JSON' }) }
      const ac = num(body.ac)
      if (!ac) return json(res, 400, { ok: false, error: '需要一个 ac 号' })
      try {
        const r = await buildPulse(ac, body)
        if (!r.ok) return json(res, 200, { ok: false, ac, error: r.error })
        return json(res, 200, {
          ok: true,
          ac,
          title: r.title,
          source: r.source,
          elapsedMs: r.elapsedMs,
          durationSec: r.durationSec,
          part: r.part,
          parts: r.parts,
          ...r.pulse,
          sample: (r.list || []).slice(0, 40).map((x) => ({ time: x.time, text: x.text })),
        })
      } catch (e) {
        log('弹幕热度路由出错：' + String(e?.message ?? e))
        return json(res, 200, { ok: false, ac, error: String(e?.message ?? e) })
      }
    }

    /** 生成海报 PNG（设置页顶部「今日海报」用）。纯本地渲染，写进家目录 out/。 */
    if (p === '/poster' && method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch { body = {} }
      // 不传 day ⇒ 自动选最近一份有内容的日报（今天常是空的，死盯今天会"看不到"）
      let day = /^\d{4}-\d{2}-\d{2}$/.test(String(body.day || '')) ? String(body.day) : ''
      if (!day) {
        const now0 = new Date()
        for (let i = 0; i < 30; i += 1) {
          const k = dayKey(new Date(now0.getFullYear(), now0.getMonth(), now0.getDate() - i))
          if (parseReportItems(readReport(k)).length) { day = k; break }
        }
      }
      if (!day) return json(res, 200, { ok: false, error: '最近 30 天都没有可画日报 —— 先跑一轮' })
      const text = readReport(day)
      if (!text.trim()) return json(res, 200, { ok: false, error: `${day} 没有日报` })
      const items = itemsFromReport(text, num(body.picks) || 3)
      if (!items.length) return json(res, 200, { ok: false, error: '日报里没有可画的 ac 条目' })
      const { svg, width, height, count } = renderPosterSvg({ day, items, fallback: Boolean(body.fallback) })
      const r = await renderSvgToPng(svg, width, height)
      if (!r.ok) return json(res, 200, { ok: false, error: r.error })
      const out = join(files().out, `poster-${day}.png`)
      try { writeFileSync(out, Buffer.from(r.image, 'base64')) }
      catch (e) { return json(res, 200, { ok: false, error: '写盘失败：' + String(e?.message ?? e) }) }
      log(`海报已生成：${out}（${count} 条）`)
      return json(res, 200, { ok: true, day, path: out, count, width, height, bytes: Math.round(r.image.length * 0.75) })
    }

    /** 直接返回 PNG 字节（给 <img src> 用） */
    if (p === '/poster.png' && method === 'GET') {
      const day = String(url.searchParams.get('day') || '')
      const file = /^\d{4}-\d{2}-\d{2}$/.test(day) ? join(files().out, `poster-${day}.png`) : ''
      try {
        const buf = readFileSync(file)
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        res.end(buf)
      } catch {
        res.writeHead(404); res.end()
      }
      return
    }

    if (p === '/report' && method === 'GET') {
      const day = String(url.searchParams.get('day') || dayKey())
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { ok: false, error: 'day 格式应为 YYYY-MM-DD' })
      return json(res, 200, { ok: true, day, path: reportPath(day), text: readReport(day) })
    }

    if (p === '/growth' && method === 'GET') {
      const g = readGrowth()
      return json(res, 200, {
        ok: true,
        brief: growthBrief(),
        stage: g.stage,
        claims: g.claims.length,
        stances: stances().map((c) => ({ id: c.id, text: c.text, held: c.held })),
        solidThreshold: SOLID_THRESHOLD,
        claimLimit: CLAIM_LIMIT,
      })
    }

    /**
     * 评论额度与台账（设置页「互动」页签用）。
     * ⚠️ 这里回的是**台账**，不是"我保证发成功过"—— `state` 分 posted / blocked / failed，
     *    blocked 是"想发但被闸拦住"，和发失败是两件事。
     */
    if (p === '/comments' && method === 'GET') {
      const c = cfg()
      return json(res, 200, {
        ok: true,
        enabled: Boolean(c.autoComment),
        loggedIn: looksLoggedIn(c.cookie),
        mentionName: String(c.mentionName || ''),
        commentLength: String(c.commentLength || 'medium'),
        lengthLimit: COMMENT_LIMITS[String(c.commentLength || 'medium')] ?? COMMENT_LIMITS.medium,
        perRound: num(c.commentPerRound),
        budget: commentBudget(c),
        sentToday: commentsToday().map((x) => ({ ac: x.ac, chars: x.len, at: x.at })),
        recent: recentComments(20).map((x) => ({
          day: x.day, ac: x.ac, state: x.state, chars: x.len,
          text: String(x.text || '').slice(0, 120), why: x.why || '',
        })),
        path: files().comments,
      })
    }

    if (p === '/browser' && method === 'GET') {
      return json(res, 200, { ok: true, ...browserAvailable() })
    }

    if (p === '/memory' && method === 'GET') {
      const text = readMemory()
      const chars = charCount(text)
      return json(res, 200, {
        ok: true,
        text,
        chars,
        limit: MEMORY_LIMIT,
        over: chars > MEMORY_LIMIT,
        path: join(homeDir(), 'memory.md'),
      })
    }

    if (p === '/log' && method === 'GET') {
      return json(res, 200, { ok: true, text: tailLog(120), path: files().log })
    }

    if (p === '/probe' && method === 'POST') {
      // 连通性自检：只打一条只读接口，确认这台机器现在能连上 A站
      try {
        const r = await rank(acfun(), { channelId: 0, period: 'DAY' })
        return json(res, 200, { ok: true, sample: r.list[0]?.title || '', count: r.list.length })
      } catch (e) {
        return json(res, 200, { ok: false, error: String(e?.message ?? e), code: e?.code || '' })
      }
    }

    if (p === '/seen' && method === 'GET') {
      const seen = readSeen()
      return json(res, 200, {
        ok: true,
        today: Object.keys(seenToday()).length,
        days: Object.keys(seen).sort().slice(-14),
      })
    }

    /* ── 扫码登录：三步握手 ── */

    if (p === '/qr/start' && method === 'POST') {
      const r = await qr.start()
      return json(res, 200, r)
    }

    if (p === '/qr/poll' && method === 'GET') {
      const key = String(url.searchParams.get('key') || '')
      if (!key) return json(res, 400, { ok: false, why: '缺少 key' })
      // ⚠️ 这一步在没人扫码时会挂满 ~120 秒 —— 这是 A站 长轮询的正常行为，不是卡住
      const r = await qr.poll(key)
      return json(res, 200, r)
    }

    if (p === '/qr/save' && method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch {
        return json(res, 400, { ok: false, why: '请求体不是 JSON' })
      }
      const r = qr.save(String(body.key || ''))
      if (!r.ok) return json(res, 200, r)
      try {
        saveCookie(r.cookie, r.account)
      } catch (e) {
        return json(res, 500, { ok: false, why: '存不进配置：' + String(e?.message ?? e) })
      }
      // 立刻验一下这份 cookie 到底能不能用（只读接口，不会发评论）
      let verify = null
      try {
        const me = await rank(acfun(), { channelId: 0, period: 'DAY' })
        verify = { ok: true, sample: me.list[0]?.title || '' }
      } catch (e) {
        verify = { ok: false, error: String(e?.message ?? e) }
      }
      return json(res, 200, { ok: true, account: r.account, verify, loggedIn: true })
    }

    if (p === '/qr/drop' && method === 'POST') {
      let body = {}
      try { body = JSON.parse((await readBody(req)) || '{}') } catch { body = {} }
      qr.drop(String(body.key || ''))
      return json(res, 200, { ok: true })
    }

    if (p === '/logout' && method === 'POST') {
      try {
        saveCookie('', null)
        return json(res, 200, { ok: true })
      } catch (e) {
        return json(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    }

    return json(res, 404, { ok: false, error: '没有这个接口：' + p })
  }

  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/api/acfun-duty',
      handler: async (req, res) => {
        if (!trusted(req)) {
          json(res, 403, { ok: false, error: '只接受本机同源请求' })
          return
        }
        try {
          await handle(req, res, new URL(req.url, 'http://127.0.0.1'))
        } catch (e) {
          log('HTTP 路由出错：' + String(e?.message ?? e))
          json(res, 500, { ok: false, error: String(e?.message ?? e) })
        }
      },
    }), 'acfun-scroll: /api/acfun-duty 路由')
  } catch (e) {
    log('HTTP 路由没挂上：' + String(e?.message ?? e))
  }

  ctx.effect(() => () => {
    if (dutyWatchdog) { clearTimeout(dutyWatchdog); dutyWatchdog = null }
    try { dutyChild?.kill() } catch { /* 已经没了 */ }
    dutyChild = null
  }, 'acfun-scroll: 收子进程')
}
