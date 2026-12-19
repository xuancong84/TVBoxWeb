<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { api, humanizeApiError, imgUrl } from '@/api'
import { useAppStore } from '@/stores/app'
import type { DownloadJob, DownloadItem, HistItem } from '@/types'
import { ElMessageBox } from 'element-plus'
import { useRouter } from 'vue-router'
import { usePlayerStore } from '@/stores/player'
import TopBar from '@/components/TopBar.vue'

const app = useAppStore()
const router = useRouter()
const player = usePlayerStore()
const jobs = ref<DownloadJob[]>([])
const dir = ref('')
const items = ref<DownloadItem[]>([])
const hasFfmpeg = ref(false)
const disk = ref<{ free: number; total: number; path: string } | null>(null)
const pruned = new Set<string>()
const loaded = ref(false)
let timer = 0

async function load() {
  try {
    const r = await api.downloads()
    jobs.value = r.jobs
    dir.value = r.dir
    disk.value = r.disk || null
    // 取消后的任务没有可显示的东西，顺手从任务表里清掉
    for (const j of r.jobs) {
      if (j.status === 'canceled' && !pruned.has(j.id)) {
        pruned.add(j.id)
        api.downloadRemove(j.id).catch(() => {})
      }
    }
    // 已完成的下载以磁盘上的文件为准（重启后也在），任务列表只显示未完成/失败的
    const it = await api.downloadItems()
    items.value = it.items
    hasFfmpeg.value = it.ffmpeg
  } catch (e) {
    app.showTip(humanizeApiError(e))
  } finally {
    loaded.value = true
  }
}
// 播放历史：用来给看了一半的集显示「看到 xx%」并提供「继续播放」。
// 键与 PlayerView 记历史时一致：有站源+影片 id 用它们，否则 download + 片名。
const hist = ref<HistItem[]>([])
async function loadHist() {
  try {
    hist.value = (await api.history()) || []
  } catch {
    /* 没历史就算了 */
  }
}
function histKeyOf(sg: SrcGroup): [string, string] {
  return sg.site && sg.src && sg.vodId ? [sg.site, sg.vodId] : ['download', sg.vod]
}
// 该集的观看进度（0~1），没看过/看完了返回 0
function watchRatio(sg: SrcGroup, ep: Ep): number {
  const [k, id] = histKeyOf(sg)
  const h = hist.value.find((x) => x.siteKey === k && x.vodId === id)
  if (!h || h.epName !== ep.name || !h.dur || h.pos <= 0) return 0
  const r = h.pos / h.dur
  return r > 0.99 ? 0 : Math.max(r, 0.001)
}
function watchPos(sg: SrcGroup, ep: Ep): number {
  const [k, id] = histKeyOf(sg)
  const h = hist.value.find((x) => x.siteKey === k && x.vodId === id)
  return h && h.epName === ep.name ? h.pos : 0
}
function watchText(sg: SrcGroup, ep: Ep): string {
  const r = watchRatio(sg, ep)
  return r ? '看到' + (r * 100).toFixed(1) + '%' : ''
}
onMounted(() => {
  load()
  loadHist()
  timer = window.setInterval(load, 1500)
})
onUnmounted(() => clearInterval(timer))

const STATUS: Record<string, string> = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  done: '已完成',
  error: '失败',
  canceled: '已取消'
}

function mb(n: number) {
  return n >= 1 << 30 ? (n / (1 << 30)).toFixed(2) + ' GB' : (n / (1 << 20)).toFixed(1) + ' MB'
}
function pct(j: DownloadJob) {
  if (j.status === 'done') return 100
  if (j.total > 0) return Math.floor((j.done * 100) / j.total)
  if (j.size > 0) return Math.min(99, Math.floor((j.bytes * 100) / j.size))
  return 0
}
function detail(j: DownloadJob) {
  if (j.status === 'error') return j.err || ''
  if (j.status === 'done') return j.file + (j.bytes ? ' · ' + mb(j.bytes) : '')
  if (j.status === 'running' && j.kind === 'convert') return '转换中…'
  if (j.status === 'paused') return (j.err ? j.err + ' · ' : '') + (j.total > 0 && j.done > 0 ? `已下 ${j.done}/${j.total} 片 · ` : '') + (j.bytes ? mb(j.bytes) : '')
  if (j.status === 'running') return (j.total > 0 ? `${j.done}/${j.total} 片 · ` : '') + mb(j.bytes)
  return ''
}
// 转换失败的任务（下载任务已并入各集的网格里）
const failedConv = computed(() => jobs.value.filter((j) => j.kind === 'convert' && j.status === 'error'))
const hasEnded = computed(() => jobs.value.some((j) => j.status === 'error' || j.status === 'canceled'))

// ---------- 片名 → 点播源 → 集（网格）；每集合并「磁盘上的文件」与「下载任务」 ----------
type EpState = 'done' | 'running' | 'queued' | 'paused' | 'error'
interface Ep {
  name: string
  item?: DownloadItem
  job?: DownloadJob // 未完成的下载任务（有它就以它的状态为准）
  conv: boolean // 正在转换为 mp4
  convQueued?: boolean // 转换任务还在排队
  state: EpState
}
interface SrcGroup {
  key: string
  vod: string
  src: string
  site: string
  vodId: string
  pic: string
  eps: Ep[] // 全部集，按集号排序（播放列表用）
  qEps: Ep[] // 下载中/队列/暂停/失败的集（进行中区）
  dEps: Ep[] // 已下载的集（已下载区，可排序）
  size: number // 已下载部分的大小
}
interface VodGroup {
  vod: string
  pic: string
  size: number
  count: number
  srcs: SrcGroup[]
}
const natCmp = (a: string, b: string) => a.localeCompare(b, 'zh', { numeric: true })

// 进行中区「排序」的方向（只影响暂停/失败那一堆的显示；排队中的靠服务端重排队列）
const sortDirs = ref<Record<string, 'asc' | 'desc'>>({})
// 暂停那一堆的显示顺序（集名列表），按组记在本地：批量暂停不改变原有顺序，单集暂停按集号插入
const PAUSE_KEY = 'yz_dl_pause_order'
const pauseOrder = ref<Record<string, string[]>>({})
try {
  pauseOrder.value = JSON.parse(localStorage.getItem(PAUSE_KEY) || '{}') || {}
} catch {
  pauseOrder.value = {}
}
function savePauseOrder() {
  try {
    localStorage.setItem(PAUSE_KEY, JSON.stringify(pauseOrder.value))
  } catch {
    /* ignore */
  }
}

// 任务在服务端按队列顺序返回，下标即队列位置
const jobPos = computed(() => new Map(jobs.value.map((j, i) => [j.id, i])))
const groups = computed<VodGroup[]>(() => {
  const jobPos_ = jobPos.value
  const m = new Map<string, VodGroup>()
  const sgs = new Map<string, SrcGroup & { map: Map<string, Ep> }>()
  const sgOf = (vod: string, src: string) => {
    const key = vod + '\u0000' + src
    let sg = sgs.get(key)
    if (!sg) {
      sg = { key, vod, src, site: '', vodId: '', pic: '', eps: [], qEps: [], dEps: [], size: 0, map: new Map() }
      sgs.set(key, sg)
      let g = m.get(vod)
      if (!g) {
        g = { vod, pic: '', size: 0, count: 0, srcs: [] }
        m.set(vod, g)
      }
      g.srcs.push(sg)
    }
    return sg
  }
  const epOf = (sg: ReturnType<typeof sgOf>, name: string) => {
    let e = sg.map.get(name)
    if (!e) {
      e = { name, conv: false, state: 'done' }
      sg.map.set(name, e)
      sg.eps.push(e)
    }
    return e
  }
  for (const it of items.value) {
    const sg = sgOf(it.vod, it.src)
    epOf(sg, it.name).item = it
    sg.size += it.size
    if (!sg.pic && it.pic) sg.pic = it.pic
    if (!sg.site && it.site) sg.site = it.site
    if (!sg.vodId && it.vodId) sg.vodId = it.vodId
  }
  for (const j of jobs.value) {
    if (j.status === 'done' || j.status === 'canceled') continue
    const sg = sgOf(j.vod, j.src || '')
    if (j.kind === 'convert') {
      if (j.status === 'queued' || j.status === 'running') {
        const ce = epOf(sg, j.name)
        ce.conv = true
        ce.convQueued = j.status === 'queued'
      }
      continue
    }
    const e = epOf(sg, j.name)
    e.job = j
    e.state = j.status as EpState
    if (!sg.pic && j.pic) sg.pic = j.pic
    if (!sg.site && j.site) sg.site = j.site
    if (!sg.vodId && j.vodId) sg.vodId = j.vodId
  }
  const out = [...m.values()]
  for (const g of out) {
    g.srcs.sort((a, b) => (a.src ? 0 : 1) - (b.src ? 0 : 1) || a.src.localeCompare(b.src))
    for (const sg of g.srcs) {
      const all = [...sg.eps].sort((a, b) => natCmp(a.name, b.name))
      sg.eps = all
      // 进行中区：下载中/排队的在前，按队列顺序；暂停/失败的在后，按集号。
      // 所以「继续」某集 = 排到队列末尾（没有在下的就排最前），「暂停」某集 = 落到暂停那一堆里按集号归位。
      const q = all.filter((e) => e.job)
      const live = q.filter((e) => e.state === 'running' || e.state === 'queued').sort((a, b) => (jobPos_.get(a.job!.id) ?? 0) - (jobPos_.get(b.job!.id) ?? 0))
      const rest = q.filter((e) => e.state !== 'running' && e.state !== 'queued')
      const rk = new Map((pauseOrder.value[sg.key] || []).map((n, i) => [n, i]))
      rest.sort((a, b) => (rk.get(a.name) ?? 1e9) - (rk.get(b.name) ?? 1e9) || natCmp(a.name, b.name))
      sg.qEps = [...live, ...rest]
      // 已下载区：永远按集号
      sg.dEps = all.filter((e) => !e.job)
      delete (sg as any).map
      g.size += sg.size
      g.count += sg.dEps.length
      if (!g.pic && sg.pic) g.pic = sg.pic
    }
  }
  return out.sort((a, b) => a.vod.localeCompare(b.vod, 'zh'))
})
const totalSize = computed(() => items.value.reduce((a, it) => a + it.size, 0))
// 已占用 = 已下载完的文件 + 未完成任务已写到磁盘的部分
const usedSize = computed(
  () => totalSize.value + jobs.value.filter((j) => j.kind !== 'convert' && j.status !== 'done').reduce((a, j) => a + (j.bytes || 0), 0)
)
const diskText = computed(() => {
  const d = disk.value
  if (!d) return ''
  const cap = d.free + usedSize.value // 这个文件夹最多还能长到多大
  const pc = cap > 0 ? ((usedSize.value * 100) / cap).toFixed(1) : '0.0'
  return `${mb(usedSize.value)} / ${mb(cap)} (${pc}%)`
})
const diskTip = computed(() => (disk.value ? `所在磁盘：${disk.value.path}\n磁盘剩余 ${mb(disk.value.free)}，磁盘总量 ${mb(disk.value.total)}` : ''))
// 进行中区：有未完成集的 (片名, 点播源)；有在下/排队的组排前面，组内顺序取它最靠前那集的队列位置
const queueGroups = computed<SrcGroup[]>(() => {
  const out = groups.value.flatMap((g) => g.srcs.filter((sg) => sg.qEps.length))
  // 有在下/排队的组排前面；同类的组按各自任务的队列位置（暂停后保持原来的先后，不会按片名重排）
  const live = (sg: SrcGroup) => sg.qEps.some((e) => e.state === 'running' || e.state === 'queued')
  const pos = (sg: SrcGroup) => {
    const ps = sg.qEps.filter((e) => !live(sg) || e.state === 'running' || e.state === 'queued').map((e) => jobPos.value.get(e.job!.id) ?? 0)
    return (live(sg) ? 0 : 1e9) + Math.min(...ps)
  }
  return out.sort((a, b) => pos(a) - pos(b) || a.vod.localeCompare(b.vod, 'zh'))
})
// 已下载区：有已下载集的片
const doneGroups = computed<VodGroup[]>(() =>
  groups.value
    .map((g) => ({ ...g, srcs: g.srcs.filter((sg) => sg.dEps.length) }))
    .filter((g) => g.srcs.length)
)
function srcLabel(src: string) {
  return src || '来源未知（旧版下载）'
}
function fileTypes(it: DownloadItem) {
  return it.files
    .filter((f) => f.ext !== '.jm3u8')
    .map((f) => f.ext.slice(1).toUpperCase() + ' ' + mb(f.size))
    .join(' + ')
}
function fmtTime(t: number) {
  if (!t) return ''
  const d = new Date(t * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function convBusy(it: DownloadItem) {
  return jobs.value.some(
    (j) => j.kind === 'convert' && j.vod === it.vod && (j.src || '') === it.src && j.name === it.name && (j.status === 'queued' || j.status === 'running')
  )
}

async function convert(vod: string, src: string, its: DownloadItem[]) {
  const names = its.filter((i) => i.convertible && !convBusy(i)).map((i) => i.name)
  if (!names.length) return app.showTip('没有需要转换的集')
  let keep = true
  try {
    await ElMessageBox.confirm(
      `将 ${names.length} 集无损转换为 MP4（需要 ffmpeg），转换后可直接用浏览器播放。转换后是否保留原始文件？`,
      '转换为 MP4',
      {
        confirmButtonText: '保留原始文件',
        cancelButtonText: '删除原始文件',
        distinguishCancelAndClose: true,
        type: 'info'
      }
    )
  } catch (e) {
    if (e === 'cancel') keep = false
    else return // 关闭对话框 = 放弃
  }
  try {
    const r = await api.downloadConvert(vod, names, keep, src)
    app.showTip(r.added ? `已开始转换 ${r.added} 集` : '没有需要转换的集')
    load()
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
}
// 跳到影片详情页；旧版本下载没记录影片 id，退而求其次按片名搜索
function openInfo(o: { vod: string; src: string; site?: string; vodId?: string }) {
  if (o.site && o.vodId) {
    router.push({ name: 'detail', query: { site: o.site, siteName: o.src, id: o.vodId, name: o.vod } })
  } else {
    router.push({ name: 'search', query: { kw: o.vod } })
  }
}

// 播放：播放列表 = 这一组的网格顺序；已下载的集播本地，没下载完的集在线播（上一集/下一集照此顺序走）。
// 没有点播源信息（旧版下载）时只能按直连方式播已下载的集。
async function playEp(sg: SrcGroup, ep: Ep, resume = false) {
  const canOnline = !!(sg.site && sg.src)
  const local = (e: Ep) => e.state === 'done' && !!e.item?.playable
  const online = (e: Ep) => e.state !== 'done' && !!e.job?.urls?.length
  if (!local(ep) && !(online(ep) && canOnline)) {
    return app.showTip(
      ep.state === 'done' ? '找不到可播放的文件（可能是 mkv 等浏览器不支持的格式，先转为 MP4）' : '这一集没有可用的在线播放地址'
    )
  }
  try {
    const cands = sg.eps.filter((e) => local(e) || (canOnline && online(e)))
    const eps = (
      await Promise.all(
        cands.map(async (e) => {
          if (local(e)) {
            const u = await api.downloadLocal(sg.vod, e.name, sg.src).then((v) => v.url).catch(() => '')
            return u ? { name: e.name, url: u, urls: [u] } : null
          }
          const urls = e.job!.urls!
          return { name: e.name, url: urls[0], urls: [...urls] }
        })
      )
    ).filter((e): e is { name: string; url: string; urls: string[] } => !!e)
    const idx = eps.findIndex((e) => e.name === ep.name)
    if (idx < 0) return app.showTip('找不到可播放的文件')
    player.set(eps, idx, sg.vod, false, !canOnline)
    if (resume) player.seek = watchPos(sg, ep)
    router.push({
      name: 'play',
      query: {
        url: eps[idx].url,
        title: `${sg.vod} ${ep.name}`,
        site: canOnline ? sg.site : 'direct',
        id: canOnline ? sg.vodId : '',
        name: sg.vod,
        pic: sg.pic,
        siteName: sg.src,
        from: 'downloads',
        direct: canOnline ? '0' : '1'
      }
    })
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
}
async function dropOriginal(it: DownloadItem) {
  try {
    await ElMessageBox.confirm(`删除「${it.name}」已转换的原始文件，只保留 MP4？`, '删除原始文件', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning'
    })
  } catch {
    return
  }
  await del(it.vod, it.src, [it.name], 'original')
}
async function remove_(vod: string, src: string, its: DownloadItem[]) {
  const what = its.length === 1 ? `「${its[0].name}」` : `${its.length} 集`
  try {
    await ElMessageBox.confirm(`将从磁盘删除${what}（${srcLabel(src)}）的所有文件，此操作不可恢复。`, '删除已下载', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning'
    })
  } catch {
    return
  }
  await del(vod, src, its.map((i) => i.name), 'all')
}
async function del(vod: string, src: string, names: string[], what: 'all' | 'original') {
  try {
    const r = await api.downloadDelete(vod, src, names, what)
    app.showTip(r.busy ? `已删除 ${r.removed} 集，${r.busy} 集正在处理中未删除` : `已删除 ${r.removed} 集`)
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
  load()
}

const canPauseAll = computed(() => jobs.value.some((j) => j.kind !== 'convert' && (j.status === 'running' || j.status === 'queued')))
const canResumeAll = computed(() => jobs.value.some((j) => j.kind !== 'convert' && (j.status === 'paused' || j.status === 'error')))
// 暂停前记下暂停堆的新顺序：一次暂停多集（全部暂停/整组暂停）保持原有顺序接在已暂停的后面；
// 只暂停一集则按集号插到已暂停的集里
function notePause(j: DownloadJob | null, ids?: string[]) {
  const target = new Set(ids || (j ? [j.id] : []))
  for (const sg of queueGroups.value) {
    const hit = sg.qEps.filter((e) => e.job && (j || ids ? target.has(e.job.id) : true) && (e.state === 'running' || e.state === 'queued'))
    if (!hit.length) continue
    // 正在下的不动位置；排队的按当前顺序
    const rest = sg.qEps.filter((e) => e.state !== 'running' && e.state !== 'queued').map((e) => e.name)
    const next = [...rest]
    if (hit.length === 1) {
      const after = rest.findIndex((n) => natCmp(n, hit[0].name) > 0)
      next.splice(after < 0 ? rest.length : after, 0, hit[0].name)
    } else {
      next.push(...hit.map((e) => e.name))
    }
    pauseOrder.value = { ...pauseOrder.value, [sg.key]: next }
  }
  savePauseOrder()
}
async function pause(j: DownloadJob | null, ids?: string[]) {
  notePause(j, ids)
  try {
    await api.downloadPause(j?.id || '', !j && !ids, ids)
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
  load()
}
async function resume(j: DownloadJob | null, ids?: string[]) {
  try {
    await api.downloadResume(j?.id || '', !j && !ids, ids)
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
  load()
}
async function cancel(j: DownloadJob) {
  await api.downloadCancel(j.id)
  load()
}
async function remove(j: DownloadJob) {
  await api.downloadRemove(j.id)
  load()
}
async function clearEnded() {
  await api.downloadRemove('', true)
  load()
}

// ---------- 每组（片名 + 点播源）的批量操作 ----------
const jobIds = (sg: SrcGroup, f: (j: DownloadJob) => boolean) =>
  sg.eps.filter((e) => e.job && f(e.job)).map((e) => e.job!.id)
const sgRunIds = (sg: SrcGroup) => jobIds(sg, (j) => j.status === 'running' || j.status === 'queued')
const sgPausedIds = (sg: SrcGroup) => jobIds(sg, (j) => j.status === 'paused' || j.status === 'error')
const sgOpenIds = (sg: SrcGroup) => jobIds(sg, () => true)

async function cancelJobs(ids: string[], label: string) {
  if (!ids.length) return
  try {
    await ElMessageBox.confirm(`取消${label}，并删除已下载的未完成部分，此操作不可恢复。`, '取消下载', {
      confirmButtonText: '取消下载',
      cancelButtonText: '返回',
      type: 'warning'
    })
  } catch {
    return
  }
  await Promise.all(ids.map((id) => api.downloadCancel(id).catch(() => {})))
  load()
}

// 排序（进行中区）：第一次升序，再点倒序。正在下载的那一集留在最前；
// 排队中的重排队列顺序，暂停/失败的按集号（升/降）排。
async function sortGroup(sg: SrcGroup) {
  const dir = sortDirs.value[sg.key] === 'asc' ? 'desc' : 'asc'
  sortDirs.value = { ...sortDirs.value, [sg.key]: dir }
  const cmp = (a: Ep, b: Ep) => (dir === 'desc' ? -1 : 1) * natCmp(a.name, b.name)
  const rest = sg.qEps.filter((e) => e.state !== 'running' && e.state !== 'queued').sort(cmp)
  pauseOrder.value = { ...pauseOrder.value, [sg.key]: rest.map((e) => e.name) }
  savePauseOrder()
  const queued = sg.qEps.filter((e) => e.state === 'queued').sort(cmp)
  if (queued.length) {
    try {
      await api.downloadReorder(queued.map((e) => e.job!.id))
    } catch (e) {
      app.showTip(humanizeApiError(e))
    }
    load()
  }
}

// 从这一集开始全部继续：进行中区里未完成的集（暂停/失败/排队）按「从这一集起、到末尾、再回到开头」的顺序入队，
// 进行中区的顺序就是队列顺序，所以网格也随之重排。正在下载的那一集不打断。
async function resumeFrom(sg: SrcGroup, ep: Ep) {
  const L = sg.qEps
  const start = L.indexOf(ep)
  if (start < 0) return
  const rotated = [...L.slice(start), ...L.slice(0, start)]
  const ids = rotated.filter((e) => ['paused', 'error', 'queued'].includes(e.job!.status)).map((e) => e.job!.id)
  await resume(null, ids)
  app.showTip(`已从「${ep.name}」开始继续，共 ${ids.length} 集`)
}

// ---------- 右键菜单 ----------
interface CtxItem {
  label: string
  danger?: boolean
  run: () => void
}
const menu = ref<{ x: number; y: number; sg: SrcGroup; ep: Ep } | null>(null)
function openMenu(ev: MouseEvent, sg: SrcGroup, ep: Ep) {
  const W = 190
  const H = 300
  menu.value = {
    x: Math.max(4, Math.min(ev.clientX, window.innerWidth - W - 4)),
    y: Math.max(4, Math.min(ev.clientY, window.innerHeight - H - 4)),
    sg,
    ep
  }
}
function closeMenu() {
  menu.value = null
}
const menuItems = computed<CtxItem[]>(() => {
  const m = menu.value
  if (!m) return []
  const { sg, ep } = m
  const it = ep.item
  const out: CtxItem[] = []
  if (watchRatio(sg, ep)) out.push({ label: '继续播放(从' + (watchRatio(sg, ep) * 100).toFixed(1) + '%)', run: () => playEp(sg, ep, true) })
  out.push({ label: '播放', run: () => playEp(sg, ep) })
  out.push({ label: '影片信息', run: () => openInfo({ vod: sg.vod, src: sg.src, site: sg.site, vodId: sg.vodId }) })
  const j = ep.job
  if (j) {
    if (j.status === 'running' || j.status === 'queued') out.push({ label: '暂停', run: () => pause(j) })
    if (j.status === 'paused' || j.status === 'error') out.push({ label: '继续', run: () => resume(j) })
    if (j.status !== 'running') out.push({ label: '从此集开始全部继续', run: () => resumeFrom(sg, ep) })
    out.push({ label: '取消（删除已下载部分）', danger: true, run: () => cancelJobs([j.id], `「${ep.name}」`) })
  } else if (it) {
    if (hasFfmpeg.value && it.convertible && !ep.conv) out.push({ label: '转为 MP4', run: () => convert(sg.vod, sg.src, [it]) })
    if (it.hasMp4) out.push({ label: '删除原始文件', run: () => dropOriginal(it) })
    if (!ep.conv) out.push({ label: '删除', danger: true, run: () => remove_(sg.vod, sg.src, [it]) })
  }
  return out
})
function runCtx(it: CtxItem) {
  closeMenu()
  it.run()
}
function onKey(ev: KeyboardEvent) {
  if (ev.key === 'Escape') closeMenu()
}
onMounted(() => {
  window.addEventListener('click', closeMenu)
  window.addEventListener('scroll', closeMenu, true)
  window.addEventListener('resize', closeMenu)
  window.addEventListener('keydown', onKey)
})
onUnmounted(() => {
  window.removeEventListener('click', closeMenu)
  window.removeEventListener('scroll', closeMenu, true)
  window.removeEventListener('resize', closeMenu)
  window.removeEventListener('keydown', onKey)
})

function epBadge(ep: Ep): string {
  if (ep.conv) return ep.convQueued ? '排队转换中' : '转换中'
  const j = ep.job
  if (!j) return ''
  if (j.status === 'running') return pct(j) + '%'
  if (j.status === 'queued') return '排队'
  if (j.status === 'paused') return '暂停' + (pct(j) ? ' ' + pct(j) + '%' : '')
  return '失败'
}
function epTitle(ep: Ep): string {
  const j = ep.job
  if (j) return [STATUS[j.status], detail(j)].filter(Boolean).join(' · ')
  return ep.item ? [fileTypes(ep.item), fmtTime(ep.item.time)].filter(Boolean).join(' · ') : ''
}
</script>

<template>
  <div class="page">
    <TopBar />
    <div class="head">
      <h2>下载</h2>
      <span class="dir">保存位置：{{ dir }}（可在 设置 → 下载 修改）</span>
      <span v-if="diskText" class="dir" :title="diskTip">· 已用 {{ diskText }}</span>
      <span v-if="items.length" class="dir">共 {{ items.length }} 集 · {{ mb(totalSize) }}</span>
      <el-button v-if="hasEnded" size="small" @click="clearEnded">清除已结束</el-button>
    </div>
    <div v-if="loaded && !groups.length && !failedConv.length" class="empty">暂无下载任务。在影片详情页点「下载」即可。</div>

    <template v-if="failedConv.length">
      <h3 class="sec">转换失败</h3>
      <div v-for="j in failedConv" :key="j.id" class="job">
        <div class="row">
          <span class="name">{{ j.vod }} · {{ j.name }}（转为 mp4）</span>
          <span class="st error">失败</span>
          <el-button size="small" @click="remove(j)">移除</el-button>
        </div>
        <div v-if="detail(j)" class="sub err">{{ detail(j) }}</div>
      </div>
    </template>

    <template v-if="queueGroups.length">
      <div class="sec-row">
        <h3 class="sec">进行中 / 队列</h3>
        <el-button v-if="canPauseAll" size="small" @click="pause(null)">所有全部暂停</el-button>
        <el-button v-if="canResumeAll" size="small" type="primary" @click="resume(null)">所有全部继续</el-button>
        <el-button size="small" @click="cancelJobs(queueGroups.flatMap((g) => sgOpenIds(g)), `所有 ${queueGroups.reduce((a, g) => a + sgOpenIds(g).length, 0)} 个未完成的下载`)">所有全部取消</el-button>
      </div>
      <div v-for="sg in queueGroups" :key="sg.key" class="vod">
        <div class="src-head">
          <img v-if="sg.pic" class="pic" :src="imgUrl(sg.pic)" alt="" loading="lazy" />
          <b class="vname">{{ sg.vod }}</b>
          <span class="tag" :class="{ unknown: !sg.src }">点播源：{{ srcLabel(sg.src) }}</span>
          <span class="sub">{{ sg.qEps.length }} 集未完成</span>
          <span class="grow"></span>
          <el-button v-if="sg.qEps.length > 1" size="small" @click="sortGroup(sg)">排序{{ sortDirs[sg.key] === 'asc' ? ' ↑' : sortDirs[sg.key] === 'desc' ? ' ↓' : '' }}</el-button>
          <el-button v-if="sgRunIds(sg).length" size="small" @click="pause(null, sgRunIds(sg))">全部暂停</el-button>
          <el-button v-if="sgPausedIds(sg).length" size="small" type="primary" @click="resume(null, sgPausedIds(sg))">全部继续</el-button>
          <el-button size="small" @click="cancelJobs(sgOpenIds(sg), `这一组未完成的 ${sgOpenIds(sg).length} 集`)">全部取消</el-button>
        </div>
        <div class="hint">左键播放（在线），右键（长按）弹出操作菜单；排在前面的先下载</div>
        <div class="eps">
          <span
            v-for="ep in sg.qEps"
            :key="ep.name"
            class="ep-chip"
            :class="ep.state"
            :title="epTitle(ep)"
            @click="playEp(sg, ep)"
            @contextmenu.prevent.stop="openMenu($event, sg, ep)"
          >
            {{ ep.name }}<em class="ep-badge">{{ epBadge(ep) }}</em><em v-if="watchText(sg, ep)" class="ep-watch" title="点击从上次位置继续播放" @click.stop="playEp(sg, ep, true)">{{ watchText(sg, ep) }}</em>
            <i v-if="ep.job && ep.job.status !== 'queued' && pct(ep.job) > 0" class="ep-bar" :style="{ width: pct(ep.job) + '%' }"></i>
          </span>
        </div>
      </div>
    </template>

    <template v-if="doneGroups.length">
      <h3 class="sec">已下载</h3>
      <div v-for="g in doneGroups" :key="g.vod" class="vod">
        <div class="vod-head">
          <img v-if="g.pic" class="pic" :src="imgUrl(g.pic)" alt="" loading="lazy" />
          <div class="vod-title">
            <b>{{ g.vod }}</b>
            <span class="sub">{{ g.count }} 集 · {{ mb(g.size) }}<template v-if="g.srcs.length > 1"> · {{ g.srcs.length }} 个点播源</template></span>
          </div>
        </div>
        <div v-for="sg in g.srcs" :key="sg.key" class="src">
          <div class="src-head">
            <span class="tag" :class="{ unknown: !sg.src }">点播源：{{ srcLabel(sg.src) }}</span>
            <span class="sub">{{ sg.dEps.length }} 集 · {{ mb(sg.size) }}</span>
            <span class="grow"></span>
            <el-button
              v-if="hasFfmpeg && sg.dEps.some((e) => e.item?.convertible)"
              size="small"
              @click="convert(g.vod, sg.src, sg.dEps.map((e) => e.item!))"
            >全部转为 MP4</el-button>
            <el-button size="small" type="danger" plain @click="remove_(g.vod, sg.src, sg.dEps.map((e) => e.item!))">全部删除</el-button>
          </div>
          <div v-if="sg.dEps.length > 1" class="hint">左键播放，右键（长按）弹出操作菜单</div>
          <div class="eps">
            <span
              v-for="ep in sg.dEps"
              :key="ep.name"
              class="ep-chip"
              :class="[{ conv: ep.conv, bad: !ep.item?.playable }]"
              :title="epTitle(ep)"
              @click="playEp(sg, ep)"
              @contextmenu.prevent.stop="openMenu($event, sg, ep)"
            >
              {{ ep.name }}<em v-if="epBadge(ep)" class="ep-badge">{{ epBadge(ep) }}</em><em v-if="watchText(sg, ep)" class="ep-watch" title="点击从上次位置继续播放" @click.stop="playEp(sg, ep, true)">{{ watchText(sg, ep) }}</em>
            </span>
          </div>
        </div>
      </div>
    </template>
    <div v-if="menu" class="ctx-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @click.stop @contextmenu.prevent.stop>
      <div v-for="it in menuItems" :key="it.label" class="ctx-item" :class="{ danger: it.danger }" @click="runCtx(it)">{{ it.label }}</div>
    </div>
  </div>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px 24px;
  flex-wrap: wrap;
}
.head h2 {
  margin: 0;
}
.sec {
  margin: 14px 24px 2px;
  font-size: 16px;
}
.dir,
.sub {
  color: var(--sub);
  font-size: 14px;
  word-break: break-all;
}
.empty {
  padding: 40px 24px;
  color: var(--sub);
}
.job,
.vod {
  margin: 8px 24px;
  padding: 12px 16px;
  border-radius: 10px;
  background: var(--card, rgba(128, 128, 128, 0.12));
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.name {
  flex: 1;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 10px;
  background: rgba(64, 158, 255, 0.16);
  color: #409eff;
  white-space: nowrap;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag.unknown {
  background: rgba(128, 128, 128, 0.2);
  color: var(--sub);
}
.st.done {
  color: #67c23a;
}
.st.error {
  color: #f56c6c;
}
.st.running {
  color: #409eff;
}
.st.paused {
  color: #e6a23c;
}
.bar {
  height: 6px;
  border-radius: 3px;
  background: rgba(128, 128, 128, 0.25);
  margin: 8px 0 4px;
  overflow: hidden;
}
.bar i {
  display: block;
  height: 100%;
  background: #409eff;
  transition: width 0.3s;
}
.sub.err {
  color: #f56c6c;
}
.vod-head {
  display: flex;
  align-items: center;
  gap: 12px;
}
.pic {
  width: 38px;
  height: 54px;
  object-fit: cover;
  border-radius: 4px;
  flex: none;
}
.vod-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.src {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid rgba(128, 128, 128, 0.22);
}
.src-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.grow {
  flex: 1;
}
.sec-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin: 14px 24px 2px;
}
.sec-row .sec {
  margin: 0 8px 0 0;
  padding: 0;
}
.vname {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hint {
  color: var(--sub);
  font-size: 12px;
  margin: 2px 0 6px;
}
.eps {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 8px;
}
.ep-chip {
  position: relative;
  padding: 8px 12px 12px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.18);
  border: 1px solid transparent;
  font-size: 13px;
  text-align: center;
  cursor: pointer;
  user-select: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ep-chip:hover {
  background: rgba(128, 128, 128, 0.32);
}
.ep-chip.running {
  border-color: #409eff;
}
.ep-chip.queued {
  border-color: rgba(64, 158, 255, 0.45);
  border-style: dashed;
}
.ep-chip.paused {
  border-color: #e6a23c;
}
.ep-chip.error {
  border-color: #f56c6c;
}
.ep-chip.bad {
  opacity: 0.6;
}
.ep-badge {
  position: absolute;
  right: 4px;
  bottom: 1px;
  font-style: normal;
  font-size: 10px;
  line-height: 1;
  color: var(--sub);
}
.ep-watch {
  cursor: pointer;
  padding: 2px 4px;
  position: absolute;
  right: 0;
  top: 0;
  font-style: normal;
  font-size: 10px;
  line-height: 1;
  color: var(--sub);
}
.ep-watch {
  border-radius: 0 7px 0 6px;
  transition: background 0.15s, color 0.15s;
}
.ep-watch:hover {
  background: #409eff;
  color: #fff;
  text-decoration: underline;
}
.ep-chip.running .ep-badge {
  color: #409eff;
}
.ep-chip.paused .ep-badge {
  color: #e6a23c;
}
.ep-chip.error .ep-badge {
  color: #f56c6c;
}
.ep-bar {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 3px;
  background: #409eff;
}
.ep-chip.paused .ep-bar {
  background: #e6a23c;
}
.ctx-menu {
  position: fixed;
  z-index: 3000;
  min-width: 150px;
  padding: 4px 0;
  border-radius: 8px;
  background: #2a2a31;
  color: #eee;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
  font-size: 13px;
}
.ctx-item {
  padding: 7px 16px;
  cursor: pointer;
  white-space: nowrap;
}
.ctx-item:hover {
  background: rgba(255, 255, 255, 0.1);
}
.ctx-item.danger {
  color: #f56c6c;
}
@media (max-width: 640px) {
  .head,
  .sec {
    padding-left: 12px;
    padding-right: 12px;
    margin-left: 0;
    margin-right: 0;
  }
  .sec-row {
    margin: 14px 12px 2px;
  }
  .job,
  .vod {
    margin: 8px 10px;
    padding: 10px 12px;
  }
  .eps {
    grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
  }
  .row {
    flex-wrap: wrap;
  }
}
</style>
