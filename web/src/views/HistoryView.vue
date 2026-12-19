<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { api, imgUrl } from '@/api'
import { useAppStore } from '@/stores/app'
import type { HistItem } from '@/types'
import TopBar from '@/components/TopBar.vue'
import { autoSwitchAndPlay } from '@/utils/autoSwitchFlow'

const router = useRouter()
const app = useAppStore()
const hist = ref<HistItem[]>([])
const confirming = ref(false)
const confirmDel = ref('')
let confirmTimer = 0
let delTimer = 0

onMounted(load)

async function load() {
  // 网盘历史和点播历史分开存，这里合并展示（与首页「继续观看」一致），
  // 否则在网盘看过的片子在这儿也找不到。
  const [all, wd, sites] = await Promise.all([
    api.history(),
    api.webdavHistory().catch(() => []),
    // 失败给 null 而非 []：空数组是「一个站都没配」的合法结果
    api.sites().catch(() => null)
  ])
  // 站源可能已被下线/换订阅，历史里的 siteKey 就不存在了。
  // 先记下现存 key，列表上标出来，别让用户点进去才看到「站源不存在」。
  if (Array.isArray(sites)) {
    liveSiteKeys.value = new Set(sites.map((s: any) => s.key))
  }
  const normal = all.filter((h: HistItem) => h.name && h.name.trim())
  const wdItems: HistItem[] = (wd || [])
    .filter((x: any) => x.vodName && x.pos > 0)
    .map((x: any) => ({
      siteKey: 'webdav',
      siteName: x.srcName || '网盘',
      vodId: `${x.srcId}:${x.vodName}`,
      name: x.vodName,
      pic: '',
      epName: x.epName || '',
      epIndex: x.epIndex,
      from: '',
      pos: x.pos,
      dur: x.dur || 0,
      time: x.time || 0
    } as HistItem))
  hist.value = [...normal, ...wdItems].sort((a, b) => (b.time || 0) - (a.time || 0))
}


interface HistGroup { label: string; items: HistItem[] }

// 按「今天 / 昨天 / 近 7 天 / 更早」分组，兼容秒级与毫秒级时间戳
const groups = computed<HistGroup[]>(() => {
  const d = new Date()
  const d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const y0 = d0 - 86400000
  const w0 = d0 - 6 * 86400000
  const buckets: HistGroup[] = [
    { label: '今天', items: [] },
    { label: '昨天', items: [] },
    { label: '近 7 天', items: [] },
    { label: '更早', items: [] }
  ]
  for (const h of hist.value) {
    const raw = h.time || 0
    const t = raw > 1e12 ? raw : raw * 1000
    if (t >= d0) buckets[0].items.push(h)
    else if (t >= y0) buckets[1].items.push(h)
    else if (t >= w0) buckets[2].items.push(h)
    else buckets[3].items.push(h)
  }
  return buckets.filter(b => b.items.length)
})

function progressOf(h: HistItem): number {
  if (!h.dur || h.dur <= 0 || h.pos <= 0) return 0
  const r = h.pos / h.dur
  return r > 0.99 ? 0 : r < 0.02 ? 0.02 : r
}

// 当前配置里现存的站源 key。
// null = 还没拉到，「空集合」= 真的一个站都没配。两者语义不同：
// 前者不做判定，后者所有点播历史都算失效。混用会导致「没有站源时全都不标记」。
const liveSiteKeys = ref<Set<string> | null>(null)
function isDead(h: HistItem): boolean {
  if (h.siteKey === 'webdav' || h.siteKey === 'download') return false
  if (!liveSiteKeys.value) return false
  return !liveSiteKeys.value.has(h.siteKey)
}

/** 正在换源的那条记录 key，用于连点保护 */
const switchingKey = ref('')

function open(h: HistItem) {
  if (h.siteKey === 'download') {
    router.push({ name: 'downloads' })
    return
  }
  // 网盘记录没有详情页，交给网盘页续播
  if (h.siteKey === 'webdav') {
    router.push({ name: 'webdav', query: { continue: h.vodId } })
    return
  }
  // 源站已失效：自动按片名换源，定位同一集并把进度带过去；
  // 找不到才降级到搜索页（由 autoSwitchAndPlay 内部处理）。
  if (isDead(h)) {
    autoSwitchAndPlay(h, { push: router.push, tip: app.showTip, switchingKey })
    return
  }
  // 带上片名：跳过去若发现源已失效，详情页能直接用它去别的源里搜
  router.push({
    name: 'detail',
    query: { site: h.siteKey, siteName: h.siteName, id: h.vodId, name: h.name }
  })
}

// 相对时间
function ago(ms: number): string {
  if (!ms) return ''
  const diff = Date.now() - ms
  const m = Math.floor(diff / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return m + ' 分钟前'
  const hh = Math.floor(m / 60)
  if (hh < 24) return hh + ' 小时前'
  return Math.floor(hh / 24) + ' 天前'
}

// 单条删除二次确认
function remove(h: HistItem) {
  const key = h.siteKey + '|' + h.vodId
  if (confirmDel.value !== key) {
    confirmDel.value = key
    app.showTip(`再点一次确认删除「${h.name}」`)
    if (delTimer) clearTimeout(delTimer)
    delTimer = window.setTimeout(() => (confirmDel.value = ''), 6000)
    return
  }
  confirmDel.value = ''
  if (delTimer) clearTimeout(delTimer)
  if (h.siteKey === 'webdav') {
    const [srcId, ...rest] = h.vodId.split(':')
    api.removeWdHistory({ srcId, vodName: rest.join(':') }).then(() => {
      app.showTip('已删除「' + h.name + '」')
      load()
    })
    return
  }
  api.removeHistory(h).then(() => {
    app.showTip('已删除「' + h.name + '」')
    load()
  })
}

function clearAll() {
  if (!confirming.value) {
    confirming.value = true
    app.showTip(`再点一次确认清空（共 ${hist.value.length} 条）`)
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = window.setTimeout(() => (confirming.value = false), 6000)
    return
  }
  confirming.value = false
  if (confirmTimer) clearTimeout(confirmTimer)
  // 两套历史一起清
  Promise.all([
    api.clearHistory().catch(() => {}),
    api.clearWebdavHistory().catch(() => {})
  ]).then(() => {
    app.showTip('历史已清空')
    load()
  })
}
</script>

<template>
  <div class="page page--fixed">
    <div class="tab-head">
    <TopBar />
    <div class="section-title">
      观看历史 <span class="count">{{ hist.length }} 条</span>
      <el-button size="small" class="more" :type="confirming ? 'danger' : 'default'" @click="clearAll">
        {{ confirming ? '确认清空？' : '清空历史' }}
      </el-button>
    </div>
    </div>

    <div class="tab-body">
    <div v-if="hist.length" class="list">
      <template v-for="g in groups" :key="g.label">
        <div class="group-title">{{ g.label }} <span class="group-count">{{ g.items.length }} 条</span></div>
        <div
          v-for="h in g.items"
          :key="h.siteKey + h.vodId"
          class="row"
          :class="{ dead: isDead(h) }"
          :title="isDead(h) ? `源站「${h.siteName || h.siteKey}」已失效，点击按片名重新搜索` : ''"
          @click="open(h)"
        >
          <div class="thumb">
            <img :src="imgUrl(h.pic)" :alt="h.name" loading="lazy" />
            <div v-if="isDead(h)" class="dead-badge">源已失效</div>
          </div>
          <div class="info">
            <div class="name">{{ h.name }}</div>
            <div class="meta">
              {{ h.epName || '未开始' }}<span v-if="h.siteName"> · {{ h.siteName }}</span>
              <span v-if="h.watchedEps && h.watchedEps.length > 1"> · 已看 {{ h.watchedEps.length }} 集</span>
              <span v-if="ago(h.time)"> · {{ ago(h.time) }}</span>
              <span v-if="isDead(h)" class="dead-hint"> · 点击换源</span>
            </div>
            <div v-if="progressOf(h) > 0" class="progress">
              <div class="bar" :style="{ width: progressOf(h) * 100 + '%' }"></div>
            </div>
          </div>
          <div
            class="del"
            :class="{ danger: confirmDel === h.siteKey + '|' + h.vodId }"
            @click.stop="remove(h)"
          >
            {{ confirmDel === h.siteKey + '|' + h.vodId ? '确认删除？' : '删除' }}
          </div>
          </div>
      </template>
    </div>
    <div v-else class="empty">
      <p>暂无播放记录</p>
      <p class="empty-sub">可以去「首页」挑一部开始观看</p>
      <el-button type="primary" @click="router.push('/')">去首页</el-button>
    </div>
    </div>
  </div>
</template>

<style scoped>
.more {
  margin-left: auto;
}
.list {
  padding: 0 24px;
}
.row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px;
  border-radius: 8px;
  cursor: pointer;
}
.row:hover {
  background: var(--card);
}
.thumb {
  width: 120px;
  aspect-ratio: 16 / 9;
  border-radius: 6px;
  overflow: hidden;
  background: var(--card);
  flex-shrink: 0;
  /* 角标 .dead-badge 绝对定位到缩略图上 */
  position: relative;
}
/* 源站已失效：缩略图压灰，仍可点（点进去改走搜索换源） */
.row.dead .thumb img {
  filter: grayscale(0.85);
  opacity: 0.7;
}
.row.dead .name {
  color: var(--dim);
}
.dead-badge {
  position: absolute;
  left: 4px;
  top: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.72);
  color: var(--warn);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.6;
}
.dead-hint {
  color: var(--warn);
}
.thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.info {
  flex: 1;
  min-width: 0;
}
.name {
  font-size: 15px;
  font-weight: 600;
}
.meta {
  font-size: 13px;
  color: var(--dim);
  margin-top: 4px;
}
.time {
  font-size: 13px;
  color: var(--dim);
}
.del {
  font-size: 13px;
  color: var(--sub);
  cursor: pointer;
  padding: 4px 8px;
  white-space: nowrap;
}
.del:hover {
  color: var(--warn);
}
.del.danger {
  color: var(--warn);
}
.progress {
  height: 3px;
  background: var(--white-15);
  border-radius: 2px;
  margin-top: 6px;
  overflow: hidden;
}
.progress .bar {
  height: 100%;
  background: var(--live);
  border-radius: 2px;
}
.empty {
  text-align: center;
  padding: 60px 24px;
  color: var(--dim);
}
.empty-sub { font-size: 13px; margin: 8px 0 14px; }
.group-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--sub);
  padding: 14px 10px 6px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 4px;
}
.group-count { font-size: 12px; color: var(--dim); font-weight: 400; margin-left: 6px; }

/* ===== 移动端响应式 ===== */
@media (max-width: 640px) {
  .top { padding: 10px 16px 6px; flex-wrap: wrap; gap: 8px; }
  .count-hint { font-size: 13px; }
  .list { padding: 0 12px; }
  .row {
    padding: 10px 12px;
    gap: 10px;
  }
  .thumb { width: 80px; flex-shrink: 0; }
  .name { font-size: 14px; }
  .meta { font-size: 12px; }
  .del { font-size: 12px; padding: 4px; }
  .time-lbl { font-size: 12px; }
}
</style>
