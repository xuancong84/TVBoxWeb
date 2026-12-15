<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { computed } from 'vue'
import { historyMode } from '@/historyPrefs'
import { favMode } from '@/favPrefs'
import { showClockDate, showClockTime, showClockDow } from '@/clockPrefs'

const router = useRouter()
const route = useRoute()

// 拆成 时/分/秒 三段渲染：秒用等宽字形，避免每秒跳动时整行数字左右晃
const clockParts = ref({ h: '00', m: '00', s: '00' })
const clockDate = ref('')
const clockDow = ref('')
// 屏幕阅读器用的完整时间串（模板里显示的是上面几段，按设置里的开关取舍）
const clockText = ref('00:00:00')
const menuOpen = ref(false)
let timer = 0

const DOW_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

// 全屏切换：播放页之外（首页/点播/直播等任意 tab）也要能一键全屏——
// 主要给电视端用，遥控器/鼠标只能点按钮，没有键盘按不了 F11。
// 这里全屏的是 <html> 整个文档，跟 PlayerView 自己对 .player 元素请求
// 全屏是两套独立的 Fullscreen API 调用，互不影响。
const isFullscreen = ref(false)

function onFullscreenChange() {
  const doc = document as any
  isFullscreen.value = !!(
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement
  )
}

function toggleFullscreen() {
  const doc = document as any
  if (doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || doc.msFullscreenElement) {
    ;(doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen || doc.msExitFullscreen)?.call(doc)
    return
  }
  const el = document.documentElement as any
  const req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen
  req?.call(el)
}

const allNavs = [
  { name: 'home', label: '首页', path: '/' },
  { name: 'vod', label: '点播', path: '/vod' },
  { name: 'live', label: '直播', path: '/live' },
  { name: 'search', label: '搜索', path: '/search' },
  { name: 'collect', label: '收藏', path: '/collect' },
  { name: 'history', label: '历史', path: '/history' },
  { name: 'downloads', label: '下载', path: '/downloads' },
  { name: 'webdav', label: '网盘', path: '/webdav' },
  { name: 'settings', label: '设置', path: '/settings' }
]

// 收藏/播放历史设为「不使用」时，顶栏不再显示对应入口
const navs = computed(() =>
  allNavs.filter((n) => !(n.name === 'collect' && favMode.value === 'none') && !(n.name === 'history' && historyMode.value === 'none'))
)

const pad = (n: number) => (n < 10 ? '0' + n : '' + n)

function tick() {
  const d = new Date()
  const h = pad(d.getHours())
  const m = pad(d.getMinutes())
  const s = pad(d.getSeconds())
  clockParts.value = { h, m, s }
  clockDate.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  clockDow.value = DOW_NAMES[d.getDay()]
  clockText.value = `${clockDate.value} ${clockDow.value} ${h}:${m}:${s}`
}

onMounted(() => {
  tick()
  // 显示到秒，就必须每秒刷新；用 1s 间隔会累积漂移，
  // 这里对齐到下一个整秒再起定时器，保证翻秒尽量贴近真实时间。
  const startAligned = () => {
    timer = window.setInterval(tick, 1000)
  }
  const now = new Date()
  window.setTimeout(() => {
    tick()
    startAligned()
  }, 1000 - now.getMilliseconds())

  document.addEventListener('fullscreenchange', onFullscreenChange)
  document.addEventListener('webkitfullscreenchange', onFullscreenChange)
  document.addEventListener('mozfullscreenchange', onFullscreenChange)
  document.addEventListener('MSFullscreenChange', onFullscreenChange)
})
onUnmounted(() => {
  clearInterval(timer)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  document.removeEventListener('webkitfullscreenchange', onFullscreenChange)
  document.removeEventListener('mozfullscreenchange', onFullscreenChange)
  document.removeEventListener('MSFullscreenChange', onFullscreenChange)
})

function active(path: string) {
  if (path === '/') return route.name === 'home'
  return route.path.startsWith(path)
}

function navigate(path: string) {
  menuOpen.value = false
  router.push(path)
}

// 真实 <a href>：中键/ctrl/cmd+点击让浏览器原生在新标签页打开导航目标，
// 跟 VodCard.href/channelHref 同样的理由——纯 <span>+click 的话中键点击
// 什么都不会发生。
function navHref(path: string): string {
  return router.resolve(path).href
}

function onNavClick(path: string, e: MouseEvent) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  navigate(path)
}
</script>

<template>
  <header class="topbar">
    <div class="logo" @click="navigate('/')">
      <img class="logo-icon" src="/icons/app_icon.png" alt="夜帧影视" />
      <span class="title">夜帧影视</span>
    </div>

    <!-- 桌面导航 -->
    <nav class="navs desktop-only">
      <a
        v-for="n in navs"
        :key="n.name"
        class="nav-item"
        :class="{ active: active(n.path) }"
        :href="navHref(n.path)"
        :aria-label="`前往${n.label}`"
        :aria-current="active(n.path) ? 'page' : undefined"
        @click="onNavClick(n.path, $event)"
        @keydown.enter="navigate(n.path)"
        @keydown.space.prevent="navigate(n.path)"
      >
        {{ n.label }}
      </a>
    </nav>
    <span v-if="showClockDate || showClockTime || showClockDow" class="clock desktop-only" :aria-label="`当前时间 ${clockText}`">
      <span v-if="showClockDate" class="c-date">{{ clockDate }}</span>
      <span v-if="showClockDow" class="c-dow">{{ clockDow }}</span>
      <span v-if="showClockTime" class="c-time"><span class="c-hm">{{ clockParts.h }}:{{ clockParts.m }}</span><span class="c-s">:{{ clockParts.s }}</span></span>
    </span>

    <!-- 全屏切换：所有 tab 页通用，不分桌面/移动，电视端点按钮即可全屏 -->
    <button
      class="fs-toggle"
      type="button"
      :title="isFullscreen ? '退出全屏' : '全屏'"
      :aria-label="isFullscreen ? '退出全屏' : '全屏'"
      @click="toggleFullscreen"
    >{{ isFullscreen ? '⤓' : '⛶' }}</button>

    <!-- 移动端汉堡按钮 -->
    <button class="hamburger mobile-only" :class="{ open: menuOpen }" @click="menuOpen = !menuOpen" aria-label="菜单">
      <span></span><span></span><span></span>
    </button>
  </header>

  <!-- 移动端下拉菜单 -->
  <div v-if="menuOpen" class="mobile-menu mobile-only" @click="menuOpen = false">
    <div class="mobile-menu-inner" @click.stop>
      <a
        v-for="n in navs"
        :key="n.name"
        class="mobile-nav-item"
        :class="{ active: active(n.path) }"
        :href="navHref(n.path)"
        :aria-label="`前往${n.label}`"
        @click="onNavClick(n.path, $event)"
        @keydown.enter="navigate(n.path)"
        @keydown.space.prevent="navigate(n.path)"
      >
        {{ n.label }}
      </a>
    </div>
  </div>
</template>

<style scoped>
.topbar {
  display: flex;
  align-items: center;
  padding: 6px 66px 5px 14px;
  gap: 4px 12px;
  flex-wrap: wrap;
  position: relative;
  z-index: 100;
}
.logo {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  min-width: 0;
}
.logo-badge,
.logo-icon {
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: #fff;
  color: #141218;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  object-fit: cover;
}
.logo-icon {
  background: transparent;
  flex-shrink: 0;
}
.title {
  font-size: 40px;
  font-weight: 700;
  min-width: 0;
  overflow-wrap: anywhere;
}
.navs {
  display: flex;
  gap: 2px;
  flex: 1;
  flex-wrap: wrap;
}
.nav-item {
  padding: 4px 10px;
  border-radius: 20px;
  font-size: 28px;
  color: var(--sub);
  cursor: pointer;
  transition: all 0.14s;
  white-space: nowrap;
  text-decoration: none;
}
.nav-item:hover {
  color: #fff;
}
.nav-item.active {
  color: var(--selected);
  background: var(--card-hi);
}
.clock {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 30px;
  color: var(--dim);
  flex-wrap: wrap;
  min-width: 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
  letter-spacing: 0.02em;
  user-select: none;
}
/* 日期/星期本来就不常变，不需要跟时间一样防抖动；时间段自己用等宽数字
   固定住，秒位每秒跳动时不会推挤前面的日期/星期。 */
.clock .c-time { min-width: 108px; }
/* 秒比时分淡一档，视觉主体仍是时分 */
.clock .c-s { opacity: 0.65; }

.fs-toggle {
  position: absolute;
  top: 6px;
  right: 14px;
  flex-shrink: 0;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  border: none;
  background: var(--card-hi);
  color: var(--sub);
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.14s;
}
.fs-toggle:hover {
  color: #fff;
}

/* 汉堡菜单 */
.hamburger {
  display: none;
  flex-direction: column;
  justify-content: space-between;
  width: 28px;
  height: 20px;
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;
  margin-left: auto;
}
.hamburger span {
  display: block;
  height: 2px;
  background: #fff;
  border-radius: 2px;
  transition: all 0.25s;
  transform-origin: center;
}
.hamburger.open span:nth-child(1) { transform: translateY(9px) rotate(45deg); }
.hamburger.open span:nth-child(2) { opacity: 0; transform: scaleX(0); }
.hamburger.open span:nth-child(3) { transform: translateY(-9px) rotate(-45deg); }

/* 移动端下拉菜单 */
.mobile-menu {
  position: fixed;
  inset: 0;
  z-index: 200;
  background: rgba(0, 0, 0, 0.5);
  display: none;
}
.mobile-menu-inner {
  position: absolute;
  top: 56px;
  left: 0;
  right: 0;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 6px 0 10px;
}
.mobile-nav-item {
  padding: 10px 18px;
  font-size: 32px;
  color: var(--sub);
  cursor: pointer;
  border-left: 3px solid transparent;
  transition: all 0.14s;
  text-decoration: none;
}
.mobile-nav-item:active {
  background: var(--card);
}
.mobile-nav-item.active {
  color: var(--selected);
  border-left-color: var(--selected);
  background: var(--card);
}

/* 竖屏/窄屏：导航独占第二行横向换行，避免被 logo+时钟挤成一列把顶栏撑高 */
@media (max-width: 1100px) {
  .navs { order: 3; flex: 1 1 100%; }
  .clock { margin-left: auto; }
}

/* 响应式断点 */
@media (max-width: 640px) {
  .desktop-only { display: none !important; }
  .mobile-only { display: flex !important; }
  .mobile-menu { display: block; }
  /* 手机：压缩顶栏高度与标题字号 */
  .topbar { padding: 4px 56px 3px 10px; gap: 2px 8px; }
  .logo { gap: 6px; }
  .logo-badge, .logo-icon { width: 28px; height: 28px; border-radius: 7px; }
  .title { font-size: 24px; }
  .mobile-nav-item { font-size: 24px; padding: 10px 18px; }
  .mobile-menu-inner { top: 48px; }
  .nav-item { font-size: 18px; padding: 2px 8px; }
}
</style>
