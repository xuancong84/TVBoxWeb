<script setup lang="ts">
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { api, humanizeApiError, getAuthToken, setAuthToken } from '@/api'
import { getTheme, setTheme, type ThemeMode } from '@/theme'
import { gridCols, setGridCols, resetGridColsToAuto } from '@/gridPrefs'
import { historyMode, setHistoryMode, type HistoryMode } from '@/historyPrefs'
import { favMode, setFavMode, type FavMode } from '@/favPrefs'
import { feedLimit, setFeedLimit, vodPerPage, setVodPerPage } from '@/itemPrefs'
import { showClockDate, showClockTime, showClockDow } from '@/clockPrefs'
import { useAppStore } from '@/stores/app'
import { authState, logout } from '@/auth'
import type { Site, Subscription, WebdavSource, RawLive, SubRef } from '@/types'
import { invalidateSiteInfo } from '@/siteInfo'
import { ElMessageBox } from 'element-plus'
import TopBar from '@/components/TopBar.vue'
import UpgradePanel from '@/components/UpgradePanel.vue'

const app = useAppStore()
const router = useRouter()

// ===== 访问口令（服务端 -token 开启后必须一致）=====
const authTokenInput = ref(getAuthToken())
const themeMode = ref<ThemeMode>(getTheme())
function changeTheme(m: ThemeMode) {
  themeMode.value = m
  setTheme(m)
  app.showTip('外观已切换')
}
function saveAuthToken() {
  setAuthToken(authTokenInput.value.trim())
  app.showTip('访问口令已保存，刷新页面后生效')
}

// ===== 显示（纯本机偏好，存浏览器 cookie，不同浏览器/设备各自独立）=====
const gridColsModel = computed({
  get: () => gridCols.value,
  set: (v: number) => setGridCols(v)
})
const feedLimitModel = computed({
  get: () => feedLimit.value,
  set: (v: number | undefined) => setFeedLimit(v)
})
const vodPerPageModel = computed({
  get: () => vodPerPage.value,
  set: (v: number | undefined) => setVodPerPage(v)
})
const HIST_MODES: { k: HistoryMode; n: string }[] = [
  { k: 'none', n: '不记录' },
  { k: 'local', n: '仅本机' },
  { k: 'sync', n: '同步到服务端' }
]
function changeHistoryMode(m: HistoryMode) {
  setHistoryMode(m)
  app.feedVersion++
  app.showTip({ none: '已关闭播放历史', local: '播放历史仅保存在本浏览器', sync: '播放历史同步到服务端' }[m])
}
const FAV_MODES: { k: FavMode; n: string }[] = [
  { k: 'none', n: '不使用' },
  { k: 'local', n: '仅本机' },
  { k: 'sync', n: '同步到服务端' }
]
function changeFavMode(m: FavMode) {
  setFavMode(m)
  app.showTip({ none: '已关闭收藏', local: '收藏仅保存在本浏览器', sync: '收藏同步到服务端' }[m])
}
function resetGridCols() {
  resetGridColsToAuto()
  app.showTip(`已恢复自动列数（${gridCols.value} 列）`)
}

// ===== 整站备份 / 恢复 / 出厂重置 =====
const confirmReset = ref(false)

async function exportBackup() {
  try {
    const data = await api.backup()
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `yezhen-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    app.showTip('备份已导出')
  } catch (e) {
    app.showTip('导出失败：' + humanizeApiError(e))
  }
}

async function importBackup(e: Event) {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  if (!f) return
  try {
    const data = JSON.parse(await f.text())
    await api.restore(data)
    app.showTip('备份已恢复，刷新页面后生效')
  } catch (err) {
    app.showTip('导入失败：' + humanizeApiError(err))
  }
  input.value = ''
}

async function resetAll() {
  if (!confirmReset.value) {
    confirmReset.value = true
    window.setTimeout(() => (confirmReset.value = false), 4000)
    return
  }
  confirmReset.value = false
  try {
    await api.reset()
    app.showTip('已恢复出厂设置，刷新页面后生效')
  } catch (e) {
    app.showTip('重置失败：' + humanizeApiError(e))
  }
}

// ===== 导航 =====
type NavKey = 'source' | 'update' | 'webdav' | 'data' | 'display' | 'system' | 'about'
const navKey = ref<NavKey>('source')
const navItems: { key: NavKey; label: string }[] = [
  { key: 'source', label: '播放源' },
  { key: 'update', label: '内容更新' },
  { key: 'webdav', label: '网盘' },
  { key: 'data',   label: '数据' },
  { key: 'display', label: '界面' },
  { key: 'system', label: '系统' },
  { key: 'about',  label: '关于' }
]

// ===== 系统（超时 / 连接 / 并发 / 缓存 / SSH 跳板 / 解释器）=====
// 参数定义由后端 /api/system 给出（键、分组、单位、范围、是否需重启），
// 保存后写入项目根目录 config.json。
interface SysItem {
  key: string; group: string; label: string; desc?: string; kind: 'int' | 'text' | 'bool'
  secret?: boolean; placeholder?: string
  unit?: string; def: number; min?: number; max?: number; env?: string; restart?: boolean
}
const sysSchema = ref<SysItem[]>([])
const sysVals = ref<Record<string, any>>({})
const sysSaved = ref<Record<string, any>>({})
const sysListening = ref<string[]>([])
const sysOverrides = ref<string[]>([])
const sysRestarting = ref(false)
const sysPath = ref('')
const sysLoading = ref(false)
const sysSaving = ref(false)
const sysTest = ref<{ cmd: string; ok: boolean; ms: number; error?: string }[] | null>(null)
const sysTesting = ref(false)

const sysGroups = computed(() => {
  const order: string[] = []
  const m = new Map<string, SysItem[]>()
  for (const it of sysSchema.value) {
    if (!m.has(it.group)) { m.set(it.group, []); order.push(it.group) }
    m.get(it.group)!.push(it)
  }
  return order.map((g) => ({ name: g, items: m.get(g)! }))
})
const LAUNCH = '启动参数'
const sysMainGroups = computed(() => sysGroups.value.filter((g) => g.name !== LAUNCH))
const sysLaunchItems = computed(() => sysGroups.value.find((g) => g.name === LAUNCH)?.items ?? [])
const sysDirtyKeys = computed(() =>
  sysSchema.value.filter((it) => sysVals.value[it.key] !== sysSaved.value[it.key]).map((it) => it.key))
const sysNeedRestart = computed(() =>
  sysSchema.value.some((it) => it.restart && sysDirtyKeys.value.includes(it.key)))

function applySys(d: any) {
  if (d.schema) sysSchema.value = d.schema
  if (d.listening) sysListening.value = d.listening
  if (d.overrides) sysOverrides.value = d.overrides
  if (d.path) sysPath.value = d.path
  sysVals.value = { ...d.values }
  sysSaved.value = { ...d.values }
}
async function loadSystem() {
  sysLoading.value = true
  try { applySys(await api.systemGet()) }
  catch (e: any) { app.showTip('读取系统参数失败：' + humanizeApiError(e)) }
  finally { sysLoading.value = false }
}
async function saveSystem() {
  const body: Record<string, any> = {}
  for (const k of sysDirtyKeys.value) body[k] = sysVals.value[k]
  if (!Object.keys(body).length) return
  for (const it of sysSchema.value) {
    if (it.kind !== 'int' || !(it.key in body)) continue
    const n = Number(body[it.key])
    if (!Number.isFinite(n) || n < (it.min ?? 0) || (it.max && n > it.max)) {
      app.showTip(`「${it.label}」取值范围 ${it.min ?? 0}–${it.max}`)
      return
    }
    body[it.key] = Math.round(n)
  }
  sysSaving.value = true
  try {
    const needRestart = sysNeedRestart.value
    await api.systemSave(body)
    await loadSystem()
    app.showTip(needRestart ? '已保存到 config.json；标注「需重启」的项重启后生效' : '已保存到 config.json，立即生效')
  } catch (e: any) { app.showTip('保存失败：' + humanizeApiError(e)) }
  finally { sysSaving.value = false }
}
async function resetSystem() {
  try {
    await ElMessageBox.confirm('把全部系统参数恢复为默认值？（SSH 跳板会清空，回落环境变量）', '恢复默认', { type: 'warning' })
  } catch { return }
  try { await api.systemReset(); await loadSystem(); app.showTip('已恢复默认值') }
  catch (e: any) { app.showTip('恢复失败：' + humanizeApiError(e)) }
}
async function restartBackend() {
  try {
    await ElMessageBox.confirm('重启后端？页面会短暂断开，服务恢复后自动刷新。', '重启', { type: 'warning' })
  } catch { return }
  if (sysDirtyKeys.value.length) {
    await saveSystem()
    if (sysDirtyKeys.value.length) return // 保存失败，不重启
  }
  sysRestarting.value = true
  try { await api.systemRestart() }
  catch (e: any) { sysRestarting.value = false; app.showTip('重启失败：' + humanizeApiError(e)); return }
  // 等服务下线再等它回来（最多约 60 秒），回来后整页刷新
  const t0 = Date.now()
  let wentDown = false
  while (Date.now() - t0 < 60000) {
    await new Promise((r) => setTimeout(r, 1000))
    try {
      const r = await fetch('/api/status', { cache: 'no-store' })
      if (r.ok && (wentDown || Date.now() - t0 > 4000)) { location.reload(); return }
    } catch { wentDown = true }
  }
  sysRestarting.value = false
  app.showTip('等待后端恢复超时，请手动检查')
}
async function testJump() {
  sysTesting.value = true
  sysTest.value = null
  try { sysTest.value = (await api.systemSshTest(sysVals.value['ssh.jump'] || '')).results || [] }
  catch (e: any) { app.showTip('测试失败：' + humanizeApiError(e)) }
  finally { sysTesting.value = false }
}
watch(navKey, (k) => { if (k === 'system' && !sysSchema.value.length) loadSystem() })

// ===== 播放源 =====
// subRootsText 是「订阅」文本框的原始内容（一行一个根地址，可以是普通订阅
// 地址，也可以是聚合清单地址如 tvboxmuti.json）。点「保存」才会递归展开、
// 去重后同步进 subscriptions 列表——聚合清单上游的内容会变，所以展开结果
// 不直接当「保存」的东西，根地址本身才是，方便下次重新展开。
const subRootsText  = ref('')
const subSyncing    = ref(false)
let   rootsHydrated = false
const subName       = ref('')
const subscriptions = ref<Subscription[]>([])
const subBusy       = ref<Record<string, boolean>>({})
const confirmRemoveId = ref('')
let   crTimer = 0
// 点播源/直播源：展开列表，内容来自订阅合并结果；可以单条启停，
// 启停后那个站源/直播源就不再参与点播/直播合并，是「拉黑垃圾源」的开关。
const liveSources     = ref<RawLive[]>([])
const liveEnabledSet  = ref<Set<string>>(new Set())
const liveBusy        = ref<Record<string, boolean>>({})
const showVodSources  = ref(false)
const showSubList     = ref(false)
const showLiveSources = ref(false)

// ===== 内容更新 =====
const crawlSummary = ref('')
const crawling     = ref(false)
const liveScanEnabled = ref(true)
async function toggleLiveScan(v: boolean) {
  await api.setPrefs({ liveScanEnabled: v }).catch(() => {})
  app.showTip(v ? '直播可播性后台扫描已开启' : '直播可播性后台扫描已关闭')
}

// ===== 站源 =====
const sites        = ref<Site[]>([])
const enabledKeys  = ref<Set<string>>(new Set())
const totalSites   = ref(0)
const showSites    = ref(false)
const showAll      = ref(false)
const speedResults = ref<Record<string, { ms: number; ok: boolean }>>({})
const speedTested  = ref(false)
const testing      = ref(false)

// ===== 网盘 =====
const wdSources  = ref<WebdavSource[]>([])
const wdEditOpen = ref(false)
const wdForm     = ref<WebdavSource>({ id: '', name: '', url: '', user: '', pass: '', root: '' })
const wdMsg      = ref('')
const wdMsgOk    = ref(false)
const wdTesting  = ref(false)
// 编辑已有挂载时，服务端只回显掩码；用它提示「留空 = 沿用已保存密码」
const wdHasSavedPass = ref(false)

// ===== 数据 =====
const confirmClear = ref(false)
let   ccTimer = 0

// ===== 关于 =====
const showPrivacy = ref(false)
const appVersion  = ref('加载中...')
const buildTime   = ref('')
const osArch      = ref('')

function goMetrics() {
  router.push('/metrics')
}

// ==============================
onMounted(load)

async function load() {
  const [st, list, wdList, liveList, subs, roots, p, refs] = await Promise.all([
    api.status(), api.sites(), api.webdavSources(), api.liveSources(), api.subscriptions(), api.subscriptionRoots(), api.prefs(),
    api.subRefs().catch(() => [] as SubRef[])
  ])
  subRefs.value = refs
  liveScanEnabled.value = p.liveScanEnabled !== false
  subName.value        = st.subName || ''
  subscriptions.value  = subs
  totalSites.value   = st.totalSites
  crawlSummary.value = st.crawlSummary || ''
  sites.value      = list
  enabledKeys.value = new Set(list.filter((s: Site) => s.enabled).map((s: Site) => s.key))
  wdSources.value   = wdList
  liveSources.value = liveList
  liveEnabledSet.value = new Set(liveList.filter((s) => s.enabled).map((s) => s.url))
  // 文本框内容只在首次加载时回填，避免用户正在编辑时被后续的 load()（比如
  // 切换某条订阅启停）覆盖掉还没保存的修改。没保存过根地址时，退化成用
  // 现有订阅的地址列表回填，老用户升级后文本框不会是空的。
  if (!rootsHydrated) {
    rootsHydrated = true
    subRootsText.value = roots.length ? roots.join('\n') : subs.map((s) => s.source).join('\n')
  }

  // 加载版本信息 + 各网盘上次识别到的数量（用于「识别影视」入口摘要）
  loadVersionInfo()
  // 不 await：摘要晚点出来无所谓，别拖慢设置页首屏
  void loadWdScanCache()
}

async function loadVersionInfo() {
  try {
    const res = await fetch('/api/version')
    const data = await res.json()
    appVersion.value = data.appVersion || 'v1.0.0'
    buildTime.value = data.buildTime || ''
    osArch.value = `${data.osType}/${data.arch}`
  } catch (err) {
    console.error('获取版本信息失败:', err)
    appVersion.value = 'v1.0.0'
  }
}

// ---------- 播放源 ----------
// 保存：把文本框里的根地址（一行一个，可以是普通订阅地址，也可以是聚合
// 清单地址如 tvboxmuti.json）递归展开成叶子（单链接）地址、去重后同步进
// 下面的订阅列表——新出现的新增（默认启用），还在的保留原有启停状态只刷新
// 内容，不再出现的删除。聚合清单上游的内容会变，所以每次点「保存」都会
// 重新整个展开一遍，而不是只展开一次就记死。
async function doSyncRoots() {
  const roots = subRootsText.value.split('\n').map((s) => s.trim()).filter(Boolean)
  if (!roots.length) { app.showTip('先填至少一个订阅或聚合清单地址'); return }
  subSyncing.value = true
  try {
    const r = await api.syncSubscriptionRoots(roots)
    const errCount = r.errs ? Object.keys(r.errs).length : 0
    app.showTip(
      `已保存：共 ${r.leaves} 个地址（新增 ${r.added}，移除 ${r.removed}）` +
      (errCount ? `，${errCount} 个展开失败` : '')
    )
    await load()
    invalidateSiteInfo()
    app.notifyFeedRefresh() // 通知首页重载 Feed
  } catch (e: any) {
    app.showTip('保存失败：' + humanizeApiError(e))
  } finally {
    subSyncing.value = false
  }
}

// 重新拉取某一条已有订阅（原地址再提交一次即可，后端按 ID 原地更新）。
async function refreshSub(s: Subscription) {
  subBusy.value = { ...subBusy.value, [s.id]: true }
  try {
    const r = await api.subscribe(s.source)
    app.showTip(`已刷新：共 ${r.sites} 站点 · ${r.lives} 个直播源`)
    await load()
    app.notifyFeedRefresh()
  } catch (e: any) {
    app.showTip('刷新失败：' + humanizeApiError(e))
  } finally {
    subBusy.value = { ...subBusy.value, [s.id]: false }
  }
}

async function toggleSub(s: Subscription, enabled: boolean) {
  try {
    await api.toggleSubscription(s.id, enabled)
    await load()
    invalidateSiteInfo()
    app.notifyFeedRefresh()
  } catch (e: any) { app.showTip('操作失败：' + humanizeApiError(e)) }
}

// 单仓源的全选/全部反选都走批量接口（一次请求，后端只重建一遍合并站源
// 列表）——不能挨个调 toggleSubscription 并发几十次，那样每次调用各自
// 触发一遍昂贵的 RebuildFromSubscriptions，互相抢占在树莓派上会导致部分
// 请求超时、最终只有一部分订阅真的变了。
async function selectAllSubs() {
  const targets = subscriptions.value.filter((s) => !s.enabled)
  if (!targets.length) return
  const updates: Record<string, boolean> = {}
  for (const s of targets) updates[s.id] = true
  try {
    await api.bulkToggleSubscriptions(updates)
    await load()
    invalidateSiteInfo()
    app.notifyFeedRefresh()
  } catch (e: any) { app.showTip('操作失败：' + humanizeApiError(e)) }
}
async function toggleAllSubs() {
  if (!subscriptions.value.length) return
  const updates: Record<string, boolean> = {}
  for (const s of subscriptions.value) updates[s.id] = !s.enabled
  try {
    await api.bulkToggleSubscriptions(updates)
    await load()
    invalidateSiteInfo()
    app.notifyFeedRefresh()
  } catch (e: any) { app.showTip('操作失败：' + humanizeApiError(e)) }
}

// 删除需要点两次确认（4 秒内再点一次才真的删），和「恢复出厂设置」按钮同一套交互。
function removeSub(s: Subscription) {
  if (confirmRemoveId.value !== s.id) {
    confirmRemoveId.value = s.id
    window.clearTimeout(crTimer)
    crTimer = window.setTimeout(() => (confirmRemoveId.value = ''), 4000)
    return
  }
  confirmRemoveId.value = ''
  doRemoveSub(s)
}

// 删掉某一条叶子订阅：如果它的根地址（或所属聚合清单）还留在上面文本框
// 里，下次点「保存」重新展开时可能会被重新发现、再次加回来——这不是
// bug，这条删除只在「保存」之间生效，是软删除。
async function doRemoveSub(s: Subscription) {
  try {
    await api.removeSubscription(s.id)
    app.showTip('已删除订阅')
    await load()
    invalidateSiteInfo()
    app.notifyFeedRefresh()
  } catch (e: any) { app.showTip('删除失败：' + humanizeApiError(e)) }
}

// ---------- 内容更新 ----------
async function doCrawl() {
  crawling.value = true
  const r = await api.triggerCrawl()
  if (!r.started && !r.running) {
    crawling.value = false
    app.showTip('内容已是最新，不需要重新抓取')
    return
  }
  app.showTip(r.running ? '已经在更新中…' : '已开始更新…')
  setTimeout(async () => {
    const st = await api.status()
    crawlSummary.value = st.crawlSummary || ''
    crawling.value = false
  }, 3000)
}

// ---------- 站源 ----------
const probingKey = ref('')
async function toggleSite(s: Site, val: boolean | string | number) {
  const on = val as boolean
  const prev = enabledKeys.value
  const next = new Set(prev)
  if (on) next.add(s.key); else next.delete(s.key)
  // 「不可用」站源可能只是暂时连不上：允许手动启用，但先探测一次；
  // 探测期间开关保持在「开」，失败就拨回去并弹提示。
  if (on && !s.usable) {
    enabledKeys.value = next
    probingKey.value = s.key
    try {
      await api.probeSite(s.key)
    } catch (e: any) {
      enabledKeys.value = prev
      app.showTip(`「${s.name}」启用失败：${humanizeApiError(e)}`)
      return
    } finally {
      probingKey.value = ''
    }
  }
  enabledKeys.value = next
  try {
    await api.setEnabled([...next])
  } catch (e: any) {
    enabledKeys.value = prev
    app.showTip(`「${s.name}」设置失败：${humanizeApiError(e)}`)
    return
  }
  invalidateSiteInfo()
  if (on) scanSiteAfterEnable(s)
}

// 扫描失败：弹窗给出完整的错误信息（站源名、接口地址、类型、原因），方便排查。
function showScanError(s: Site, err: string) {
  const kind = (s as any).kind ? `脚本站源（${(s as any).kind}）` : '标准 CMS 接口'
  const text = [
    `站源：${s.name}`,
    `标识：${s.key}`,
    `类型：${kind}`,
    `接口：${s.api}`,
    s.usable ? '' : `此前状态：不可用（${s.reason || '未知原因'}）`,
    '',
    `错误详情：${err}`
  ].filter((x, i, a) => x !== '' || (i > 0 && a[i - 1] !== '')).join('\n')
  app.showTip(`「${s.name}」扫描失败`)
  ElMessageBox.alert(text, '站源扫描失败', {
    confirmButtonText: '知道了',
    customStyle: { whiteSpace: 'pre-wrap', wordBreak: 'break-all' }
  }).catch(() => {})
}

// 启用站源后让后端扫一遍（取分类和影片总数），结果用 toast 告知，并刷新表格里的数字。
async function scanSiteAfterEnable(s: Site) {
  probingKey.value = s.key
  try {
    const r = await api.scanSite(s.key)
    if (!r.ok) {
      showScanError(s, r.error || '连不上站源')
      return
    }
    s.count = r.count
    invalidateSiteInfo()
    const n = r.exact === false ? `首页约 ${r.count} 部` : `${r.count} 部`
    app.showTip(r.count > 0
      ? `「${s.name}」扫描完成：${n}影片，${r.categories ?? 0} 个分类`
      : `「${s.name}」扫描完成：连上了，但没有影片（${r.categories ?? 0} 个分类）`)
  } catch (e: any) {
    showScanError(s, humanizeApiError(e))
  } finally {
    if (probingKey.value === s.key) probingKey.value = ''
  }
}

function setAllEnabled() {
  const keys = sites.value.filter((s: Site) => s.usable).map((s: Site) => s.key)
  enabledKeys.value = new Set(keys)
  api.setEnabled(keys)
  invalidateSiteInfo()
  app.showTip('已启用全部可用站源')
}

// 全部反选：每个可用站源的启停状态各自取反（跟「全选」不一样，不是统一
// 设成同一个值）。
function toggleAllSites() {
  const next = new Set(enabledKeys.value)
  for (const s of sites.value) {
    if (!s.usable) continue
    if (next.has(s.key)) next.delete(s.key); else next.add(s.key)
  }
  enabledKeys.value = next
  api.setEnabled([...next])
  invalidateSiteInfo()
}

async function speedTest() {
  testing.value = true
  speedResults.value = {}
  app.showTip('开始测速，约 40 秒…')
  try {
    const list = await api.sitesSpeed()
    for (const r of list) speedResults.value[r.key] = { ms: r.ms, ok: r.ok }
    speedTested.value = true
    const ok = list.filter((r: any) => r.ok).length
    app.showTip(`测速完成：${ok}/${list.length} 个可用，已按速度排序`)
    sites.value = [...sites.value].sort((a: Site, b: Site) => {
      const sa = speedResults.value[a.key]
      const sb = speedResults.value[b.key]
      if (!sa && !sb) return 0
      if (!sa) return 1; if (!sb) return -1
      if (sa.ok !== sb.ok) return sa.ok ? -1 : 1
      return sa.ms - sb.ms
    })
  } finally { testing.value = false }
}

function enableFastest5() {
  const okList = Object.entries(speedResults.value)
    .filter(([, v]) => v.ok).sort((a, b) => a[1].ms - b[1].ms).slice(0, 5).map(([k]) => k)
  if (!okList.length) { app.showTip('先测速再启用'); return }
  enabledKeys.value = new Set(okList)
  api.setEnabled(okList)
  invalidateSiteInfo()
  app.showTip('已启用最快 ' + okList.length + ' 个站源')
}

// ---------- 直播源 ----------
async function toggleLive(s: RawLive, val: boolean | string | number) {
  const on = val as boolean
  liveBusy.value = { ...liveBusy.value, [s.url]: true }
  try {
    // 后端「空列表 = 全部启用」，第一次关掉某一条时要先把「当前全部启用」
    // 展开成「除了这条之外全部启用」的显式列表，不能直接传一个只有这一
    // 条的数组——那样会把其它直播源也一起停掉。
    const next = new Set(liveEnabledSet.value.size ? liveEnabledSet.value : liveSources.value.map((l) => l.url))
    if (on) next.add(s.url); else next.delete(s.url)
    liveEnabledSet.value = next
    await api.setLiveSourcesEnabled([...next])
    invalidateSiteInfo()
  } catch (e: any) {
    app.showTip('操作失败：' + humanizeApiError(e))
  } finally {
    liveBusy.value = { ...liveBusy.value, [s.url]: false }
  }
}

function selectAllLives() {
  const urls = liveSources.value.map((l) => l.url)
  liveEnabledSet.value = new Set(urls)
  api.setLiveSourcesEnabled(urls)
  invalidateSiteInfo()
}
function toggleAllLives() {
  const next = new Set(liveEnabledSet.value)
  for (const l of liveSources.value) {
    if (next.has(l.url)) next.delete(l.url); else next.add(l.url)
  }
  liveEnabledSet.value = next
  api.setLiveSourcesEnabled([...next])
  invalidateSiteInfo()
}

// 单仓源表（几十条）；站源/直播源只带下标，hover 时才展开成名字
const subRefs = ref<SubRef[]>([])
const subTip = ref<{ names: string[]; head?: string; x: number; y: number; cols: number } | null>(null)
const subTipEl = ref<HTMLElement | null>(null)
function hideSubTip() { subTip.value = null }
// 悬停提示不滚动（鼠标进不了弹层）：完整显示，条数多就分多列，
// 并在渲染后量一下尺寸，把弹层挪到窗口里面。
function showSubTip(e: MouseEvent, idx?: number[], head?: string) {
  const names = (idx || []).map((i) => subRefs.value[i]).filter(Boolean).map((r) => r.name || r.source)
  const target = e.currentTarget as HTMLElement
  const r = (target.closest('.vsrc') || target).getBoundingClientRect() // 整个单元格，弹层不能盖住它
  const lineH = 21
  const cols = Math.max(1, Math.ceil((names.length * lineH + 40) / (window.innerHeight * 0.85)))
  subTip.value = { names, head, x: r.left, y: r.bottom + 4, cols }
  void nextTick(() => {
    const el = subTipEl.value
    if (!el || !subTip.value) return
    const w = el.offsetWidth, h = el.offsetHeight
    const vw = window.innerWidth, vh = window.innerHeight, g = 4, m = 8
    const clampX = (x: number) => Math.max(m, Math.min(x, vw - w - m))
    const clampY = (y: number) => Math.max(m, Math.min(y, vh - h - m))
    // 优先级：下方 → 上方 → 右侧 → 左侧，都是完全放得下且不压住单元格；
    // 全都放不下（弹层特别大）就选空间最大的一侧，再往窗口里挪。
    let x: number, y: number
    if (r.bottom + g + h <= vh - m) { x = clampX(r.left); y = r.bottom + g }
    else if (r.top - g - h >= m) { x = clampX(r.left); y = r.top - g - h }
    else if (r.right + g + w <= vw - m) { x = r.right + g; y = clampY(r.top) }
    else if (r.left - g - w >= m) { x = r.left - g - w; y = clampY(r.top) }
    else {
      const room = { below: vh - r.bottom, above: r.top, right: vw - r.right, left: r.left }
      const best = Object.entries(room).sort((a, b) => b[1] - a[1])[0][0]
      if (best === 'below') { x = clampX(r.left); y = r.bottom + g }
      else if (best === 'above') { x = clampX(r.left); y = r.top - g - h }
      else if (best === 'right') { x = r.right + g; y = clampY(r.top) }
      else { x = r.left - g - w; y = clampY(r.top) }
    }
    subTip.value = { ...subTip.value, x, y }
  })
}
// 点播源有上千条时一次渲染全部（每条一个开关）会卡，分批显示
const vodShowN = ref(300)
const vodRows = computed(() => sites.value.slice(0, vodShowN.value))

function enabledCount() {
  return sites.value.filter((s: Site) => s.usable && enabledKeys.value.has(s.key)).length
}

function speedText(key: string) {
  const r = speedResults.value[key]
  if (!r) return ''
  return r.ok ? r.ms + ' ms' : '不通'
}

function speedOk(key: string): boolean | null {
  const r = speedResults.value[key]
  return r ? r.ok : null
}

// ---------- 识别影视 ----------
// 与鸿蒙版一致：递归扫描目录树，把视频文件按命名规范聚合成「电影 / 剧集」。
// 结果由后端缓存（store.SaveWebdavScan），网盘页进入源时优先读缓存。
const wdScanOpen = ref(false)
const wdScanSrcId = ref('')
const wdScanDepth = ref(6)
const wdScanning = ref(false)
const wdScanMsg = ref('')
const wdScanMsgOk = ref(false)
const wdScanCount = ref(0)
// 每个源上次识别到的数量，用于在入口上显示摘要
const wdScanCache = ref<Record<string, number>>({})

const wdScanSummary = computed(() => {
  const total = Object.values(wdScanCache.value).reduce((a, b) => a + b, 0)
  if (total > 0) {
    const n = Object.keys(wdScanCache.value).length
    return `已识别 ${total} 部${n > 1 ? ` · ${n} 个网盘` : ''}`
  }
  return '扫描网盘目录，自动聚合成电影 / 剧集'
})

const wdScanSrc = computed(() => wdSources.value.find((s) => s.id === wdScanSrcId.value))

async function loadWdScanCache() {
  // 逐个源读缓存；没扫过的接口会返回空数组
  const out: Record<string, number> = {}
  await Promise.all(
    wdSources.value.map(async (s) => {
      try {
        const list = await api.webdavVods(s.id)
        if (list.length > 0) out[s.id] = list.length
      } catch {
        /* 单个源失败不影响其他 */
      }
    })
  )
  wdScanCache.value = out
}

function openWdScan() {
  if (!wdSources.value.length) return
  wdScanSrcId.value = wdSources.value[0].id
  wdScanMsg.value = ''
  wdScanMsgOk.value = false
  wdScanCount.value = wdScanCache.value[wdScanSrcId.value] || 0
  wdScanOpen.value = true
}

async function doWdScan() {
  const src = wdScanSrc.value
  if (!src) {
    wdScanMsg.value = '请选择要扫描的网盘'
    wdScanMsgOk.value = false
    return
  }
  wdScanning.value = true
  wdScanMsg.value = '正在扫描目录…大网盘可能要十几秒'
  wdScanMsgOk.value = false
  try {
    const list = await api.webdavScan(src, wdScanDepth.value)
    wdScanCount.value = list.length
    wdScanCache.value = { ...wdScanCache.value, [src.id]: list.length }
    if (list.length === 0) {
      wdScanMsg.value = '没识别到影视。可能是目录层级超过扫描深度，或文件名不含集数标记'
    } else {
      const series = list.filter((v) => v.kind === 'series').length
      wdScanMsg.value = `识别到 ${list.length} 部（电影 ${list.length - series} · 剧集 ${series}）`
      wdScanMsgOk.value = true
    }
  } catch (e: any) {
    wdScanMsg.value = humanizeApiError(e)
    wdScanMsgOk.value = false
  }
  wdScanning.value = false
}

// 扫完跳去网盘页看结果（网盘页会优先读缓存，不会重复扫）
function gotoWdScan() {
  const src = wdScanSrc.value
  wdScanOpen.value = false
  router.push({ path: '/webdav', query: src ? { src: src.id } : {} })
}

// ---------- 账号 ----------
async function doLogout() {
  await logout()
  router.replace({ name: 'login' })
}

// ---------- 网盘 ----------
function openWdAdd() {
  wdForm.value = { id: '', name: '', url: '', user: '', pass: '', root: '' }
  wdHasSavedPass.value = false
  wdMsg.value = ''
  wdEditOpen.value = true
}

function openWdEdit(s: WebdavSource) {
  // 列表接口不回显真实密码（拿到的是 ******）。不能把掩码填进密码框：
  // 一是看起来像「密码自己变成了星号」，二是原样提交/测试连接会用 ****** 去认证，必然 401。
  // 这里留空，并把「已有密码」告诉用户；留空提交时由服务端沿用已存密码。
  wdForm.value = { ...s, pass: '' }
  wdHasSavedPass.value = !!s.pass
  wdMsg.value = ''
  wdEditOpen.value = true
}

async function testWd() {
  if (!wdForm.value.url.trim()) { wdMsg.value = '先填服务器地址'; wdMsgOk.value = false; return }
  wdTesting.value = true
  try {
    const r = await api.webdavProbe(wdForm.value)
    wdMsg.value  = `连接成功，根目录有 ${r.count} 项`; wdMsgOk.value = true
  } catch (e: any) { wdMsg.value = humanizeApiError(e); wdMsgOk.value = false }
  wdTesting.value = false
}

async function saveWd() {
  const url = wdForm.value.url.trim()
  if (!url) { wdMsg.value = '请填服务器地址'; wdMsgOk.value = false; return }
  if (!/^https?:\/\//.test(url)) { wdMsg.value = '地址要以 http:// 或 https:// 开头'; wdMsgOk.value = false; return }
  const f = { ...wdForm.value, url }
  if (!f.name) { try { f.name = new URL(url).host } catch { f.name = url } }
  await api.saveWebdavSource(f)
  wdSources.value = await api.webdavSources()
  await loadWdScanCache()
  wdEditOpen.value = false
  app.showTip('已保存「' + f.name + '」')
}

async function removeWd(s: WebdavSource) {
  await api.removeWebdavSource(s.id)
  wdSources.value = await api.webdavSources()
  await loadWdScanCache()
  wdEditOpen.value = false
  app.showTip('已删除「' + s.name + '」')
}

// ---------- 数据 ----------
async function clearHistory() {
  if (!confirmClear.value) {
    confirmClear.value = true
    app.showTip('再点一次确认清除播放记录')
    if (ccTimer) clearTimeout(ccTimer)
    ccTimer = window.setTimeout(() => confirmClear.value = false, 6000)
    return
  }
  confirmClear.value = false
  if (ccTimer) clearTimeout(ccTimer)
  await api.clearHistory()
  app.showTip('已清除播放记录')
}
</script>

<template>
  <div class="page page--fixed">
    <div class="tab-head">
    <TopBar />
    </div>
    <div class="settings-layout tab-body tab-body--split">

      <!-- 左侧导航 -->
      <nav class="settings-nav">
        <div
          v-for="n in navItems"
          :key="n.key"
          class="nav-item"
          :class="{ active: navKey === n.key }"
          @click="navKey = n.key"
        >
          <span class="nav-bar"></span>
          <span class="nav-label">{{ n.label }}</span>
        </div>
      </nav>

      <!-- 细分割线 -->
      <div class="nav-divider"></div>

      <!-- 右侧内容区 -->
      <div class="settings-content">

        <!-- ========== 播放源 ========== -->
        <template v-if="navKey === 'source'">
          <div class="section-label">播放源</div>
          <div class="card">
            <!-- 订阅源：可以同时添加多个来源，站源/直播源按规则合并去重 -->
            <div class="srow srow-sub">
              <div class="srow-sub-head">
                <span class="srow-title">订阅源</span>
                <span v-if="subscriptions.length" class="srow-val sub-name">
                  {{ subscriptions.length }} 个来源 · 共 {{ totalSites }} 站源
                </span>
                <span v-else class="srow-dim">未订阅</span>
              </div>
              <div class="srow-sub-body">
                <el-input
                  v-model="subRootsText"
                  type="textarea"
                  :rows="4"
                  placeholder="订阅或聚合清单地址，一行一个（聚合清单，比如 tvboxmuti.json，会在「保存」时自动递归展开成其中每一个单独地址）"
                />
              </div>
              <div class="sub-save-row">
                <el-button type="primary" size="small" :loading="subSyncing" @click="doSyncRoots">保存</el-button>
                <span class="srow-dim">保存会重新展开全部地址并同步下方列表</span>
              </div>
              <!-- 单仓源：上面订阅源地址递归展开、去重后的叶子地址，每条
                   都是一个独立的单一来源（相对「聚合清单」这种带菜单的
                   多来源地址而言） -->
            </div>
            <template v-if="subscriptions.length">
              <div class="sdiv"></div>
              <div class="srow srow-clickable" @click="showSubList = !showSubList">
                <div class="srow-left">
                  <span class="srow-title">单仓源</span>
                  <span class="srow-dim">{{ subscriptions.length }} 个 · {{ showSubList ? '收起' : '展开' }}</span>
                </div>
                <span class="arrow">›</span>
              </div>
              <div v-if="showSubList" class="list-actions list-actions-pad">
                <el-button size="small" text @click="selectAllSubs">全选</el-button>
                <el-button size="small" text @click="toggleAllSubs">全部反选</el-button>
              </div>
                <div v-if="showSubList" class="sub-list" style="padding: 0 18px 12px">
                  <div v-for="s in subscriptions" :key="s.id" class="sub-item" :class="{ 'sub-item-off': !s.enabled }">
                    <div class="sub-item-main">
                      <div class="sub-item-top">
                        <span class="sub-item-name">{{ s.name || '（未命名订阅）' }}</span>
                        <span class="sub-item-stat">{{ s.sites }} 站源 · {{ s.lives }} 直播源</span>
                      </div>
                      <span class="sub-item-url" :title="s.source">{{ s.source }}</span>
                      <span v-if="s.err" class="sub-item-err">⚠ {{ s.err }}</span>
                    </div>
                    <div class="sub-item-ops">
                      <el-switch
                        :model-value="s.enabled"
                        size="small"
                        @change="(v: boolean | string | number) => toggleSub(s, v as boolean)"
                      />
                      <el-button size="small" text :loading="subBusy[s.id]" @click="refreshSub(s)">刷新</el-button>
                      <el-button size="small" text type="danger" @click="removeSub(s)">
                        {{ confirmRemoveId === s.id ? '确认？' : '删除' }}
                      </el-button>
                    </div>
                  </div>
                </div>
            </template>
            <div class="sdiv"></div>
            <!-- 点播源：内容来自上面订阅源合并后的结果，可单条启停——关掉
                 某个点播源之后，它就不会再出现在点播页/首页里（跟「站源」
                 标签页共用同一套启停状态） -->
            <div class="srow srow-clickable" @click="showVodSources = !showVodSources">
              <div class="srow-left">
                <span class="srow-title">点播源</span>
                <span class="srow-dim">{{ sites.length }} 个 · 已启用 {{ enabledCount() }} · {{ showVodSources ? '收起' : '展开' }}</span>
              </div>
              <span class="arrow">›</span>
            </div>
            <template v-if="showVodSources">
              <p v-if="!sites.length" class="note" style="padding:12px 18px 16px">暂无点播源，先在上面「订阅源」里保存订阅地址。</p>
              <div v-if="sites.length" class="list-actions list-actions-pad">
                <el-button size="small" text @click="setAllEnabled">全选</el-button>
                <el-button size="small" text @click="toggleAllSites">全部反选</el-button>
              </div>
              <div class="vod-src-grid" @mouseleave="hideSubTip">
                <div v-for="s in vodRows" :key="s.key" class="vsrc" :class="{ 'vsrc-off': !enabledKeys.has(s.key) }">
                  <el-switch
                    :model-value="enabledKeys.has(s.key)"
                    size="small"
                    :loading="probingKey === s.key"
                    @change="(v: any) => toggleSite(s, v)"
                  />
                  <span class="vsrc-name" @mouseenter="showSubTip($event, s.subIdx)" @mouseleave="hideSubTip">{{ s.name }}</span>
                  <span class="vsrc-val" :class="{ bad: !s.usable }">{{ s.usable ? s.count : '不可用' }}</span>
                </div>
              </div>
              <div v-if="sites.length > vodShowN" class="list-actions list-actions-pad">
                <el-button size="small" text @click="vodShowN += 200">再显示 200 个（{{ vodShowN }}/{{ sites.length }}）</el-button>
                <el-button size="small" text @click="vodShowN = sites.length">全部显示</el-button>
              </div>
            </template>
            <div class="sdiv"></div>
            <!-- 直播源：可单条启停——关掉某个直播源之后，直播页合并出的
                 频道目录就不会再混进它的线路。播放时仍会自动合并全部已
                 启用的源、按线路测速切到最好的，不需要手动选「当前使用」 -->
            <div class="srow srow-clickable" @click="showLiveSources = !showLiveSources">
              <div class="srow-left">
                <span class="srow-title">直播源</span>
                <span class="srow-dim">{{ liveSources.length }} 个 · {{ showLiveSources ? '收起' : '展开' }}</span>
              </div>
              <span class="arrow">›</span>
            </div>
            <template v-if="showLiveSources">
              <p v-if="!liveSources.length" class="note" style="padding:12px 18px 16px">暂无直播源，先在上面「订阅源」里保存含直播源的订阅地址。</p>
              <div v-if="liveSources.length" class="list-actions list-actions-pad">
                <el-button size="small" text @click="selectAllLives">全选</el-button>
                <el-button size="small" text @click="toggleAllLives">全部反选</el-button>
              </div>
              <div class="vod-src-grid" @mouseleave="hideSubTip">
                <div v-for="p in liveSources" :key="p.url" class="vsrc" :class="{ 'vsrc-off': !liveEnabledSet.has(p.url) }">
                  <el-switch
                    :model-value="liveEnabledSet.has(p.url)"
                    size="small"
                    :loading="liveBusy[p.url]"
                    @change="(v: any) => toggleLive(p, v)"
                  />
                  <span class="vsrc-name" @mouseenter="showSubTip($event, p.subIdx, p.url)" @mouseleave="hideSubTip">{{ p.name }}</span>
                </div>
              </div>
            </template>
          </div>
        </template>

        <!-- ========== 内容更新 ========== -->
        <template v-else-if="navKey === 'update'">
          <div class="section-label">内容更新</div>
          <div class="card">
            <div class="srow">
              <div class="srow-left">
                <span class="srow-title">上次更新</span>
                <span class="srow-dim">{{ crawlSummary || '暂无更新记录，可以点「立即更新」' }}</span>
              </div>
            </div>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" @click="doCrawl">
              <span class="srow-title">{{ crawling ? '正在抓取最新影片…' : '立即更新' }}</span>
              <span class="arrow">›</span>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <div class="srow-left">
                <span class="srow-title">直播可播性后台扫描</span>
                <span class="srow-dim">逐个测试直播频道能不能播，喂「直播 → 可播频道」分类；低优先级运行，不抢正常请求的资源</span>
              </div>
              <el-switch
                v-model="liveScanEnabled"
                size="small"
                @change="(v: boolean | string | number) => toggleLiveScan(v as boolean)"
              />
            </div>
          </div>
          <div class="note">每 24 小时自动刷新远程配置并抓取各站最新影片；这期间点「立即更新」内容本来就是最新的，不会重复抓取。</div>
        </template>

        <!-- ========== 网盘 ========== -->
        <template v-else-if="navKey === 'webdav'">
          <div class="section-label">网盘</div>
          <div class="card">
            <div class="srow srow-clickable" @click="openWdAdd">
              <div class="srow-left">
                <span class="srow-title">添加挂载</span>
                <span class="srow-dim">{{ wdSources.length }} 个已挂载</span>
              </div>
              <span class="arrow">›</span>
            </div>
            <!-- 识别影视：与鸿蒙版一致，扫目录树把视频文件聚合成电影/剧集 -->
            <div class="sdiv"></div>
            <div v-if="wdSources.length" class="srow srow-clickable" @click="openWdScan">
              <div class="srow-left">
                <span class="srow-title">识别影视</span>
                <span class="srow-dim">{{ wdScanSummary }}</span>
              </div>
              <span class="arrow">›</span>
            </div>
            <div v-else class="srow srow-disabled">
              <div class="srow-left">
                <span class="srow-title">识别影视</span>
                <span class="srow-dim">先添加一个网盘挂载</span>
              </div>
            </div>
            <template v-if="!wdSources.length">
              <div class="sdiv"></div>
              <p class="note" style="padding:12px 18px 16px">挂载 WebDAV 网盘（Alist / 群晖 / Nextcloud 等）后，可在网盘页浏览目录、识别并播放影视资源。</p>
            </template>
            <template v-else>
              <div v-for="(s, i) in wdSources" :key="s.id">
                <div class="sdiv"></div>
                <div class="srow srow-clickable" @click="openWdEdit(s)">
                  <div class="srow-left">
                    <span class="srow-title">{{ s.name }}</span>
                    <span class="srow-dim srow-url">{{ s.url }}</span>
                  </div>
                  <span class="arrow">›</span>
                </div>
              </div>
            </template>
          </div>
        </template>

        <!-- ========== 数据 ========== -->
        <template v-else-if="navKey === 'data'">
          <div class="section-label">数据</div>
          <div class="card">
            <div class="srow">
              <span class="srow-title">访问口令</span>
              <span class="srow-val">服务端设置 -token 时填写</span>
            </div>
            <div class="srow">
              <el-input
                v-model="authTokenInput"
                size="small"
                type="password"
                show-password
                placeholder="留空表示未启用口令"
                class="token-input"
              />
              <el-button size="small" type="primary" @click="saveAuthToken">保存</el-button>
            </div>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" @click="exportBackup">
              <span class="srow-title">导出备份</span>
              <span class="srow-val">配置 / 收藏 / 历史 / 偏好</span>
              <span class="arrow">›</span>
            </div>
            <div class="sdiv"></div>
            <label class="srow srow-clickable" style="cursor:pointer">
              <span class="srow-title">导入备份</span>
              <span class="srow-val">整体替换当前数据</span>
              <span class="arrow">›</span>
              <input type="file" accept="application/json,.json" style="display:none" @change="importBackup" />
            </label>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" :class="{ warn: confirmReset }" @click="resetAll">
              <span class="srow-title" :class="{ warn: confirmReset }">
                {{ confirmReset ? '再次点击确认恢复出厂' : '恢复出厂设置' }}
              </span>
              <span class="arrow">›</span>
            </div>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" :class="{ warn: confirmClear }" @click="clearHistory">
              <span class="srow-title" :class="{ warn: confirmClear }">
                {{ confirmClear ? '再次点击确认清除播放记录' : '清除播放记录' }}
              </span>
              <span class="arrow">›</span>
            </div>
          </div>
        </template>

        <!-- ========== 显示 ==========
             跟上面「数据」不同：这里全是纯客户端/浏览器本机的显示偏好
             （外观主题走 localStorage，网格列数走 cookie），不写进
             store.json、不跟账号数据一起导出/导入，换个浏览器或设备
             就得各自重新设一遍，所以单独拆一个入口。 -->
        <template v-else-if="navKey === 'display'">
          <div class="section-label">界面</div>
          <div class="card">
            <div class="srow">
              <span class="srow-title">外观</span>
              <span class="theme-chips">
                <span
                  v-for="t in ([{ k: 'dark', n: '深色' }, { k: 'light', n: '浅色' }, { k: 'system', n: '跟随系统' }] as const)"
                  :key="t.k"
                  class="chip"
                  :class="{ active: themeMode === t.k }"
                  @click="changeTheme(t.k)"
                >{{ t.n }}</span>
              </span>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">播放历史</span>
              <span class="srow-val">不记录：不保存任何播放记录；仅本机：只存在本浏览器；同步：存服务端，各设备共享。三种记录互相独立，切换不会迁移已有记录</span>
            </div>
            <div class="srow">
              <span class="srow-val" style="display:flex;gap:8px;flex-wrap:wrap">
                <span
                  v-for="m in HIST_MODES"
                  :key="m.k"
                  class="chip"
                  :class="{ active: historyMode === m.k }"
                  @click="changeHistoryMode(m.k)"
                >{{ m.n }}</span>
              </span>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">收藏</span>
              <span class="srow-val">不使用：收藏列表为空，收藏按钮不生效；仅本机：只存在本浏览器（含分组）；同步：存服务端，各设备共享。三份收藏互相独立，切换不会迁移已有收藏</span>
            </div>
            <div class="srow">
              <span class="srow-val" style="display:flex;gap:8px;flex-wrap:wrap">
                <span
                  v-for="m in FAV_MODES"
                  :key="m.k"
                  class="chip"
                  :class="{ active: favMode === m.k }"
                  @click="changeFavMode(m.k)"
                >{{ m.n }}</span>
              </span>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">每行列数</span>
              <span class="srow-val">点播/首页/搜索/收藏的卡片网格，默认按窗口宽度自动适应，可手动固定（适合电视等大屏）</span>
            </div>
            <div class="srow">
              <el-input-number v-model="gridColsModel" :min="1" :max="20" size="small" />
              <el-button size="small" text @click="resetGridCols">默认/自动</el-button>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">最近更新条数</span>
              <span class="srow-val">首页榜单（最近更新/最热剧等）最多显示多少条，0 = 全部（不会超过已抓取的总数）</span>
            </div>
            <div class="srow">
              <el-input-number v-model="feedLimitModel" :min="0" :max="5000" :step="10" size="small" />
              <el-button size="small" text @click="setFeedLimit(0)">默认/全部</el-button>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">点播每页条数</span>
              <span class="srow-val">点播页每页显示多少条，0 = 跟随站源自己的分页大小；设大了会多拉几页再拼起来，加载会慢一些</span>
            </div>
            <div class="srow">
              <el-input-number v-model="vodPerPageModel" :min="0" :max="200" :step="10" size="small" />
              <el-button size="small" text @click="setVodPerPage(0)">默认</el-button>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">顶栏时钟</span>
              <span class="srow-val">分别控制顶栏右上角时钟显示哪些内容</span>
            </div>
            <div class="srow">
              <span class="srow-left"><span class="srow-title">显示日期</span></span>
              <el-switch v-model="showClockDate" size="small" />
            </div>
            <div class="srow">
              <span class="srow-left"><span class="srow-title">显示星期</span></span>
              <el-switch v-model="showClockDow" size="small" />
            </div>
            <div class="srow">
              <span class="srow-left"><span class="srow-title">显示时间</span></span>
              <el-switch v-model="showClockTime" size="small" />
            </div>
          </div>
        </template>

        <!-- ========== 关于 ========== -->
        <template v-else-if="navKey === 'system'">
          <div class="section-label">系统</div>
          <div class="card sys-card" v-if="sysLoading && !sysSchema.length"><div class="srow"><span class="srow-dim">加载中…</span></div></div>
          <template v-else>
            <div class="sys-bar">
              <span class="srow-dim">保存位置：{{ sysPath }}</span>
              <span class="sys-bar-btns">
                <span class="chip" @click="resetSystem">恢复默认</span>
                <span class="chip" :class="{ active: sysDirtyKeys.length }" @click="saveSystem">{{ sysSaving ? '保存中…' : sysDirtyKeys.length ? `保存（${sysDirtyKeys.length} 项）` : '已保存' }}</span>
              </span>
            </div>
            <div v-if="sysNeedRestart" class="sys-warn">含需重启生效的项：保存后请重启后端。</div>
            <div v-for="g in sysMainGroups" :key="g.name" class="card sys-card">
              <div class="sys-group">{{ g.name }}</div>
              <div class="sys-grid"><div v-for="it in g.items" :key="it.key" class="sys-item" :class="{ 'sys-wide': it.kind === 'text' }">
                <div class="sys-item-head">
                  <span class="srow-title">{{ it.label }}<span v-if="it.restart" class="sys-tag">需重启</span><span v-if="sysOverrides.includes(it.key)" class="sys-tag over">命令行已指定，覆盖此项</span></span>
                  <span v-if="it.kind === 'int'" class="sys-input">
                    <input type="number" v-model.number="sysVals[it.key]" :min="it.min" :max="it.max"
                      :class="{ dirty: sysVals[it.key] !== sysSaved[it.key] }" />
                    <span class="srow-dim">{{ it.unit }}</span>
                    <span v-if="sysVals[it.key] !== it.def" class="sys-def" @click="sysVals[it.key] = it.def">默认 {{ it.def }}</span>
                  </span>
                  <span v-else-if="it.kind === 'bool'" class="sys-input">
                    <input type="checkbox" v-model="sysVals[it.key]" />
                  </span>
                </div>
                <input v-if="it.kind === 'text' && it.secret" v-model="sysVals[it.key]" class="sys-text sys-line" type="password" autocomplete="new-password" placeholder="留空表示不设置" />
                <input v-else-if="it.kind === 'text' && it.placeholder" v-model="sysVals[it.key]" class="sys-text sys-line" spellcheck="false" :placeholder="it.placeholder" />
                <textarea v-else-if="it.kind === 'text'" v-model="sysVals[it.key]" class="sys-text" :rows="it.key === 'ssh.jump' || it.key === 'srv.addr' ? 3 : 1" spellcheck="false"
                  :placeholder="it.env ? `留空使用环境变量 ${it.env}` : it.key === 'srv.addr' ? '留空 = :8090；例如 127.0.0.1:8090, 192.168.1.10:9000' : '留空使用自动查找'"></textarea>
                <div v-if="it.desc" class="srow-dim sys-desc" :title="it.desc">{{ it.desc }}</div>
                <div v-if="it.key === 'ssh.jump'" class="sys-test">
                  <span class="chip" @click="testJump">{{ sysTesting ? '测试中…' : '测试连通' }}</span>
                  <div v-for="r in sysTest || []" :key="r.cmd" class="sys-test-row" :class="r.ok ? 'ok' : 'bad'">
                    {{ r.ok ? '✓' : '✗' }} {{ r.cmd }} · {{ r.ms }}ms<span v-if="r.error"> · {{ r.error }}</span>
                  </div>
                </div>
              </div></div>
            </div>
            <div class="card sys-card">
              <div class="sys-group sys-group-bar">
                <span>启动参数（需重启后端生效）</span>
                <span class="chip" :class="{ active: !sysRestarting }" @click="!sysRestarting && restartBackend()">{{ sysRestarting ? '重启中…' : '重启后端' }}</span>
              </div>
              <div v-if="sysListening.length" class="sys-item"><span class="srow-dim">当前实际监听：{{ sysListening.join('，') }}</span></div>
              <div class="sys-grid"><div v-for="it in sysLaunchItems" :key="it.key" class="sys-item" :class="{ 'sys-wide': it.kind === 'text' }">
                <div class="sys-item-head">
                  <span class="srow-title">{{ it.label }}<span v-if="it.restart" class="sys-tag">需重启</span><span v-if="sysOverrides.includes(it.key)" class="sys-tag over">命令行已指定，覆盖此项</span></span>
                  <span v-if="it.kind === 'int'" class="sys-input">
                    <input type="number" v-model.number="sysVals[it.key]" :min="it.min" :max="it.max"
                      :class="{ dirty: sysVals[it.key] !== sysSaved[it.key] }" />
                    <span class="srow-dim">{{ it.unit }}</span>
                    <span v-if="sysVals[it.key] !== it.def" class="sys-def" @click="sysVals[it.key] = it.def">默认 {{ it.def }}</span>
                  </span>
                  <span v-else-if="it.kind === 'bool'" class="sys-input">
                    <input type="checkbox" v-model="sysVals[it.key]" />
                  </span>
                </div>
                <input v-if="it.kind === 'text' && it.secret" v-model="sysVals[it.key]" class="sys-text sys-line" type="password" autocomplete="new-password" placeholder="留空表示不设置" />
                <input v-else-if="it.kind === 'text' && it.placeholder" v-model="sysVals[it.key]" class="sys-text sys-line" spellcheck="false" :placeholder="it.placeholder" />
                <textarea v-else-if="it.kind === 'text'" v-model="sysVals[it.key]" class="sys-text" :rows="it.key === 'ssh.jump' || it.key === 'srv.addr' ? 3 : 1" spellcheck="false"
                  :placeholder="it.env ? `留空使用环境变量 ${it.env}` : it.key === 'srv.addr' ? '留空 = :8090；例如 127.0.0.1:8090, 192.168.1.10:9000' : '留空使用自动查找'"></textarea>
                <div v-if="it.desc" class="srow-dim sys-desc" :title="it.desc">{{ it.desc }}</div>
              </div></div>
            </div>
          </template>
        </template>

        <template v-else-if="navKey === 'about'">
          <div class="section-label">关于</div>
          <div class="card">
            <div class="srow">
              <span class="srow-title">版本</span>
              <span class="srow-val">{{ appVersion }}</span>
            </div>
            <div class="sdiv" v-if="buildTime"></div>
            <div class="srow" v-if="buildTime">
              <span class="srow-title">构建时间</span>
              <span class="srow-dim">{{ buildTime }}</span>
            </div>
            <div class="sdiv" v-if="osArch"></div>
            <div class="srow" v-if="osArch">
              <span class="srow-title">平台架构</span>
              <span class="srow-dim">{{ osArch }}</span>
            </div>
            <template v-if="authState.needLogin">
              <div class="sdiv"></div>
              <div class="srow">
                <span class="srow-title">当前账号</span>
                <span class="srow-val">{{ authState.user || '已登录' }}</span>
              </div>
              <div class="sdiv"></div>
              <div class="srow srow-clickable" @click="doLogout">
                <span class="srow-title">退出登录</span>
                <span class="srow-val warn-text">退出</span>
              </div>
            </template>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" @click="showPrivacy = !showPrivacy">
              <span class="srow-title">隐私政策</span>
              <span class="srow-val">{{ showPrivacy ? '收起' : '查看' }}</span>
              <span class="arrow" style="margin-left:8px">›</span>
            </div>
            <template v-if="showPrivacy">
              <div class="sdiv"></div>
              <div class="privacy-block">
                <p>本应用不收集任何个人信息，没有自己的服务器。</p>
                <p>· 本机保存：源地址、收藏、历史、播放进度——均不上传。</p>
                <p>· 网络请求只发往你填写的第三方地址，不经过开发者。</p>
                <p>· 无广告、无统计 SDK、无账号。</p>
                <p>· 本应用为本地播放器，不提供、不存储、不分发任何影视内容；内容全部来自你自行填写的第三方接口。</p>
              </div>
            </template>
            <div class="sdiv"></div>
            <div class="srow srow-clickable" @click="goMetrics">
              <span class="srow-title">性能监控</span>
              <span class="srow-val">查看运行指标</span>
              <span class="arrow" style="margin-left:8px">›</span>
            </div>
            <div class="sdiv"></div>
            <div class="srow">
              <span class="srow-title">技术栈</span>
              <span class="srow-dim">Vue3 + Vite4 + TypeScript + Element Plus + Go</span>
            </div>
          </div>

          <!-- 升级检测 -->
          <div class="section-label" style="margin-top: 20px">系统更新</div>
          <UpgradePanel />
        </template>

      </div>
    </div>
  </div>

  <!-- ========== 识别影视弹窗 ========== -->
  <el-dialog v-model="wdScanOpen" title="识别影视" width="min(520px, 92vw)" append-to-body>
    <div class="wd-form">
      <p class="scan-tip">递归扫描所选网盘的目录树，把视频文件按命名规范聚合成「电影 / 剧集」，识别完成后可在网盘页选集播放。</p>

      <div class="scan-field">
        <span class="scan-label">网盘</span>
        <el-select v-model="wdScanSrcId" style="width: 100%" @change="wdScanCount = wdScanCache[wdScanSrcId] || 0">
          <el-option v-for="s in wdSources" :key="s.id" :label="s.name" :value="s.id" />
        </el-select>
      </div>

      <div class="scan-field">
        <span class="scan-label">扫描深度</span>
        <el-select v-model="wdScanDepth" style="width: 100%">
          <el-option :value="3" label="3 层 · 快（目录结构简单时够用）" />
          <el-option :value="5" label="5 层 · 推荐" />
          <el-option :value="6" label="6 层 · 默认" />
          <el-option :value="8" label="8 层 · 最深（大网盘较慢）" />
        </el-select>
      </div>

      <p v-if="wdScanCount > 0 && !wdScanMsg" class="scan-cached">
        上次识别到 {{ wdScanCount }} 部，可直接去网盘页查看，或重新扫描。
      </p>
      <p v-if="wdScanMsg" class="wd-msg" :class="{ ok: wdScanMsgOk }">{{ wdScanMsg }}</p>
    </div>
    <template #footer>
      <div class="wd-footer">
        <el-button :disabled="wdScanning || wdScanCount === 0" @click="gotoWdScan">查看结果</el-button>
        <div>
          <el-button :disabled="wdScanning" @click="wdScanOpen = false">关闭</el-button>
          <el-button type="primary" :loading="wdScanning" @click="doWdScan">
            {{ wdScanning ? '正在识别…' : (wdScanCount > 0 ? '重新识别' : '开始识别') }}
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>

  <!-- ========== 网盘编辑弹窗 ========== -->
  <el-dialog
    v-model="wdEditOpen"
    :title="wdForm.id ? '编辑挂载' : '添加挂载'"
    width="min(560px, 92vw)"
    append-to-body
  >
    <div class="wd-form">
      <el-input v-model="wdForm.name" placeholder="名称（可留空，默认取域名）" clearable class="wd-input" />
      <el-input v-model="wdForm.url" placeholder="服务器地址，如 https://dav.example.com/dav" clearable class="wd-input" />
      <el-input v-model="wdForm.user" placeholder="用户名（匿名可留空）" clearable class="wd-input" />
      <el-input
        v-model="wdForm.pass"
        :placeholder="wdHasSavedPass ? '密码（留空 = 沿用已保存的密码）' : '密码'"
        type="password"
        show-password
        clearable
        class="wd-input"
      />
      <p v-if="wdHasSavedPass" class="wd-hint">密码已保存在服务端，留空即不修改；要清空请删掉挂载后重新添加。</p>
      <el-input v-model="wdForm.root" placeholder="挂载根路径，如 /影视（可留空 = 根目录）" clearable class="wd-input" />
      <p v-if="wdMsg" class="wd-msg" :class="{ ok: wdMsgOk }">{{ wdMsg }}</p>
    </div>
    <template #footer>
      <div class="wd-footer">
        <div>
          <el-button v-if="wdForm.id" type="danger" @click="removeWd(wdForm as WebdavSource)">删除</el-button>
          <el-button :loading="wdTesting" @click="testWd">测试连接</el-button>
        </div>
        <div>
          <el-button @click="wdEditOpen = false">取消</el-button>
          <el-button type="primary" @click="saveWd">保存</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
  <div v-if="subTip" ref="subTipEl" class="sub-tip" :style="{ left: subTip.x + 'px', top: subTip.y + 'px', columnCount: subTip.cols }">
    <div v-if="subTip.head" class="url">{{ subTip.head }}</div>
    <div class="hd">单仓源（{{ subTip.names.length || '未知' }}）</div>
    <div v-for="(n, i) in subTip.names" :key="i" class="nm">{{ n }}</div>
  </div>
</template>

<style scoped>
.vod-src-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 0 8px;
  padding: 4px 18px 8px 30px;
}
.vsrc {
  display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 2px 6px;
  content-visibility: auto; contain-intrinsic-size: auto 34px;
}
.vsrc:hover { background: rgba(255,255,255,0.06); }
.vsrc-name { flex: 0 1 auto; min-width: 0; cursor: help; font-size: 14px; color: var(--txt); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.vsrc-off .vsrc-name { color: var(--dim); }
.vsrc-val { margin-left: auto; font-size: 12px; color: var(--dim); flex-shrink: 0; }
.vsrc-val.bad { color: var(--warn); }
.sub-tip {
  position: fixed; z-index: 3000; max-width: calc(100vw - 16px); width: max-content; column-gap: 20px;
  background: #222; color: #ddd; border-radius: 6px; padding: 8px 12px; font-size: 12px;
  line-height: 1.7; box-shadow: 0 4px 16px rgba(0,0,0,0.5); pointer-events: none;
}
.sub-tip .hd { color: #fff; margin-bottom: 2px; column-span: all; }
.sub-tip .url { color: #9cf; word-break: break-all; max-width: 520px; margin-bottom: 4px; column-span: all; }
.sub-tip .nm { break-inside: avoid; white-space: nowrap; }
/* ===== 双栏布局 ===== */
.settings-layout {
  display: flex;
}
.settings-nav {
  width: 220px;
  flex-shrink: 0;
  padding: 14px 12px;
  overflow-y: auto;
}
.nav-divider {
  width: 1px;
  background: rgba(255,255,255,0.08);
  flex-shrink: 0;
}
.settings-content {
  flex: 1;
  overflow-y: auto;
  padding: 0 36px 40px 28px;
}
/* ===== 导航项 ===== */
.nav-item {
  display: flex;
  align-items: center;
  height: 52px;
  padding: 0 14px;
  border-radius: 12px;
  cursor: pointer;
  transition: background 0.14s, color 0.14s;
  margin-bottom: 2px;
}
.nav-item:hover { background: rgba(255,255,255,0.08); }
.nav-item.active { background: rgba(255,255,255,0.2); }
.nav-bar {
  width: 3px;
  height: 22px;
  border-radius: 2px;
  background: transparent;
  flex-shrink: 0;
  transition: background 0.14s;
}
.nav-item.active .nav-bar { background: #fff; }
.nav-label {
  font-size: 17px;
  color: var(--sub);
  margin-left: 14px;
  flex: 1;
  transition: color 0.14s;
}
.nav-item.active .nav-label { color: #fff; font-weight: 500; }
.nav-badge {
  font-size: 12px;
  color: var(--dim);
  background: rgba(255,255,255,0.1);
  padding: 2px 8px;
  border-radius: 10px;
}
/* ===== 分组标题 ===== */
.section-label {
  font-size: 12px;
  font-weight: 500;
  color: rgba(255,255,255,0.55);
  letter-spacing: 0.8px;
  padding: 18px 18px 8px;
}
/* ===== 内容卡片 ===== */
.card {
  background: var(--surface);
  border-radius: 14px;
  overflow: hidden;
}
/* ===== 行 ===== */
.srow {
  display: flex;
  align-items: center;
  min-height: 52px;
  padding: 0 18px;
  gap: 12px;
}
.srow-clickable { cursor: pointer; transition: background 0.14s; }
.srow-clickable:hover { background: rgba(255,255,255,0.08); }
.srow-left {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
}
.srow-right {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-shrink: 0;
  min-width: 0;
  width: 380px;
}
.srow-title { font-size: 16px; color: #fff; }
.srow-title.warn { color: var(--warn); }
.srow-val  { font-size: 13px; color: var(--selected); }
.srow-dim  { font-size: 13px; color: var(--dim); }
.srow-url  { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 380px; }
.arrow { font-size: 20px; color: var(--dim); margin-left: auto; flex-shrink: 0; }
.warn.srow-clickable:hover { background: rgba(255,100,100,0.08); }
/* ===== 分割线 ===== */
.sdiv { height: 1px; background: rgba(255,255,255,0.12); margin: 0 18px; }
/* ===== 子项（点播源/直播源展开列表） ===== */
.schild {
  display: flex;
  align-items: center;
  min-height: 42px;
  padding: 7px 18px 7px 30px;
  gap: 10px;
  cursor: pointer;
  transition: background 0.14s;
}
.schild:hover { background: rgba(255,255,255,0.06); }
.schild-hot { background: rgba(255,235,59,0.06); }
/* 点播源/直播源：每条自带启停开关，不是「点一下展开/收起」的行，
   去掉手型/悬停高亮 */
.schild-src { cursor: default; }
.schild-src:hover { background: none; }
.schild-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.schild-top { display: flex; align-items: center; gap: 8px; }
.schild-name { font-size: 15px; color: var(--txt); flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.schild-hot .schild-name { color: var(--selected); }
.schild-val { font-size: 13px; color: var(--dim); flex-shrink: 0; }
.schild-hot .schild-val { color: var(--selected); }
.schild-url { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block; }
/* 单仓源来源：内容字号比上面的 list-title 小一截，悬停用原生 tooltip
   展开完整地址（title 属性），不用额外写弹层 */
.schild-subs {
  font-size: 12px;
  color: var(--sub);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: help;
}
/* 列表标题：比列表内容（schild-name 15px / sub-item-name 14px）更大更醒目 */
.list-title {
  font-size: 17px;
  font-weight: 600;
  color: #fff;
  margin: 2px 0 6px;
}
.list-title-count {
  font-size: 13px;
  font-weight: 400;
  color: var(--dim);
  margin-left: 6px;
}
.list-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.list-title-row .list-title { margin: 2px 0 6px; }
/* 全选 / 全部反选：每个能逐条启停的列表（单仓源、点播源、直播源、站源）
   都配这一对批量操作按钮，省得几十上百条挨个点。 */
.list-actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
.list-actions-pad {
  padding: 4px 18px 8px 30px;
}
/* ===== 站源列表 ===== */
.site-row {
  display: flex;
  align-items: center;
  min-height: 58px;
  padding: 8px 18px 8px 30px;
  border-top: 1px solid rgba(255,255,255,0.08);
  gap: 12px;
}
.site-bar { flex-shrink: 0; }
.site-info { flex: 1; min-width: 0; }
.site-name { font-size: 15px; color: #fff; display: flex; align-items: center; gap: 8px; }
.site-meta { font-size: 12px; color: var(--dim); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 520px; }
.site-meta.warn { color: var(--warn); }
.speed-tag { font-size: 12px; padding: 1px 8px; border-radius: 10px; background: rgba(255,255,255,0.1); color: var(--dim); }
.speed-tag.ok   { color: #b7f0bc; background: rgba(183,240,188,0.1); }
.speed-tag.fail { color: var(--warn); background: rgba(255,100,100,0.1); }
.unusable-tag {
  font-size: 11px; color: var(--warn); border: 1px solid var(--warn);
  border-radius: 4px; padding: 1px 6px; flex-shrink: 0;
}
/* ===== 说明文字 ===== */
.note { font-size: 13px; color: var(--sub); line-height: 1.6; padding: 12px 18px 0; }
/* ===== 隐私块 ===== */
.privacy-block {
  padding: 12px 18px 16px 30px;
  font-size: 13px;
  color: var(--sub);
  line-height: 22px;
}
.privacy-block p { margin: 4px 0; }
/* ===== 网盘弹窗 ===== */
.wd-form { display: flex; flex-direction: column; gap: 10px; }
.wd-input { }
.warn-text { color: var(--warn); }
.wd-msg { font-size: 13px; color: var(--warn); margin: 0; }
.wd-msg.ok { color: #b7f0bc; }
.wd-hint { font-size: 12px; color: var(--dim); margin: -2px 0 0; line-height: 1.5; }

/* ===== 识别影视 ===== */
.srow-disabled {
  opacity: 0.55;
  cursor: default;
}
.srow-disabled .srow-title { color: var(--dim); }
.scan-tip {
  margin: 0 0 4px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--sub);
}
.scan-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
/* ===== 识别影视 ===== */
.srow-disabled {
  opacity: 0.55;
  cursor: default;
}
.srow-disabled .srow-title { color: var(--dim); }
.scan-tip {
  margin: 0 0 4px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--sub);
}
.scan-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.scan-label {
  font-size: 12px;
  letter-spacing: 0.06em;
  color: var(--sub);
}
.scan-cached {
  margin: 2px 0 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dim);
}
.wd-footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; }

/* ===== 订阅行（两段布局：名称行 + 输入行） ===== */
.srow-sub {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  padding: 14px 18px;
  min-height: unset;
}
.srow-sub-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sub-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srow-sub-body {
  display: flex;
  gap: 8px;
  align-items: center;
}
.srow-sub-body .el-textarea__inner {
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
}
.sub-save-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

/* ===== 订阅列表（可多条，每条一行） ===== */
.sub-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 2px;
}
.sub-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(255,255,255,0.04);
}
.sub-item-off { opacity: 0.5; }
.sub-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sub-item-top { display: flex; align-items: center; gap: 8px; }
.sub-item-name {
  font-size: 14px; color: var(--txt); flex: 1;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sub-item-stat { font-size: 12px; color: var(--dim); flex-shrink: 0; }
.sub-item-url {
  font-size: 12px; color: var(--sub);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sub-item-err { font-size: 12px; color: var(--warn); }
.sub-item-ops { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

/* 访问口令输入框：桌面端限宽，移动端拉满（见 media 查询） */
.token-input { max-width: 260px; }

/* ===== 移动端响应式 ===== */
@media (max-width: 640px) {
  /* 双栏布局 → 单栏（上方tab + 下方内容） */
  .settings-layout {
    flex-direction: column;
    height: auto;
    overflow: visible;
  }
  .nav-divider { display: none; }
  /* 导航横向滚动但要能看出可滚：加个右侧渐隐提示 */
  .settings-nav {
    width: 100%;
    padding: 8px 12px 4px;
    overflow-x: auto;
    overflow-y: hidden;
    display: flex;
    gap: 6px;
    white-space: nowrap;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
    /* 左右各留一点内阴影，暗示可以滑动 */
    mask-image: linear-gradient(to right, transparent 0, #000 6px, #000 calc(100% - 14px), transparent 100%);
    -webkit-mask-image: linear-gradient(to right, transparent 0, #000 6px, #000 calc(100% - 14px), transparent 100%);
  }
  .settings-nav::-webkit-scrollbar { display: none; }
  /* 导航项横排 tab 样式（高度 ≥44px 满足触控规范） */
  .nav-item {
    height: auto;
    min-height: 44px;
    padding: 10px 14px;
    border-radius: 22px;
    flex-shrink: 0;
    margin-bottom: 0;
    display: flex;
    align-items: center;
  }
  .nav-bar { display: none; }
  .nav-label { font-size: 14px; }
  .nav-badge { font-size: 10px; padding: 0 5px; margin-left: 4px; }

  .settings-content {
    padding: 4px 12px 40px 12px;
    overflow: visible;
  }
  .card { padding: 0; }

  /* ---- 设置行：手机上改为「标题在上、内容在下」的两段式 ----
     原来是 flex 单行，标题和右侧内容抢宽度：标题被压到 32~96px，
     右侧只剩 8px（箭头），完全没法看。 */
  .srow {
    padding: 12px 14px;
    min-height: 48px;
    flex-wrap: wrap;
    gap: 8px;
  }
  /* 标题区占满整行，右侧内容换到下一行 */
  .srow-left {
    flex: 1 1 100%;
    min-width: 0;
  }
  .srow-title {
    font-size: 15px;
    line-height: 1.45;
    /* 长标题允许折行，不要截断 */
    word-break: break-word;
  }
  .srow-val,
  .srow-dim {
    font-size: 12.5px;
    line-height: 1.5;
    word-break: break-word;
  }
  /* 允许长 URL / 长文本折行，不再用 ellipsis 单行截断 */
  .srow-url {
    max-width: 100%;
    white-space: normal;
    overflow: visible;
    text-overflow: clip;
    word-break: break-all;
  }

  /* 右侧/值区域：占满整行，左对齐 */
  .srow-right {
    flex: 1 1 100%;
    width: auto;
    min-width: 0;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
  .srow-right .el-input,
  .srow-right .el-select { width: 100% !important; max-width: 100% !important; }
  /* 访问口令输入框：手机上直接占满一行（内联 max-width 已移除） */
  .token-input { max-width: 100% !important; width: 100%; }
  .srow-right .el-button { width: 100%; margin-left: 0 !important; }

  /* 纯值型行（如「版本 v1.10.0」）：值紧跟标题下方，不浪费一整行 */
  .srow > .srow-val,
  .srow > .srow-dim {
    flex: 1 1 100%;
  }

  /* 只有「标题 + 箭头」的行（如导出备份、测速排行）：
     保持单行，标题占满、箭头贴右，不要换行。 */
  .srow > .srow-title:first-child {
    flex: 1 1 auto;
    min-width: 0;
  }
  .srow > .arrow {
    margin-left: auto;
    flex-shrink: 0;
    align-self: center;
  }

  /* 带 srow-left 的行（标题+副标题，右侧箭头）：
     箭头绝对定位贴右居中，标题区占满整行，避免箭头掉到第二行。
     :has() 在 Safari 15.4+ / Chrome 105+ 都有，降级时箭头会自然落到
     标题下方右侧 —— 仍可点，只是略占空间。 */
  .srow:has(> .srow-left) {
    position: relative;
    padding-right: 34px;
  }
  .srow:has(> .srow-left) > .arrow {
    position: absolute;
    right: 14px;
    top: 50%;
    transform: translateY(-50%);
    margin: 0;
  }

  .section-label { padding: 14px 14px 6px; }
  .srow-sub { padding: 12px 14px; }
  .srow-sub-head { flex-wrap: wrap; gap: 8px; }
  .srow-sub-body {
    flex-direction: column;
    align-items: stretch;
    flex-wrap: nowrap;
    width: 100%;
  }
  .srow-sub-body .el-input { width: 100% !important; }
  .srow-sub-body .el-button { width: 100%; margin-left: 0 !important; }
  .sub-name { white-space: normal; word-break: break-word; }
  .sub-item { flex-direction: column; align-items: stretch; gap: 6px; }
  .sub-item-top { flex-wrap: wrap; }
  .sub-item-url { white-space: normal; word-break: break-all; }
  .sub-item-ops { justify-content: flex-end; }

  /* 站源列表在手机上紧凑 */
  .site-meta { max-width: none; word-break: break-all; }
  .site-row { padding: 10px 14px; }
  .site-name { font-size: 14px; }

  /* 主题切换按钮：加大触控区 */
  .theme-chips { gap: 8px; width: 100%; }
  .theme-chips .chip {
    min-height: 40px;
    padding: 0 16px;
    display: inline-flex;
    align-items: center;
  }

  /* 说明文字：手机上左右留白小一点 */
  .note { padding-left: 14px !important; padding-right: 14px !important; }

  /* 隐私条款块 */
  .privacy-block { padding: 12px 14px 14px; font-size: 13px; line-height: 1.7; }

  /* 站源的小按钮（订阅/导入/保存）拉到 40px 高 */
  .srow .el-button--small,
  .srow-sub-body .el-button--small {
    min-height: 40px;
    padding: 0 16px;
  }
  .srow .el-input--small .el-input__wrapper { min-height: 40px; }
}
.theme-chips { display: flex; gap: 6px; flex-wrap: wrap; }
.theme-chips .chip { cursor: pointer; }
.theme-chips .chip.active { background: var(--selected); color: #000; }
.sys-bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin: 0 0 10px; }
.sys-bar-btns { display:flex; gap:8px; }
.sys-warn { color: var(--warn); font-size: 13px; margin: 0 0 10px; }
.sys-card { margin-bottom: 14px; }
.sys-group { padding: 10px 18px 4px; font-size: 13px; color: var(--selected); }
.sys-grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); column-gap: 18px; padding: 0 18px; }
.sys-item { padding: 7px 0; border-top: 1px solid rgba(255,255,255,0.08); min-width: 0; }
.sys-item:not(.sys-wide) .sys-desc { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; font-size: 12px; }
/* 文本类（路径等）占整行：标签在左、输入框在右，说明另起一行缩进对齐 */
.sys-wide { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(150px, 230px) 1fr; column-gap: 12px; align-items: center; }
.sys-wide .sys-text { margin-top: 0; }
.sys-wide .sys-desc { grid-column: 2; }
.sys-wide .sys-test { grid-column: 2; }
@media (max-width: 640px) {
  .sys-grid { padding: 0 14px; grid-template-columns: 1fr; }
  .sys-wide { grid-template-columns: 1fr; }
  .sys-wide .sys-text { margin-top: 6px; }
  .sys-wide .sys-desc, .sys-wide .sys-test { grid-column: 1; }
}
.sys-item-head { display:flex; justify-content:space-between; align-items:center; gap:12px; }
.sys-tag { margin-left: 8px; font-size: 11px; color: var(--warn); border: 1px solid var(--warn); border-radius: 4px; padding: 0 4px; }
.sys-input { display:flex; align-items:center; gap:6px; }
.sys-input input { width: 88px; padding: 4px 8px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.25); background: rgba(255,255,255,0.06); color: inherit; text-align: right; }
.sys-input input.dirty { border-color: var(--selected); }
.sys-tag.over { color: var(--selected); border-color: var(--selected); }
.sys-group-bar { display:flex; justify-content:space-between; align-items:center; padding-bottom: 8px; }
.sys-line { font-family: inherit; }
.sys-def { font-size: 12px; color: var(--dim); cursor: pointer; text-decoration: underline; }
.sys-text { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 8px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.25); background: rgba(255,255,255,0.06); color: inherit; font-family: monospace; font-size: 13px; }
.sys-desc { margin-top: 4px; line-height: 1.5; }
.sys-test { margin-top: 8px; display:flex; flex-direction:column; gap:4px; align-items:flex-start; }
.sys-test-row { font-size: 12px; font-family: monospace; word-break: break-all; }
.sys-test-row.ok { color: #4caf50; }
.sys-test-row.bad { color: #e57373; }
</style>
