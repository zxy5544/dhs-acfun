/**
 * dsh-acfun-scroll —— 浏览器半端（设置里的「刷A站」那一栏）
 * ============================================================================
 * ⚠️ client bundle **不是 ESM**，是自注册脚本：
 *
 *     window.__ModuleLoader__.load({
 *       id: '<包名>',                    // 必须等于 package.json 的 name
 *       factory: (require) => ({ inject: [...], apply(ctx) {...} }),
 *     })
 *
 * 进设置页的写法：slots.inject('settings.section', () => slots.register(
 *   { name: 'settings.section', id: 'acfun-scroll', order: 40, label: '刷A站' },
 *   () => h(Panel),
 * ))
 *
 * 数据全走宿主那半的 /api/acfun-duty/*（只读接口 + 配置读写 + 跑一轮）。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-acfun-scroll',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const API = '/api/acfun-duty'

    const asJson = async (res) => {
      if (res.ok) return res.json()
      const why = res.status === 401 ? '（未登录 / 没权限）' : res.status === 403 ? '（被宿主拦了）' : ''
      throw new Error('HTTP ' + res.status + why)
    }
    const jget = async (p) => asJson(await fetch(API + p, { credentials: 'same-origin' }))
    const jpost = async (p, body) => asJson(await fetch(API + p, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    /**
     * 扫码登录面板。
     *
     * ⚠️ A站 的 scanResult 是**长轮询**：没人扫码时那一个请求会挂满 ~120 秒才回
     *    （实测响应头 120.18 秒才到）。所以这里**不能**用 setInterval 一秒一次硬打，
     *    而是「发一次 → 等它回来 → 再发下一次」。
     *    这也是为什么面板上要写一句「扫完可能要等一会儿才变成已确认」。
     */
    function QrLogin({ loggedIn, onSaved }) {
      const [phase, setPhase] = React.useState('idle') // idle|starting|waiting|scanned|confirmed|saved|expired|error
      const [image, setImage] = React.useState('')
      const [key, setKey] = React.useState('')
      const [why, setWhy] = React.useState('')
      const [account, setAccount] = React.useState(null)
      const [left, setLeft] = React.useState(0)
      const alive = React.useRef(true)
      const keyRef = React.useRef('')

      React.useEffect(() => () => { alive.current = false }, [])

      // 倒计时（只是给人看，不决定轮询节奏）
      React.useEffect(() => {
        if (!left || phase === 'confirmed' || phase === 'saved') return undefined
        const t = setInterval(() => setLeft((n) => (n > 0 ? n - 1 : 0)), 1000)
        t.unref?.()
        return () => clearInterval(t)
      }, [left > 0, phase])

      const start = async () => {
        setPhase('starting'); setWhy(''); setAccount(null); setImage('')
        try {
          const r = await jpost('/qr/start')
          if (!alive.current) return
          if (!r.ok) { setPhase('error'); setWhy(r.why || '没拿到二维码'); return }
          setImage(r.image); setKey(r.key); keyRef.current = r.key
          setLeft(Math.round((r.ttlMs || 120000) / 1000))
          setPhase('waiting')
          loop(r.key)
        } catch (e) { setPhase('error'); setWhy('生成二维码失败：' + e.message) }
      }

      // 一次挂一个请求，回来再问下一次
      const loop = async (k) => {
        while (alive.current && keyRef.current === k) {
          let r
          try {
            r = await jget('/qr/poll?key=' + encodeURIComponent(k))
          } catch (e) {
            if (!alive.current) return
            setPhase('error'); setWhy('轮询失败：' + e.message); return
          }
          if (!alive.current || keyRef.current !== k) return
          if (r.state === 'expired' || r.state === 'gone') {
            setPhase('expired'); setWhy(r.why || '二维码过期了'); return
          }
          if (r.state === 'error') { setPhase('error'); setWhy(r.why || '出错了'); return }
          if (r.state === 'confirmed') {
            setPhase('confirmed')
            setAccount(r.account || null)
            setWhy(r.note || '')
            return
          }
          if (r.state === 'scanned') { setPhase('scanned'); setWhy(r.why || '扫到了，正在确认…') }
          // 其它（waiting / 超时）继续问下一次
        }
      }

      const save = async () => {
        try {
          const r = await jpost('/qr/save', { key: keyRef.current })
          if (!r.ok) { setWhy(r.why || '没存上'); return }
          setPhase('saved')
          setWhy(r.verify?.ok === false ? '存下了，但验的时候连不上 A站：' + (r.verify.error || '') : '存下了 ✓')
          onSaved?.()
        } catch (e) { setWhy('保存失败：' + e.message) }
      }

      const cancel = async () => {
        const k = keyRef.current
        keyRef.current = ''
        setPhase('idle'); setImage(''); setKey('')
        if (k) { try { await jpost('/qr/drop', { key: k }) } catch { /* 忽略 */ } }
      }

      const badge = (() => {
        if (phase === 'saved' || loggedIn) return { text: '已登录', on: true }
        if (phase === 'confirmed') return { text: '扫到了，等你点确认', on: false }
        if (phase === 'scanned') return { text: '已扫码，正在确认…', on: false }
        if (phase === 'waiting') return { text: '等扫码', on: false }
        if (phase === 'expired') return { text: '过期了', on: false }
        if (phase === 'error') return { text: '出错了', on: false }
        return { text: '未登录', on: false }
      })()

      return h('div', { 'data-af-sec': '' },
        h(Row, null,
          h('span', { 'data-af-grow': '', 'data-af-label': '' }, 'A站 登录'),
          h('span', {
            'data-af-pill': '',
            'data-on': badge.on ? '' : undefined,
            'data-off': badge.on ? undefined : '',
          }, badge.text)),

        h('div', { 'data-af-note': '' },
          '扫码只用一次：确认之后 cookie 存在本机的 config.json 里，不上传任何地方。'
          + '只读功能（看榜单/搜索/详情/评论）**不需要登录**；只有发评论才要。'),

        (phase === 'idle' && !loggedIn) ? h(Row, null,
          h('button', { 'data-af-btn': '', 'data-af-primary': '', type: 'button', onClick: start },
            '扫码登录 A站')) : null,

        (phase === 'idle' && loggedIn) ? h(Row, null,
          h('span', { 'data-af-note': '' }, '现在有一份登录凭证。'),
          h('button', { 'data-af-btn': '', type: 'button', onClick: start }, '换一个账号')) : null,

        (phase === 'starting') ? h('div', { 'data-af-note': '' }, '正在向 A站 要二维码…') : null,

        image && (phase === 'waiting' || phase === 'scanned' || phase === 'confirmed') ? h('div', {
          'data-af-sec': '',
          style: { alignItems: 'center', gap: 6 },
        },
          h('img', {
            src: image, alt: 'A站 登录二维码', width: 150, height: 150,
            style: { borderRadius: 8, background: '#fff', padding: 6 },
          }),
          h('div', { 'data-af-note': '' }, '手机 A站 → 我的 → 扫一扫'),
          left > 0 ? h('div', { 'data-af-note': '' }, `还剩约 ${left} 秒`) : null,
        ) : null,

        (phase === 'scanned') ? h('div', { 'data-af-note': '', 'data-warn': '' },
          '扫到了。在手机上点「确认登录」——点完之后这边**可能还要等一会儿**才变成已确认，'
          + '因为 A站 那一步是要等它自己回来的。') : null,

        (phase === 'confirmed') ? h(Row, null,
          h('span', { 'data-af-grow': '', 'data-af-note': '' },
            account?.name ? `扫到的是：${account.name}` : '扫到了'),
          h('button', { 'data-af-btn': '', 'data-af-primary': '', type: 'button', onClick: save },
            '确认，存下这份登录')) : null,

        (phase === 'expired') ? h(Row, null,
          h('span', { 'data-af-grow': '', 'data-af-note': '', 'data-warn': '' },
            why || '二维码过期了'),
          h('button', { 'data-af-btn': '', type: 'button', onClick: start }, '刷新一张')) : null,

        (phase === 'error') ? h('div', { 'data-af-note': '', 'data-bad': '' }, why || '出错了') : null,

        (phase === 'saved') ? h('div', { 'data-af-note': '' }, why || '存下了 ✓') : null,

        (phase !== 'idle' && phase !== 'saved') ? h(Row, null,
          h('button', { 'data-af-btn': '', type: 'button', onClick: cancel }, '取消')) : null,
      )
    }

    const CSS = `
[data-af-page]{display:flex;flex-direction:column;gap:18px;padding:2px 2px 8px;max-width:640px;}
[data-af-sec]{display:flex;flex-direction:column;gap:8px;}
[data-af-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-af-row]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
[data-af-grow]{flex:1;min-width:0;}
[data-af-label]{font-size:13px;}
[data-af-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-af-note][data-warn]{color:#d97706;}
[data-af-note][data-bad]{color:#dc2626;}
[data-af-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;}
[data-af-sw][data-on]{background:#3b82f6;}
[data-af-sw] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;
  transition:left .15s;display:block;}
[data-af-sw][data-on] i{left:19px;}
[data-af-sw][disabled]{opacity:.45;cursor:default;}
[data-af-btn]{font-size:12px;padding:5px 12px;border-radius:7px;cursor:pointer;
  border:1px solid var(--dsw-alias-border,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-elevated,transparent);color:inherit;}
[data-af-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}
[data-af-btn][disabled]{opacity:.45;cursor:default;}
[data-af-btn][data-primary]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-af-btn][data-danger]{color:#dc2626;border-color:rgba(220,38,38,.4);}
[data-af-in]{font-size:13px;padding:5px 9px;border-radius:7px;min-width:0;width:100%;box-sizing:border-box;
  border:1px solid var(--dsw-alias-border,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-input,transparent);color:inherit;font-family:inherit;}
[data-af-in][data-num]{width:76px;}
[data-af-pre]{font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-word;max-height:280px;
  overflow:auto;padding:9px 11px;border-radius:8px;margin:0;
  background:var(--dsw-alias-bg-code,rgba(128,128,128,.1));}
[data-af-pill]{font-size:11px;padding:1px 7px;border-radius:999px;
  background:var(--dsw-alias-bg-code,rgba(128,128,128,.15));}
[data-af-pill][data-on]{background:rgba(34,197,94,.18);color:#16a34a;}
[data-af-pill][data-off]{background:rgba(148,163,184,.2);color:#64748b;}
[data-af-chs]{display:flex;flex-wrap:wrap;gap:6px;}
[data-af-ch]{display:flex;align-items:center;gap:5px;font-size:12px;padding:3px 9px;border-radius:999px;
  cursor:pointer;user-select:none;border:1px solid var(--dsw-alias-border,rgba(128,128,128,.3));
  background:var(--dsw-alias-bg-elevated,transparent);}
[data-af-ch][data-on]{border-color:#3b82f6;background:rgba(59,130,246,.12);}
[data-af-ch] input{width:12px;height:12px;margin:0;accent-color:#3b82f6;}
[data-af-tbl]{width:100%;border-collapse:collapse;font-size:11px;line-height:1.5;}
[data-af-tbl] th{text-align:left;font-weight:600;color:var(--dsw-alias-label-tertiary,#9aa0a6);
  padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border,rgba(128,128,128,.25));}
[data-af-tbl] td{padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border,rgba(128,128,128,.12));
  vertical-align:top;word-break:break-word;}
[data-af-tbl] td[data-st="blocked"]{color:#d97706;}
[data-af-tbl] td[data-st="failed"]{color:#dc2626;}
[data-af-tbl] td[data-st="posted"]{color:#16a34a;}
`

    function Switch({ on, onClick, disabled, label }) {
      return h('button', {
        type: 'button',
        'data-af-sw': '',
        'data-on': on ? '' : undefined,
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': label || '',
        disabled: Boolean(disabled),
        onClick: disabled ? undefined : onClick,
      }, h('i'))
    }

    function Row({ children }) {
      return h('div', { 'data-af-row': '' }, children)
    }

    function Panel() {
      const [cfg, setCfg] = React.useState(null)
      const [meta, setMeta] = React.useState({ channels: {}, sorts: {}, periods: {} })
      const [modelList, setModelList] = React.useState(null) // null = 还没读到；[] = 空的
      const [st, setSt] = React.useState(null)
      const [report, setReport] = React.useState('')
      const [reportDay, setReportDay] = React.useState('')
      const [logText, setLogText] = React.useState('')
      const [memoryText, setMemoryText] = React.useState('')
      const [memoryMeta, setMemoryMeta] = React.useState(null)
      const [growth, setGrowth] = React.useState(null)
      const [commentMeta, setCommentMeta] = React.useState(null)
      const [browserInfo, setBrowserInfo] = React.useState(null)
      const [recap, setRecap] = React.useState(null)
      const [recapDays, setRecapDays] = React.useState(7)
      const [posterPath, setPosterPath] = React.useState('')
      const [pulseAc, setPulseAc] = React.useState('')
      const [pulse, setPulse] = React.useState(null)
      const [pulseBusy, setPulseBusy] = React.useState(false)
      const [posterDay, setPosterDay] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState(null)
      const [tab, setTab] = React.useState('daily')
      const [dirty, setDirty] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const c = await jget('/config')
          setCfg(c.config || {})
          setMeta({ channels: c.channels || {}, sorts: c.sorts || {}, periods: c.periods || {} })
        } catch (e) { setMsg({ bad: true, text: '读配置失败：' + e.message }) }
        try { setSt(await jget('/status')) } catch { /* 状态读不到不影响改配置 */ }
        try { const m = await jget('/models'); setModelList(m.providers || []) } catch { setModelList([]) }
      }, [])

      React.useEffect(() => { load() }, [load])
      // 互动页签打开时顺手读一次额度与台账（不然开关一开就看不到今天还剩几条）
      React.useEffect(() => { if (tab === 'interact') loadComments() }, [tab])
      // 回顾页签打开时顺手读一次（纯本地，不花网络）
      React.useEffect(() => { if (tab === 'recap') loadRecap() }, [tab])
      React.useEffect(() => {
        const t = setInterval(async () => {
          try { setSt(await jget('/status')) } catch { /* 忽略 */ }
        }, 15_000)
        t.unref?.()
        return () => clearInterval(t)
      }, [])

      const patch = (k, v) => {
        setCfg((cur) => ({ ...cur, [k]: v }))
        setDirty(true)
      }

      // 「用哪个模型跑」下拉：provider|model 拼成一个值，空值 = 跟随当前会话
      const modelValue = (cfg?.modelProvider && cfg?.modelName)
        ? String(cfg.modelProvider) + '|' + String(cfg.modelName) : ''
      const modelOptions = []
      for (const p of (modelList || [])) for (const m of (p.models || [])) {
        modelOptions.push({ value: String(p.id) + '|' + String(m.id), label: String(m.name || m.id) })
      }
      const pickModel = (v) => {
        if (!v) { patch('modelProvider', ''); patch('modelName', ''); return }
        const i = v.indexOf('|')
        if (i < 0) return
        // 一次改两个字段，别调用两次 patch（那会把 dirty 设两次，无害但啰嗦）
        setCfg((cur) => ({ ...cur, modelProvider: v.slice(0, i), modelName: v.slice(i + 1) }))
        setDirty(true)
      }

      const save = async () => {
        setBusy('save')
        setMsg(null)
        try {
          const r = await jpost('/config', cfg)
          if (r.ok) {
            setCfg(r.config)
            setDirty(false)
            setMsg({ text: '已保存' })
            try { setSt(await jget('/status')) } catch { /* 忽略 */ }
          } else setMsg({ bad: true, text: r.error || '保存失败' })
        } catch (e) { setMsg({ bad: true, text: '保存失败：' + e.message }) }
        finally { setBusy('') }
      }

      const runNow = async () => {
        setBusy('run')
        setMsg(null)
        try {
          const r = await jpost('/run')
          if (r.ok) setMsg({ text: '已经开跑，结果会写进日报（这一轮大概要几分钟）' })
          else setMsg({ bad: true, text: r.error || '没跑成' })
          try { setSt(await jget('/status')) } catch { /* 忽略 */ }
        } catch (e) { setMsg({ bad: true, text: '没跑成：' + e.message }) }
        finally { setBusy('') }
      }

      const stopNow = async () => {
        setBusy('stop')
        try {
          const r = await jpost('/stop')
          setMsg({ text: r.killed ? '已经停掉这一轮' : '现在没有在跑的一轮' })
          try { setSt(await jget('/status')) } catch { /* 忽略 */ }
        } catch (e) { setMsg({ bad: true, text: '停不下来：' + e.message }) }
        finally { setBusy('') }
      }

      const probe = async () => {
        setBusy('probe')
        setMsg(null)
        try {
          const r = await jpost('/probe')
          setMsg(r.ok
            ? { text: `连得上 A站 ✓ 拿到 ${r.count} 条（示例：${r.sample || '—'}）` }
            : { bad: true, text: '连不上 A站：' + (r.error || '未知原因') })
        } catch (e) { setMsg({ bad: true, text: '自检失败：' + e.message }) }
        finally { setBusy('') }
      }

      const loadGrowth = async () => {
        try { setGrowth(await jget('/growth')) }
        catch (e) { setGrowth({ ok: false, brief: '读不到：' + e.message }) }
      }

      // 弹幕热度（v0.4.4）：填 ac 号 → 走接口算曲线
      const loadPulse = async () => {
        const ac = String(pulseAc || '').replace(/[^0-9]/g, '')
        if (!ac) { setPulse({ ok: false, error: '先填一个 ac 号（视频号，比如 49129060）' }); return }
        setPulseBusy(true)
        setPulse(null)
        try {
          const r = await jpost('/pulse', { ac: Number(ac) })
          setPulse(r)
        } catch (e) { setPulse({ ok: false, error: '读不到：' + e.message }) }
        finally { setPulseBusy(false) }
      }

      const loadRecap = async (days = recapDays) => {
        try { setRecap(await jget('/recap?days=' + encodeURIComponent(days))) }
        catch (e) { setRecap({ ok: false, error: '读不到：' + e.message }) }
      }

      const makePoster = async () => {
        setBusy('poster')
        setMsg(null)
        try {
          // 不传 day ⇒ 后端自动选最近有日报的一天（今天常是空的）
          const r = await jpost('/poster', { picks: 3 })
          if (!r.ok) { setMsg({ bad: true, text: r.error || '海报没生成' }); return }
          setPosterPath(r.path)
          setPosterDay(r.day)
          setMsg({ text: `海报已生成：${r.day} 的 ${r.count} 条 → ${r.path}` })
        } catch (e) { setMsg({ bad: true, text: '海报失败：' + e.message }) }
        finally { setBusy('') }
      }

      const loadComments = async () => {
        try { setCommentMeta(await jget('/comments')) }
        catch (e) { setCommentMeta({ ok: false, error: '读不到：' + e.message, budget: {}, recent: [] }) }
      }

      const checkBrowser = async () => {
        try { setBrowserInfo(await jget('/browser')) }
        catch (e) { setBrowserInfo({ available: false, error: e.message }) }
      }

      const loadReport = async (day) => {
        try {
          const r = await jget('/report' + (day ? '?day=' + encodeURIComponent(day) : ''))
          setReportDay(r.day || day || '')
          setReport(r.text || `（${r.day || day || '今天'} 还没有日报）`)
        } catch (e) { setReport('读不到：' + e.message) }
      }

      const loadLog = async () => {
        try {
          const r = await jget('/log')
          setLogText(r.text || '（还没有日志）')
        } catch (e) { setLogText('读不到：' + e.message) }
      }

      const loadMemory = async () => {
        try {
          const r = await jget('/memory')
          setMemoryMeta({ chars: r.chars, limit: r.limit, over: r.over, path: r.path })
          setMemoryText(r.text || '（还没有记忆 —— 下一轮结束后会写第一条）')
        } catch (e) { setMemoryText('读不到：' + e.message) }
      }

      if (!cfg) {
        return h('div', { 'data-af-page': '' },
          h('div', { 'data-af-note': '' }, '正在读设置…'),
          msg ? h('div', { 'data-af-note': '', 'data-bad': msg.bad ? '' : undefined }, msg.text) : null)
      }

      const TABS = [
        ['daily', '日常'],
        ['prefer', '偏好'],
        ['interact', '互动'],
        ['danmaku', '弹幕'],
        ['growth', '成长'],
        ['recap', '回顾'],
        ['advanced', '高级'],
      ]

      const tabBtn = ([id, label]) => h('button', {
        key: id,
        type: 'button',
        'data-af-btn': '',
        'data-primary': tab === id ? '' : undefined,
        onClick: () => setTab(id),
      }, label)

      return h('div', { 'data-af-page': '' },
        // ── 顶部：状态 ───────────────────────────────────────────
        h('div', { 'data-af-sec': '' },
          h(Row, null,
            h('span', { 'data-af-label': '', style: { fontWeight: 600 } }, '刷A站'),
            st ? h('span', {
              'data-af-pill': '',
              'data-on': st.running ? '' : undefined,
              'data-off': st.running ? undefined : '',
            }, st.running ? '正在跑' : '空闲') : null,
            st ? h('span', { 'data-af-note': '' }, `今天挑了 ${st.pickedToday} 条 · 自动跑 ${st.autoToday}/${st.perDay || 0}`) : null),
          st ? h('div', { 'data-af-note': '' },
            `日报：${st.report}`) : null,
          st ? h('div', { 'data-af-note': '' },
            `窗口：${st.windows.noon.label} ${st.windows.noon.start}–${st.windows.noon.end}`
            + `（${st.windows.noon.open ? '开' : '关'}）· `
            + `${st.windows.night.label} ${st.windows.night.start}–${st.windows.night.end}`
            + `（${st.windows.night.open ? '开' : '关'}）`) : null,
          h(Row, null,
            h('button', {
              'data-af-btn': '', 'data-primary': '', type: 'button',
              disabled: Boolean(busy) || Boolean(st?.running),
              onClick: runNow,
            }, busy === 'run' ? '正在起…' : '现在跑一轮'),
            st?.running ? h('button', {
              'data-af-btn': '', 'data-danger': '', type: 'button',
              disabled: busy === 'stop', onClick: stopNow,
            }, '停掉这一轮') : null,
            h('button', { 'data-af-btn': '', type: 'button', disabled: busy === 'probe', onClick: probe },
              busy === 'probe' ? '正在试…' : '测一下能不能连上 A站'),
            h('button', { 'data-af-btn': '', 'data-primary': '', type: 'button', disabled: busy === 'poster', onClick: makePoster },
              busy === 'poster' ? '正在画…' : '今日海报')),
          msg ? h('div', {
            'data-af-note': '',
            'data-bad': msg.bad ? '' : undefined,
          }, msg.text) : null),
          posterPath ? h('div', { 'data-af-sec': '', style: { gap: 6, marginTop: 4 } },
            h('img', {
              src: API + '/poster.png?day=' + encodeURIComponent(posterDay) + '&t=' + Date.now(),
              alt: '日报海报', style: { width: '100%', maxWidth: 460, borderRadius: 10, border: '1px solid rgba(128,128,128,.3)' },
            }),
            h('div', { 'data-af-note': '' }, `${posterDay} 的海报 · ${posterPath}`)) : null,

        // ── 页签 ────────────────────────────────────────────────
        h(Row, null, ...TABS.map(tabBtn)),

        // ── 日常 ────────────────────────────────────────────────
        tab === 'daily' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-h': '' }, '每天自动刷'),
          h(Row, null,
            h(Switch, {
              on: Boolean(cfg.peakValley),
              label: '每天自动刷',
              onClick: () => patch('peakValley', !cfg.peakValley),
            }),
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '在下面的窗口里自己跑'),
            h('span', { 'data-af-note': '' }, '关着 = 只手动')),
          cfg.peakValley ? h('div', { 'data-af-sec': '', style: { paddingLeft: 14 } },
            h(Row, null,
              h(Switch, { on: Boolean(cfg.noon), label: '中午窗口', onClick: () => patch('noon', !cfg.noon) }),
              h('span', { 'data-af-label': '' }, `中午 ${'12:00'}–${'14:00'}`)),
            h(Row, null,
              h(Switch, { on: Boolean(cfg.night), label: '晚上窗口', onClick: () => patch('night', !cfg.night) }),
              h('span', { 'data-af-label': '' }, `晚上 ${'20:00'}–${'23:00'}`)),
          ) : null,
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '每天最多跑几次'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 0, max: 10,
              value: String(cfg.perDay ?? 1),
              onChange: (e) => patch('perDay', Math.max(0, Math.min(Number(e.target.value) || 0, 10))),
            }),
            h('span', { 'data-af-note': '' }, '0 = 只手动')),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '每轮最多挑几条写进日报'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 1, max: 10,
              value: String(cfg.pickPerRound ?? 3),
              onChange: (e) => patch('pickPerRound', Math.max(1, Math.min(Number(e.target.value) || 3, 10))),
            })),
          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '刷哪里'),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '来源'),
            h('select', {
              'data-af-in': '', style: { width: 160 },
              value: cfg.source || 'both',
              onChange: (e) => patch('source', e.target.value),
            },
              h('option', { value: 'both' }, '榜单 + 关键词'),
              h('option', { value: 'rank' }, '只看榜单'),
              h('option', { value: 'search' }, '只搜关键词'))),
          (cfg.source === 'rank' || cfg.source === 'both') ? h('div', { 'data-af-sec': '' },
            h(Row, null,
              h('span', { 'data-af-grow': '', 'data-af-label': '' }, '榜单周期'),
              h('select', {
                'data-af-in': '', style: { width: 110 },
                value: cfg.rankPeriod || 'DAY',
                onChange: (e) => patch('rankPeriod', e.target.value),
              }, ...Object.entries(meta.periods).map(([id, name]) =>
                h('option', { key: id, value: id }, name)))),
            h('div', { 'data-af-h': '' }, '看哪几个分区（可多选）'),
            // 多选分区：A站 榜单每个频道固定 10 条、翻页无效，多打几个区是唯一能扩候选的办法
            h('div', { 'data-af-chs': '' },
              ...Object.entries(meta.channels).map(([id, name]) => {
                const on = (cfg.channelIds || []).map(String).includes(String(id))
                  || (!(cfg.channelIds || []).length && String(cfg.channelId ?? 0) === String(id))
                return h('label', {
                  key: id,
                  'data-af-ch': '',
                  'data-on': on ? '' : undefined,
                  title: name,
                },
                  h('input', {
                    type: 'checkbox',
                    checked: on,
                    onChange: () => {
                      // 空数组 = 用 channelId 那一个；一勾就从"那一个"展开成显式列表
                      const cur = (cfg.channelIds || []).length
                        ? (cfg.channelIds || []).map(Number)
                        : [Number(cfg.channelId ?? 0)]
                      const next = cur.includes(Number(id))
                        ? cur.filter((x) => x !== Number(id))
                        : [...cur, Number(id)].slice(0, 12)
                      patch('channelIds', next)
                    },
                  }),
                  h('span', null, name),
                )
              })),
            h('div', { 'data-af-note': '' },
              `已选 ${((cfg.channelIds || []).length || 1)} 个分区 —— 每个分区固定 10 条，`
              + '所以选 N 个分区大约能拿到 N×10 条候选（重复的会合并）。'
              + '一个都不选 = 只用「综合榜」。'),
            h('div', { 'data-af-note': '' },
              'A站 的榜单翻页参数实测无效（第 1/2/3 页是同一批 10 条），'
              + '所以想要更多候选：多选几个分区，或者多填几个关键词 —— 搜索是能翻页的。'),
          ) : null,
          (cfg.source === 'search' || cfg.source === 'both') ? h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '搜索排序'),
            h('select', {
              'data-af-in': '', style: { width: 130 },
              value: String(cfg.searchSort ?? 5),
              onChange: (e) => patch('searchSort', Number(e.target.value)),
            }, ...Object.entries(meta.sorts).map(([id, name]) =>
              h('option', { key: id, value: id }, name)))) : null,
          h('div', { 'data-af-note': '' },
            'A站 的榜单每个频道每个周期固定 10 条（翻页参数实测无效），'
            + '所以想要更多候选就多填几个关键词 —— 搜索是能翻页的。'),
          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '模型挂了怎么办'),
          h(Row, null,
            h(Switch, {
              on: cfg.fallbackOnFailure !== false,
              label: '模型失败时写兜底日报',
              onClick: () => patch('fallbackOnFailure', cfg.fallbackOnFailure === false),
            }),
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '模型失败时写兜底日报'),
            h('span', { 'data-af-note': '' }, '默认开 —— 余额不足等情况下也能看到东西')),
          cfg.fallbackOnFailure !== false ? h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '兜底日报写几条'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 1, max: 10,
              value: String(cfg.fallbackPicks ?? 3),
              onChange: (e) => patch('fallbackPicks', Math.max(1, Math.min(Number(e.target.value) || 3, 10))),
            })) : null,
          cfg.fallbackOnFailure !== false ? h(Row, null,
            h(Switch, {
              on: cfg.fallbackEnrich !== false,
              label: '兜底时读评论和弹幕热度',
              onClick: () => patch('fallbackEnrich', cfg.fallbackEnrich === false),
            }),
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '兜底时读评论和弹幕热度'),
            h('span', { 'data-af-note': '' }, '走接口，快、全量；关掉就只剩标题/数据')) : null,
          h('div', { 'data-af-note': '' },
            '兜底版按已经抓到的候选（互动率/新鲜度/关注词排序）写，不调模型、不花钱，'
            + '并会明写"没有模型判断"。开着「读评论和弹幕热度」时，'
            + '会把每条的最新评论和弹幕曲线（哪几秒最热闹、大家反复在说什么）一起补进日报。'
            + '想手动生成一份，用 acfun_fallback 工具。'),
        ) : null,

        // ── 偏好 ────────────────────────────────────────────────
        tab === 'prefer' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-h': '' }, '它按什么说话（人设提示词）'),
          h('textarea', {
            'data-af-in': '', rows: 4, style: { resize: 'vertical' },
            value: String(cfg.personaPrompt || ''),
            placeholder: '留空就按中性说话。例如：说话短、别用感叹号、像朋友随手发的一条消息。',
            onChange: (e) => patch('personaPrompt', e.target.value),
          }),
          h('div', { 'data-af-h': '' }, '关注关键词（一行一个，空了用内置那几组）'),
          h('textarea', {
            'data-af-in': '', rows: 4, style: { resize: 'vertical' },
            value: (cfg.keywords || []).join('\n'),
            placeholder: '动画\n手书\n鬼畜\nMMD',
            onChange: (e) => patch('keywords', e.target.value.split('\n').map((s) => s.trim()).filter(Boolean)),
          }),
          h('div', { 'data-af-h': '' }, '排除词（一行一个，标题/简介/标签/UP 里出现就整条跳过）'),
          h('textarea', {
            'data-af-in': '', rows: 3, style: { resize: 'vertical' },
            value: (cfg.excludeWords || []).join('\n'),
            onChange: (e) => patch('excludeWords', e.target.value.split('\n').map((s) => s.trim()).filter(Boolean)),
          }),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '同一个 UP 多出现一条扣几分'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 0, max: 100,
              value: String(cfg.upDiversity ?? 8),
              onChange: (e) => patch('upDiversity', Math.max(0, Math.min(Number(e.target.value) || 0, 100))),
            })),
          h('div', { 'data-af-note': '' },
            'A站 的榜单和搜索常被同一个 UP 刷屏（实测综合榜里一个人占好几条）。'
            + '这里调大就能让不同 UP 挤进前排，日报不至于天天是同一批人。0 = 不降权。'),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '日报写多细'),
            h('select', {
              'data-af-in': '', style: { width: 150 },
              value: cfg.reportLevel || 'full',
              onChange: (e) => patch('reportLevel', e.target.value),
            },
              h('option', { value: 'full' }, '完整'),
              h('option', { value: 'brief' }, '薄版'),
              h('option', { value: 'off' }, '不写日报'))),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '你的 A站 昵称（日报里用它称呼你）'),
            h('input', {
              'data-af-in': '', style: { width: 180 },
              value: String(cfg.ownerName || ''),
              onChange: (e) => patch('ownerName', e.target.value),
            })),
        ) : null,

        // ── 互动 ────────────────────────────────────────────────
        tab === 'interact' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-h': '' }, '拿你的号说话'),
          h(Row, null,
            h(Switch, {
              on: Boolean(cfg.autoComment),
              label: '自动评论并 @ 你',
              onClick: () => patch('autoComment', !cfg.autoComment),
            }),
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '自动评论并 @ 你'),
            h('span', { 'data-af-note': '' }, '默认关 —— 开了就是用你的号在别人视频下发评论')),
          cfg.autoComment ? h('div', { 'data-af-sec': '', style: { paddingLeft: 14 } },
            h(Row, null,
              h('span', { 'data-af-grow': '', 'data-af-label': '' }, '每轮最多发几条'),
              h('input', {
                'data-af-in': '', 'data-num': '', type: 'number', min: 0, max: 5,
                value: String(cfg.commentPerRound ?? 1),
                onChange: (e) => patch('commentPerRound', Math.max(0, Math.min(Number(e.target.value) || 0, 5))),
              })),
            h(Row, null,
              h('span', { 'data-af-grow': '', 'data-af-label': '' }, '每天最多发几条'),
              h('input', {
                'data-af-in': '', 'data-num': '', type: 'number', min: 0, max: 20,
                value: String(cfg.commentPerDay ?? 3),
                onChange: (e) => patch('commentPerDay', Math.max(0, Math.min(Number(e.target.value) || 0, 20))),
              }),
              commentMeta ? h('span', {
                'data-af-note': '',
                'data-bad': commentMeta.budget?.left === 0 ? '' : undefined,
              }, `今天还剩 ${commentMeta.budget?.left ?? '?'} 条`) : null),
            h(Row, null,
              h('span', { 'data-af-grow': '', 'data-af-label': '' }, '要 @ 谁（A站 昵称，写进评论正文）'),
              h('input', {
                'data-af-in': '', style: { width: 180 },
                value: String(cfg.mentionName || ''),
                placeholder: '留空 = 不发评论',
                onChange: (e) => patch('mentionName', e.target.value),
              })),
            h(Row, null,
              h('span', { 'data-af-grow': '', 'data-af-label': '' }, '评论长度'),
              h('select', {
                'data-af-in': '', style: { width: 130 },
                value: cfg.commentLength || 'medium',
                onChange: (e) => patch('commentLength', e.target.value),
              },
                h('option', { value: 'short' }, '短（≤15 字）'),
                h('option', { value: 'medium' }, '中（≤40 字）'),
                h('option', { value: 'long' }, '长（≤100 字）'))),
            h('div', { 'data-af-note': '' },
              '七道闸全过才发：开关开着 / 有登录态 / 填了 @ 谁 / 这轮没发满 / 今天没发满 / '
              + '这条在今天的日报里 / 这个视频从没发过。任何一项说不清就不发。'),
            h('div', { 'data-af-note': '', 'data-warn': '' },
              '⚠️ 发评论这条 REST 路径**没有在本机实测成功过**（开发时没有能用的登录态，'
              + '未登录时接口稳定回 401 user not login）。路径和 form 编码是对的，'
              + '但第一次真发请你自己盯着看一眼 —— 发完它会去评论列表复核，看不到就说看不到。'),
            h(Row, null,
              h('button', { 'data-af-btn': '', type: 'button', onClick: loadComments },
                commentMeta ? '刷新台账' : '看评论台账')),
            commentMeta ? h('div', { 'data-af-sec': '', style: { gap: 6 } },
              h('div', { 'data-af-note': '' },
                `今天发了 ${commentMeta.sentToday?.length ?? 0} 条 · 上限 ${commentMeta.budget?.perDay ?? 0} 条`
                + ` · 每轮上限 ${commentMeta.perRound ?? 0} 条`),
              (commentMeta.recent?.length)
                ? h('table', { 'data-af-tbl': '' },
                  h('thead', null, h('tr', null,
                    h('th', null, '日期'), h('th', null, '视频'), h('th', null, '状态'),
                    h('th', null, '字数'), h('th', null, '内容 / 原因'))),
                  h('tbody', null, ...commentMeta.recent.map((x, i) => h('tr', { key: i },
                    h('td', null, x.day || ''),
                    h('td', null, 'ac' + x.ac),
                    h('td', { 'data-st': x.state }, x.state === 'posted' ? '已发' : x.state === 'blocked' ? '被挡' : '失败'),
                    h('td', null, String(x.chars ?? '')),
                    h('td', null, x.state === 'posted' ? (x.text || '') : (x.why || x.text || '')),
                  ))))
                : h('div', { 'data-af-note': '' }, '还没有评论记录。'),
              h('div', { 'data-af-note': '' },
                '「被挡」不是发失败 —— 那是它想发、但被上面某道闸拦住了（原因写在最后一列）。'),
            ) : null,
          ) : null,

          // ⭐ 扫码登录面板（三步握手放在宿主侧；这里只画图 + 一次挂一个长轮询）
          h(QrLogin, {
            loggedIn: Boolean(st?.loggedIn),
            onSaved: () => { load() },
          }),

          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '手动填 cookie（扫码不成功时的兜底）'),
          h('textarea', {
            'data-af-in': '', rows: 2, style: { resize: 'vertical' },
            value: String(cfg.cookie || ''),
            placeholder: 'acPass_ticket=…; _did=…; ac_username=…',
            onChange: (e) => patch('cookie', e.target.value),
          }),
          h('div', { 'data-af-note': '' },
            '它只存在你本机的插件家目录里（config.json），不上传任何地方。'
            + '不需要发评论就留空 —— 只读功能全都不要登录。'),
        ) : null,

        // ── 弹幕（v0.4.4） ────────────────────────────────────────
        tab === 'danmaku' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-h': '' }, '弹幕热度'),
          h('div', { 'data-af-note': '' },
            '填一个 ac 号，看看这条视频的弹幕：哪几秒最热闹、大家反复在说什么。'
            + '走弹幕接口（快、全量）；接口失败才退回浏览器读页面。'),
          h(Row, null,
            h('input', {
              'data-af-in': '', type: 'number', style: { width: 170 },
              placeholder: 'ac 号，比如 49129060',
              value: String(pulseAc || ''),
              onChange: (e) => setPulseAc(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') loadPulse() },
            }),
            h('button', { 'data-af-btn': '', 'data-primary': '', type: 'button', disabled: pulseBusy, onClick: loadPulse },
              pulseBusy ? '正在读弹幕…' : '看弹幕热度')),
          pulse && pulse.ok === false
            ? h('div', { 'data-af-note': '', 'data-bad': '' }, pulse.error || pulse.why || '没读到')
            : null,
          pulse && pulse.ok ? h('div', { 'data-af-sec': '', style: { gap: 8 } },
            h('div', { 'data-af-label': '', style: { fontWeight: 600 } }, pulse.title || `ac${pulse.ac}`),
            h(Row, null,
              h('span', { 'data-af-pill': '' }, `ac${pulse.ac}`),
              h('span', { 'data-af-note': '' },
                `${pulse.durationSec || '?'} 秒 · 弹幕 ${pulse.total ?? 0} 条`
                + (pulse.coverage?.percent != null ? ` · 覆盖 ${pulse.coverage.percent}%` : '')),
              pulse.source === 'api'
                ? h('span', { 'data-af-pill': '', 'data-on': '' }, '弹幕接口 · 全量')
                : h('span', { 'data-af-pill': '' }, '浏览器兜底 · 可能只加载一部分')),
            (pulse.parts && pulse.parts.length > 1)
              ? h('div', { 'data-af-note': '' },
                `这条有 ${pulse.parts.length} 个分P，这里看的是第 ${pulse.part || 1} 个：${(pulse.parts.find((p) => p.index === (pulse.part || 1))?.title || '')}`)
              : null,
            pulse.ok === false ? h('div', { 'data-af-note': '', 'data-warn': '' }, pulse.why || '没有弹幕') : null,
            pulse.spark ? h('pre', {
              'data-af-pre': '', style: { fontSize: 22, lineHeight: 1.35, letterSpacing: 2, padding: '8px 12px' },
            }, pulse.spark) : null,
            pulse.spark ? h('div', { 'data-af-note': '' }, `每格 ${pulse.bucketSec} 秒 —— 越高的格子越热闹`) : null,
            (pulse.notes && pulse.notes.length)
              ? h('div', { 'data-af-note': '', 'data-warn': '' }, ...pulse.notes.map((n, i) => h('div', { key: i }, n)))
              : null,
            (pulse.peaks && pulse.peaks.length) ? h('div', { 'data-af-sec': '', style: { gap: 4 } },
              h('div', { 'data-af-h': '' }, '最热闹的几段'),
              h('table', { 'data-af-tbl': '' },
                h('thead', null, h('tr', null,
                  h('th', null, '时间'), h('th', null, '弹幕数'), h('th', null, '占比'))),
                h('tbody', null, ...pulse.peaks.map((x, i) => h('tr', { key: i },
                  h('td', null, `${x.from}–${x.to}`),
                  h('td', null, String(x.count)),
                  h('td', null, `${x.share}%`)))))) : null,
            (pulse.terms && pulse.terms.length) ? h('div', { 'data-af-sec': '', style: { gap: 4 } },
              h('div', { 'data-af-h': '' }, '大家反复在说的词'),
              h('table', { 'data-af-tbl': '' },
                h('thead', null, h('tr', null,
                  h('th', null, '词'), h('th', null, '次数'), h('th', null, '第一次出现'), h('th', null, '例句'))),
                h('tbody', null, ...pulse.terms.map((x, i) => h('tr', { key: i },
                  h('td', null, x.term),
                  h('td', null, String(x.count)),
                  h('td', null, x.firstAt || '—'),
                  h('td', null, x.example || '')))))) : null,
            (pulse.quiet && pulse.quiet.length) ? h('div', { 'data-af-note': '' },
              '冷场：' + pulse.quiet.map((q) => `${q.from}–${q.to}（${q.sec} 秒没弹幕）`).join('、')) : null,
            (pulse.sample && pulse.sample.length) ? h('div', { 'data-af-sec': '', style: { gap: 4 } },
              h('div', { 'data-af-h': '' }, `弹幕原文（前 ${pulse.sample.length} 条）`),
              h('pre', { 'data-af-pre': '' }, pulse.sample.map((x) => `${x.time || '??:??'}  ${x.text}`).join('\n'))) : null,
            h('div', { 'data-af-note': '' },
              '弹幕是观众说的话，不是视频内容。冷场 ≠ 视频无聊 —— 没人发弹幕也可能只是看得入神。'),
          ) : null,
        ) : null,

        // ── 成长 ──────────────────────────────────────────────────
        tab === 'growth' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-note': '' },
            '它不是一台筛选机 —— 会下判断、被事实检验、被打脸了就改写。'
            + '判断被检验 ≥2 次还站得住，才固化成立场，进而影响它怎么挑。'),
          h(Row, null,
            h('button', { 'data-af-btn': '', 'data-primary': '', type: 'button', onClick: loadGrowth },
              growth ? '刷新' : '看判断账本')),
          growth ? h('div', { 'data-af-sec': '', style: { gap: 6 } },
            h(Row, null,
              h('span', { 'data-af-pill': '' }, `阶段 ${growth.stage ?? 0}`),
              h('span', { 'data-af-note': '' },
                `${growth.claims ?? 0} 条判断 · ${growth.stances?.length ?? 0} 条立场`
                + `（站住 ${growth.solidThreshold ?? 2} 次才固化）`)),
            h('pre', { 'data-af-pre': '' }, growth.brief || '（读不到内容）'),
            h('div', { 'data-af-note': '' },
              '这张账本每轮都会带进它的提示词 —— 你看到的就是它下次思考时带在脑子里的东西。'),
          ) : null,
        ) : null,

        // ── 回顾 ────────────────────────────────────────────────
        tab === 'recap' ? h('div', { 'data-af-sec': '' },
          h('div', { 'data-af-note': '' },
            '把最近几天的日报翻出来，算成一张回顾：这段时间挑了几条、哪个 UP 被挑中最多、'
            + '哪个频道最常出现。只读本地日报 —— 不重新抓 A站，也不花钱。'),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '最近多少天'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 1, max: 60,
              value: String(recapDays),
              onChange: (e) => setRecapDays(Math.max(1, Math.min(Number(e.target.value) || 7, 60))),
            }),
            h('button', { 'data-af-btn': '', 'data-primary': '', type: 'button', onClick: () => loadRecap(recapDays) },
              recap ? '重新算一遍' : '算一算')),
          recap && recap.ok ? h('div', { 'data-af-sec': '', style: { gap: 6 } },
            h(Row, null,
              h('span', { 'data-af-pill': '' }, `${recap.from} → ${recap.to}`),
              h('span', { 'data-af-note': '' },
                `${recap.days} 天里挑了 ${recap.summary?.total ?? 0} 条 · ${recap.daysWithItems} 天有日报`
                + ` · 去重后 ${recap.summary?.uniqAcs ?? 0} 个视频`)),
            (recap.summary?.topUps?.length)
              ? h('div', { 'data-af-note': '' },
                '挑得最多的 UP：' + recap.summary.topUps.slice(0, 5).map((x) => `${x.name}（${x.count}）`).join('、')) : null,
            (recap.summary?.topChannels?.length)
              ? h('div', { 'data-af-note': '' },
                '最常出现的频道：' + recap.summary.topChannels.slice(0, 5).map((x) => `${x.name}（${x.count}）`).join('、')) : null,
            (recap.items?.length)
              ? h('table', { 'data-af-tbl': '' },
                h('thead', null, h('tr', null,
                  h('th', null, '日期'), h('th', null, '视频'), h('th', null, 'UP'), h('th', null, '频道'))),
                h('tbody', null, ...recap.items.slice(0, 50).map((x, i) => h('tr', { key: i },
                  h('td', null, x.day || ''),
                  h('td', null, `ac${x.ac} ${x.title || ''}`),
                  h('td', null, x.up || '—'),
                  h('td', null, x.channel || '—'),
                ))))
              : h('div', { 'data-af-note': '' }, '这段时间还没有挑过视频。'),
            h('pre', { 'data-af-pre': '' }, recap.markdown || ''),
          ) : null,
          recap && recap.ok === false
            ? h('div', { 'data-af-note': '', 'data-bad': '' }, recap.error || '读不到回顾')
            : null,
          h('div', { 'data-af-note': '', style: { marginTop: 10 } },
            '想把这个回顾做成图片？点页面顶部的「今日海报」—— 会自动挑最近有日报的一天生成。'),
        ) : null,

        // ── 高级 ────────────────────────────────────────────────
        tab === 'advanced' ? h('div', { 'data-af-sec': '' },
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '一轮最多跑多久（分钟）'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 1, max: 120,
              value: String(cfg.runTimeoutMinutes ?? 20),
              onChange: (e) => patch('runTimeoutMinutes', Math.max(1, Math.min(Number(e.target.value) || 20, 120))),
            })),
          h(Row, null,
            h('span', { 'data-af-grow': '', 'data-af-label': '' }, '两次手动之间至少隔几分钟'),
            h('input', {
              'data-af-in': '', 'data-num': '', type: 'number', min: 0, max: 60,
              value: String(cfg.manualCooldownMin ?? 3),
              onChange: (e) => patch('manualCooldownMin', Math.max(0, Math.min(Number(e.target.value) || 0, 60))),
            })),
          // 「用哪个模型跑」—— 装的时候定一次就好，不是每天要动的东西
          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '用哪个模型跑'),
          h('select', {
            'data-af-in': '', style: { width: 320 },
            value: modelValue,
            onChange: (e) => pickModel(e.target.value),
          },
            h('option', { value: '' }, '跟随当前会话选的模型（默认）'),
            (modelValue && !modelOptions.some((o) => o.value === modelValue))
              ? h('option', { value: modelValue }, modelValue.replace('|', ' / ') + '（当前设置）') : null,
            ...(modelList || []).map((p) => h('optgroup', {
              key: String(p.id),
              label: String(p.name || p.id) + (String(p.id) === 'deepseek-account' ? ' · 账号登录' : ' · 需要 API key'),
            }, (p.models || []).map((m) => h('option', {
              key: String(p.id) + '|' + String(m.id),
              value: String(p.id) + '|' + String(m.id),
            }, String(m.name || m.id))))),
          ),
          h('div', { 'data-af-note': '' },
            '它每轮是另起一个 headless 会话跑的 —— 默认用你在会话里选的那个模型；'
            + '想固定用某个（比如更省 / 更强），就在这里选。改完下一轮生效，不用重启。'),
          h('div', { 'data-af-note': '' },
            '值班轮跑在另一个 profile，只有 DeepSeek 两条路由，所以这里也只列这两条。'
            + '出厂配置走账号那条（不用 API key）。'),
          modelList === null ? h('div', { 'data-af-note': '' }, '模型列表读取中…') : null,
          (modelList && modelList.length === 0)
            ? h('div', { 'data-af-note': '' }, '没读到可列的模型 —— 仍然可以「跟随当前会话」。') : null,
          // ── 记忆 ──────────────────────────────────────────────
          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '它的记忆'),
          h('div', { 'data-af-note': '' },
            '每轮先读记忆、写完日报再更新。记的是你的口味、反复出现的 UP、踩过的坑 —— '
            + '上限 2000 字，超了它自己会压缩。'),
          h(Row, null,
            h('button', { 'data-af-btn': '', 'data-primary': '', type: 'button', onClick: loadMemory }, '看记忆'),
            memoryMeta ? h('span', {
              'data-af-note': '',
              'data-bad': memoryMeta.over ? '' : undefined,
            }, `${memoryMeta.chars}/${memoryMeta.limit} 字${memoryMeta.over ? '（超了，下一轮会压缩）' : ''}`) : null),
          memoryText ? h('pre', { 'data-af-pre': '' }, memoryText) : null,

          h('div', { 'data-af-h': '', style: { marginTop: 6 } }, '它的地盘'),
          st ? h('div', { 'data-af-note': '' }, `家目录：${st.home}`) : null,
          st ? h('div', { 'data-af-note': '' }, `日报：${st.report}`) : null,
          h(Row, null,
            h('button', { 'data-af-btn': '', type: 'button', onClick: () => loadReport() }, '看今天的日报'),
            (st?.reports?.length > 1) ? h('select', {
              'data-af-in': '', style: { width: 130 },
              value: '',
              onChange: (e) => { if (e.target.value) loadReport(e.target.value) },
            },
              h('option', { value: '' }, `历史（${st.reports.length} 份）`),
              ...st.reports.map((d) => h('option', { key: d, value: d }, d)),
            ) : null,
            h('button', { 'data-af-btn': '', type: 'button', onClick: loadLog }, '看日志')),
          report ? h('div', { 'data-af-note': '' }, `日报：${reportDay || '今天'}`) : null,
          report ? h('pre', { 'data-af-pre': '' }, report) : null,
          logText ? h('pre', { 'data-af-pre': '' }, logText) : null,
          h('div', { 'data-af-h': '' }, '它怎么"看见"视频'),
          h('div', { 'data-af-note': '' },
            'A站 没有公开的字幕/弹幕接口，所以它用 headless 浏览器打开视频页，从页面上读。'
            + '读到的弹幕会先算成一条**热度曲线**：哪几秒最热闹（带占比）、哪几段没人说话、'
            + '观众反复在说哪几个词 —— 比一串散弹幕更能看出"这条戳没戳到人"。'
            + '想读原话再让它去看弹幕原文。'),
          h('div', { 'data-af-note': '', 'data-warn': '' },
            '⚠️ 页面上只加载得出一部分弹幕（实测有的视频只到 27%），'
            + '所以曲线会明说"加载了几条 / 总共几条"。覆盖率高才值得当结论用。'
            + '需要机器上有 Chrome 或 Edge。'),
          h(Row, null,
            h('button', { 'data-af-btn': '', type: 'button', onClick: checkBrowser },
              browserInfo ? '重新检查' : '检查浏览器'),
            browserInfo ? h('span', {
              'data-af-note': '',
              'data-bad': browserInfo.available ? undefined : '',
            }, browserInfo.available ? `找到：${browserInfo.path}` : '没找到 Chrome / Edge') : null),
          h('div', { 'data-af-note': '', 'data-warn': '' },
            '⚠️ A站 没有公开的字幕/弹幕接口 —— 插件用 headless 浏览器打开视频页来读弹幕、截图。'
            + '所以机器上要有 Chrome 或 Edge。'),
        ) : null,

        // ── 保存条 ──────────────────────────────────────────────
        h(Row, null,
          h('button', {
            'data-af-btn': '', 'data-primary': '', type: 'button',
            disabled: Boolean(busy) || !dirty,
            onClick: save,
          }, busy === 'save' ? '正在存…' : (dirty ? '保存' : '已保存')),
          dirty ? h('span', { 'data-af-note': '', 'data-warn': '' }, '有改动还没保存') : null),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-acfun-scroll')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-acfun-scroll: 设置页样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'acfun-scroll', order: 40, label: '刷A站' },
          () => h(Panel),
        ))
      },
    }
  },
})
