/**
 * lib/browser.mjs —— 用 headless Chrome 看 A站 视频页（弹幕 / 字幕 / 截图）
 * ============================================================================
 * 🔴 为什么要有这个（2026-12-10 用户点醒）：
 *    A站 的弹幕接口 `new-danmaku/list` 无论怎么传参都回 `result:21 参数格式错误`，
 *    字幕接口根本不存在（试了十来条路径全 404）。**但它们就在页面上** ——
 *    用浏览器打开视频页，弹幕是 `.danmaku-item` 元素（带时间戳），
 *    字幕是 `.subtitle .text`。既然接口拿不到，就**去看页面**。
 *
 * 怎么做：起一个 headless Chrome（带 CDP 调试端口），新开标签打开视频页，
 *   等播放器把弹幕铺上来，然后从 DOM 里读。
 *
 * ⚠️ 三个实测出来的坑：
 *   1. 必须等够时间 —— 弹幕是播放器初始化后才铺的，2 秒内什么都读不到（实测约 10 秒才稳）
 *   2. 弹幕元素的 textContent 里混着「复制 / 举报 / 屏蔽关键词 / 保护」这些按钮文字，
 *      要按行切掉，只留 `时间 + 内容`
 *   3. 同一条弹幕可能被 A站 合并（class 带 `danmaku-merged`，文本带 `[重复弹幕过滤]`），
 *      可以按需过滤掉
 * ============================================================================
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/** 常见的 Chrome / Edge 位置（Windows / macOS / Linux 都试一遍） */
function findBrowser() {
  const env = process.env
  const candidates = [
    env.DSH_ACFUN_CHROME,                       // 使用者手填
    join(env['ProgramFiles'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['LOCALAPPDATA'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const p of candidates) {
    try { if (p && existsSync(p)) return p } catch { /* 下一个 */ }
  }
  return ''
}

/** 一个极小的 CDP 客户端（只做我们要的几件事） */
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.id = 0
    this.pending = new Map()
  }
  open(timeoutMs = 15000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP 连接超时')), timeoutMs)
      this.ws.onopen = () => { clearTimeout(timer); res() }
      this.ws.onerror = () => { clearTimeout(timer); rej(new Error('CDP 连接失败')) }
      this.ws.onmessage = (ev) => {
        let m
        try { m = JSON.parse(ev.data) } catch { return }
        if (m.id && this.pending.has(m.id)) {
          const { res: r, rej: j } = this.pending.get(m.id)
          this.pending.delete(m.id)
          m.error ? j(new Error(m.error.message || JSON.stringify(m.error))) : r(m.result)
        }
      }
    })
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e) { rej(e); return }
      const t = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(`CDP ${method} 超时`)) }
      }, timeoutMs)
      // 注意：这个定时器**不能** unref —— 它要靠自己把 promise 了结掉
    })
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面脚本报错')
    return r?.result?.value
  }
  close() { try { this.ws.close() } catch { /* 已经关了 */ } }
}

/**
 * 等一会儿。
 * ⚠️ 这里**不能** unref()：unref 的定时器不维持事件循环，await 它时如果循环空了，
 *    promise 就永远不 resolve（实测报 "Detected unsettled top-level await"）。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 等 CDP 端点起来 */
async function waitEndpoint(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await sleep(300)
  }
  return false
}

/**
 * 打开一个 A站 视频页并抓取内容。
 *
 * @returns {Promise<{ok:boolean, title?:string, danmaku?:object[], subtitle?:string,
 *   durationSec?:number, screenshot?:string, error?:string, elapsedMs?:number}>}
 */
export async function inspectVideoPage(ac, {
  wantScreenshot = false,
  waitMs = 12000,
  keepMerged = false,
  timeoutMs = 60000,
  log = () => {},
} = {}) {
  const id = Number(ac)
  if (!id) return { ok: false, error: '需要 ac 号' }
  const exe = findBrowser()
  if (!exe) {
    return {
      ok: false,
      error: '找不到 Chrome / Edge —— 看弹幕和画面要用浏览器。可以装一个 Chrome，'
        + '或把浏览器路径填进环境变量 DSH_ACFUN_CHROME。',
    }
  }

  const t0 = Date.now()
  const port = 9200 + Math.floor(Math.random() * 500)
  const profile = join(tmpdir(), `acfun-scroll-chrome-${port}`)
  let child = null
  let cdp = null
  try {
    try { mkdirSync(profile, { recursive: true }) } catch { /* 建不了就让它自己建 */ }
    child = spawn(exe, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
      '--mute-audio', '--disable-extensions', '--disable-background-networking',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--window-size=1280,800',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => { /* 下面 waitEndpoint 会失败，统一报错 */ })

    const up = await waitEndpoint(port, 20000)
    if (!up) return { ok: false, error: '浏览器起来了但调试端口没响应（可能被安全软件拦了）' }

    // 新开一个标签打开视频页
    const url = `https://www.acfun.cn/v/ac${id}`
    const tabRes = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
    const tab = await tabRes.json()
    if (!tab?.webSocketDebuggerUrl) return { ok: false, error: '开不了新标签' }

    cdp = new Cdp(tab.webSocketDebuggerUrl)
    await cdp.open()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')

    // 等播放器把弹幕铺上来（实测约 10 秒才稳）
    await sleep(Math.max(2000, waitMs))

    const title = await cdp.eval('document.title').catch(() => '')
    const hasVideo = await cdp.eval('document.querySelectorAll("video").length').catch(() => 0)
    if (!hasVideo) {
      return {
        ok: false,
        error: '页面里没有播放器 —— 可能视频不存在、被删了，或者被风控拦了（要登录/验证码）',
        title,
      }
    }

    // 弹幕：textContent 里混着按钮文字，按行切
    const raw = await cdp.eval(`
      [...document.querySelectorAll('.danmaku-item')].map(e => ({
        cls: e.className,
        lines: (e.textContent || '').split('\\n').map(s => s.trim()).filter(Boolean),
      }))
    `).catch(() => [])

    // 正在画面上飘的那几条（.danmaku-item-move）没有时间标签 —— 单独抓一次，
    // 它们代表"此刻屏幕上在飘什么"，本身就有信息量。
    const flying = await cdp.eval(`
      [...document.querySelectorAll('.danmaku-item-move')]
        .map(e => (e.textContent || '').trim())
        .filter(Boolean)
    `).catch(() => [])

    const NOISE = new Set(['复制', '举报', '屏蔽关键词', '取消屏蔽', '保护'])
    const danmaku = []
    for (const item of Array.isArray(raw) ? raw : []) {
      const merged = /danmaku-merged/.test(item.cls || '')
      if (merged && !keepMerged) continue
      // 形状：['00:17', '内容', '复制', '举报', ...]
      const time = item.lines.find((s) => /^\d{1,2}:\d{2}$/.test(s)) || ''
      const text = item.lines
        .filter((s) => !/^\d{1,2}:\d{2}$/.test(s) && !NOISE.has(s))
        .join(' ')
        .replace(/^\[重复弹幕过滤\]/, '')
        .trim()
      if (!text) continue
      danmaku.push({ time, text, merged, flying: !time })
    }

    // 字幕：A站 的容器是 .subtitle .text
    const subtitle = await cdp.eval(`
      (() => {
        const el = document.querySelector('.subtitle .text, .subtitle')
        return el ? (el.textContent || '').trim() : ''
      })()
    `).catch(() => '')

    /**
     * 视频总时长（秒）—— 弹幕热度曲线要按它分桶。
     *
     * 三个来源按可靠度排：`<video>.duration`（最准，但播放器可能还没读到元数据）→
     * 页面上写着时长的元素 → 0（交给 pulse 按"最后一条弹幕"估，并**标明是估的**）。
     * ⚠️ 别把 0 当成"时长为 0"：pulse 里 0 就是"不知道"。
     */
    const durationSec = await cdp.eval(`
      (() => {
        const v = document.querySelector('video')
        if (v && Number.isFinite(v.duration) && v.duration > 1) return Math.round(v.duration)
        const pick = (sel) => {
          const el = document.querySelector(sel)
          const t = el ? (el.textContent || '').trim() : ''
          const m = /^(?:(\\d{1,2}):)?(\\d{1,2}):(\\d{2})$/.exec(t)
          if (!m) return 0
          return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3])
        }
        for (const sel of ['.duration', '.video-duration', '.player-duration', '.time-total']) {
          const n = pick(sel)
          if (n > 1) return n
        }
        return 0
      })()
    `).catch(() => 0)

    // 截图（可选）：截整个视口
    let screenshot = ''
    if (wantScreenshot) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, 30000).catch(() => null)
      if (shot?.data) screenshot = shot.data
    }

    return {
      ok: true,
      title: String(title || '').replace(/\s*-\s*AcFun.*$/i, '').trim(),
      danmaku,
      flying: (Array.isArray(flying) ? flying : []).filter(Boolean).slice(0, 20),
      subtitle: String(subtitle || ''),
      durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
      screenshot,
      elapsedMs: Date.now() - t0,
    }
  } catch (e) {
    log('浏览器抓取失败：' + String(e?.message ?? e))
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    try { cdp?.close() } catch { /* 忽略 */ }
    try { child?.kill() } catch { /* 已经没了 */ }
    // 等一会儿再删 profile，不然 Chrome 还在写
    await sleep(500)
    try { rmSync(profile, { recursive: true, force: true }) } catch { /* 删不掉就留着 */ }
  }
}

/**
 * 把一段 SVG 渲染成 PNG（base64），返回像素尺寸。
 *
 * 🔴 为什么要走浏览器而不是 sharp/canvas：这台机器零 npm 依赖，
 *    但已经有 Chrome（读弹幕就在用）—— 复用它，不引入任何包。
 *    做法：把 SVG 内联进一个 data URL（不落盘、不碰文件系统），
 *    设 viewport 为 SVG 尺寸，`Page.captureScreenshot` 截全页。
 *
 * @param {string} svg   完整 `<svg ...>...</svg>`
 * @param {number} width
 * @param {number} height
 * @returns {Promise<{ok:boolean, image?:string, width?:number, height?:number, error?:string, elapsedMs?:number}>}
 */
export async function renderSvgToPng(svg, width, height) {
  const t0 = Date.now()
  const exe = findBrowser()
  if (!exe) return { ok: false, error: '找不到 Chrome / Edge —— 生成海报要用到它' }
  if (!svg || !width || !height) return { ok: false, error: 'SVG 或尺寸为空' }

  const port = 9900 + Math.floor(Math.random() * 500)
  const profile = join(tmpdir(), `acfun-poster-${port}`)
  let child = null
  let cdp = null
  try {
    mkdirSync(profile, { recursive: true })
    child = spawn(exe, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
      '--mute-audio', '--disable-extensions', '--disable-background-networking',
      `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
      '--force-device-scale-factor=1', `--window-size=${Math.round(width)},${Math.round(height)}`,
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => { /* waitEndpoint 会统一报错 */ })

    if (!(await waitEndpoint(port, 20000))) return { ok: false, error: '浏览器调试端口没响应' }
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json()
    if (!tab?.webSocketDebuggerUrl) return { ok: false, error: '开不了新标签' }
    cdp = new Cdp(tab.webSocketDebuggerUrl)
    await cdp.open()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')

    /**
     * 🔴 实测（2026-12-22）：`--window-size=900,442` 的 headless 窗口，
     *    实际 `window.innerHeight` 只有 **342**（窗口框架吃掉 100px）——
     *    SVG 底部 100px 被 `overflow:hidden` 切掉了：1 条时卡片下半截、"一句话"全看不见。
     *    修法：用 CDP 的 Emulation.setDeviceMetricsOverride 精确设 viewport，
     *    不再依赖 window-size 的"大概值"。
     */
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Math.round(width), height: Math.round(height),
      deviceScaleFactor: 1, mobile: false,
    })

    // SVG 内联进 data URL —— 不落盘。用 encodeURIComponent 处理中文/引号。
    // ⚠️ body 底色必须和 SVG 背景一致：headless 的 viewport 有时比 SVG 略高，
    //    露出来的那一条若是白底，海报底部就会出现一道白边（实测踩到）。
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>*{margin:0;padding:0}html,body{width:${Math.round(width)}px;height:${Math.round(height)}px;overflow:hidden;background:#0c4a6e}body svg{display:block;width:${Math.round(width)}px;height:${Math.round(height)}px}</style></head><body>${svg}</body></html>`
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
    await cdp.send('Page.navigate', { url: dataUrl })
    await sleep(900) // 等字体和布局稳定

    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: false,
      clip: { x: 0, y: 0, width: Math.round(width), height: Math.round(height), scale: 1 },
    }, 30000).catch(() => null)
    if (!shot?.data) return { ok: false, error: '截图失败（Chrome 没返回图片数据）' }
    return { ok: true, image: shot.data, width: Math.round(width), height: Math.round(height), elapsedMs: Date.now() - t0 }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    try { cdp?.close() } catch { /* 忽略 */ }
    try { child?.kill() } catch { /* 忽略 */ }
    await sleep(400)
    try { rmSync(profile, { recursive: true, force: true }) } catch { /* 删不掉就留着 */ }
  }
}

/** 浏览器在不在（设置页自检用） */
export function browserAvailable() {
  const exe = findBrowser()
  return { available: Boolean(exe), path: exe }
}
