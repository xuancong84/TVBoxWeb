<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { api, humanizeApiError, imgUrl } from '@/api'
import { useAppStore } from '@/stores/app'
import type { DownloadJob, DownloadItem } from '@/types'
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
const loaded = ref(false)
let timer = 0

async function load() {
  try {
    const r = await api.downloads()
    jobs.value = r.jobs
    dir.value = r.dir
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
onMounted(() => {
  load()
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
const activeJobs = computed(() => jobs.value.filter((j) => j.status !== 'done'))
const hasEnded = computed(() => activeJobs.value.some((j) => ['done', 'error', 'canceled'].includes(j.status)))

// ---------- 已下载：片名 → 点播源 → 集 ----------
interface SrcGroup {
  key: string
  src: string
  items: DownloadItem[]
  size: number
}
interface VodGroup {
  vod: string
  pic: string
  size: number
  count: number
  srcs: SrcGroup[]
}
const groups = computed<VodGroup[]>(() => {
  const m = new Map<string, VodGroup>()
  for (const it of items.value) {
    let g = m.get(it.vod)
    if (!g) {
      g = { vod: it.vod, pic: '', size: 0, count: 0, srcs: [] }
      m.set(it.vod, g)
    }
    if (!g.pic && it.pic) g.pic = it.pic
    let sg = g.srcs.find((x) => x.src === it.src)
    if (!sg) {
      sg = { key: it.vod + '\u0000' + it.src, src: it.src, items: [], size: 0 }
      g.srcs.push(sg)
    }
    sg.items.push(it)
    sg.size += it.size
    g.size += it.size
    g.count++
  }
  const out = [...m.values()]
  for (const g of out) {
    g.srcs.sort((a, b) => (a.src ? 0 : 1) - (b.src ? 0 : 1) || a.src.localeCompare(b.src))
    for (const sg of g.srcs) sg.items.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
  }
  return out.sort((a, b) => a.vod.localeCompare(b.vod, 'zh'))
})
const totalSize = computed(() => items.value.reduce((a, it) => a + it.size, 0))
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
// 播放已下载的文件：取该集的本地地址（/api/dlfile/...），按直连方式交给播放页
// 跳到影片详情页；旧版本下载没记录影片 id，退而求其次按片名搜索
function openInfo(it: DownloadItem) {
  if (it.site && it.vodId) {
    router.push({ name: 'detail', query: { site: it.site, siteName: it.src, id: it.vodId, name: it.vod } })
  } else {
    router.push({ name: 'search', query: { kw: it.vod } })
  }
}

async function playItem(it: DownloadItem) {
  try {
    const r = await api.downloadLocal(it.vod, it.name, it.src)
    if (!r.url) return app.showTip('找不到可播放的文件（可能是 mkv 等浏览器不支持的格式，先转为 MP4）')
    const title = `${it.vod} ${it.name}`
    // 播放列表 = 同一部剧同一来源下所有可播放的已下载集（已按集名排好序），
    // 这样播放页的上一集/下一集只在已下载的集之间跳。
    const sibs = items.value
      .filter((x) => x.vod === it.vod && x.src === it.src && (x.playable || x.name === it.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }))
    const urls = await Promise.all(
      sibs.map((x) => (x.name === it.name ? Promise.resolve(r.url) : api.downloadLocal(x.vod, x.name, x.src).then((v) => v.url || '').catch(() => '')))
    )
    const eps = sibs.map((x, i) => ({ name: x.name, url: urls[i], urls: [urls[i]] })).filter((e) => e.url)
    const idx = Math.max(0, eps.findIndex((e) => e.name === it.name))
    player.set(eps, idx, it.vod, false, true)
    router.push({ name: 'play', query: { url: r.url, title, site: 'direct', id: '', from: 'downloads', direct: '1' } })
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
async function pause(j: DownloadJob | null) {
  try {
    await api.downloadPause(j?.id || '', !j)
  } catch (e) {
    app.showTip(humanizeApiError(e))
  }
  load()
}
async function resume(j: DownloadJob | null) {
  try {
    await api.downloadResume(j?.id || '', !j)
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
</script>

<template>
  <div class="page">
    <TopBar />
    <div class="head">
      <h2>下载</h2>
      <span class="dir">保存位置：{{ dir }}（可在 设置 → 下载 修改）</span>
      <span v-if="items.length" class="dir">共 {{ items.length }} 集 · {{ mb(totalSize) }}</span>
      <el-button v-if="canPauseAll" size="small" @click="pause(null)">全部暂停</el-button>
      <el-button v-if="canResumeAll" size="small" type="primary" @click="resume(null)">全部继续</el-button>
      <el-button v-if="hasEnded" size="small" @click="clearEnded">清除已结束</el-button>
    </div>
    <div v-if="loaded && !activeJobs.length && !items.length" class="empty">暂无下载任务。在影片详情页点「下载」即可。</div>

    <template v-if="activeJobs.length">
      <h3 class="sec">进行中 / 队列</h3>
      <div v-for="j in activeJobs" :key="j.id" class="job">
        <div class="row">
          <span class="name">{{ j.vod }} · {{ j.name }}{{ j.kind === 'convert' ? '（转为 mp4）' : '' }}</span>
          <span v-if="j.src" class="tag" :title="'点播源：' + j.src">{{ j.src }}</span>
          <span class="st" :class="j.status">{{ STATUS[j.status] }}</span>
          <el-button v-if="j.kind !== 'convert' && (j.status === 'queued' || j.status === 'running')" size="small" @click="pause(j)">暂停</el-button>
          <el-button v-if="j.status === 'paused' || j.status === 'error'" size="small" type="primary" @click="resume(j)">继续</el-button>
          <el-button v-if="j.status === 'queued' || j.status === 'running' || j.status === 'paused'" size="small" @click="cancel(j)">取消</el-button>
          <el-button v-else size="small" :title="j.status === 'error' ? '移除并删除已下载的部分' : ''" @click="remove(j)">移除</el-button>
        </div>
        <div v-if="(j.status === 'running' || j.status === 'paused' || j.status === 'error') && j.kind !== 'convert' && pct(j) > 0" class="bar"><i :style="{ width: pct(j) + '%' }"></i></div>
        <div v-if="detail(j)" class="sub" :class="{ err: j.status === 'error' }">{{ detail(j) }}</div>
      </div>
    </template>

    <template v-if="groups.length">
      <h3 class="sec">已下载</h3>
      <div v-for="g in groups" :key="g.vod" class="vod">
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
            <span class="sub">{{ sg.items.length }} 集 · {{ mb(sg.size) }}</span>
            <span class="grow"></span>
            <el-button
              v-if="hasFfmpeg && sg.items.some((i) => i.convertible)"
              size="small"
              @click="convert(g.vod, sg.src, sg.items)"
            >全部转为 MP4</el-button>
            <el-button size="small" type="danger" plain @click="remove_(g.vod, sg.src, sg.items)">全部删除</el-button>
          </div>
          <div v-for="it in sg.items" :key="it.name" class="ep">
            <span class="ep-name" :class="{ link: it.playable }" @click="it.playable && playItem(it)">{{ it.name }}</span>
            <span class="ep-info">{{ fileTypes(it) }}<template v-if="it.time"> · {{ fmtTime(it.time) }}</template></span>
            <span v-if="convBusy(it)" class="st running">转换中</span>
            <span class="ep-btns">
              <el-button v-if="it.playable" size="small" type="primary" @click="playItem(it)">播放</el-button>
              <el-button size="small" :title="it.site && it.vodId ? '' : '旧下载没有记录影片 ID，将按片名搜索'" @click="openInfo(it)">影片信息</el-button>
              <el-button v-if="hasFfmpeg && it.convertible && !convBusy(it)" size="small" @click="convert(g.vod, sg.src, [it])">转为 MP4</el-button>
              <el-button v-if="it.hasMp4" size="small" @click="dropOriginal(it)">删除原始</el-button>
              <el-button size="small" type="danger" plain :disabled="convBusy(it)" @click="remove_(g.vod, sg.src, [it])">删除</el-button>
            </span>
          </div>
        </div>
      </div>
    </template>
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
.ep {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 0;
  flex-wrap: wrap;
}
.ep-name {
  font-weight: 600;
  min-width: 4em;
}
.ep-name.link {
  cursor: pointer;
}
.ep-name.link:hover {
  color: #409eff;
}
.ep-info {
  flex: 1;
  color: var(--sub);
  font-size: 13px;
  min-width: 0;
  word-break: break-all;
}
.ep-btns {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
@media (max-width: 640px) {
  .head,
  .sec {
    padding-left: 12px;
    padding-right: 12px;
    margin-left: 0;
    margin-right: 0;
  }
  .job,
  .vod {
    margin: 8px 10px;
    padding: 10px 12px;
  }
  .ep-info {
    flex-basis: 100%;
    order: 3;
  }
  .row {
    flex-wrap: wrap;
  }
}
</style>
