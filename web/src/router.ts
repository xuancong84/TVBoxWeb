import { favMode } from '@/favPrefs'
import { historyMode } from '@/historyPrefs'
import { createRouter, createWebHashHistory } from 'vue-router'
import { ref } from 'vue'
import { ensureSession } from '@/auth'

/**
 * 路由切换中的加载提示。
 * 只对「首次加载该 chunk」有意义：已缓存的页面 beforeResolve 几乎瞬时完成，
 * 所以用 180ms 延迟避免闪一下；真慢（弱网/首次进大页面）才显示细进度条。
 */
export const routeLoading = ref(false)
let loadingTimer = 0
let hideTimer = 0

function beginLoad() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = 0
  }
  if (loadingTimer) return
  loadingTimer = window.setTimeout(() => {
    loadingTimer = 0
    routeLoading.value = true
  }, 180)
}

function endLoad() {
  if (loadingTimer) {
    clearTimeout(loadingTimer)
    loadingTimer = 0
  }
  // 已经显示出来的话，稍作停留再撤，避免进度条一闪而过
  hideTimer = window.setTimeout(() => {
    routeLoading.value = false
    hideTimer = 0
  }, 160)
}

/**
 * 返回时还原滚动位置：首页/收藏/历史等页面的列表是异步加载的，路由切换完成时
 * 内容还没渲染出来，页面高度不够，直接滚会被夹到顶部。这里等到页面够高
 * （或最多 4 秒）再交给 vue-router 去滚。
 */
// 点播/首页/搜索/历史/收藏这些页面是 .tab-body 内部滚动（不是 window），
// keep-alive 的页面被缓存时 DOM 摘下来，scrollTop 也会丢，所以离开时按路由记下来，
// 后退（popstate）回来时等内容够高了再还原。
const SCROLLERS = ['.tab-body:not(.tab-body--split)', '.collect-main']
const savedInner = new Map<string, number[]>()
function saveInnerScroll(key: string) {
  const arr = SCROLLERS.map((sel) => (document.querySelector(sel) as HTMLElement | null)?.scrollTop || 0)
  if (arr.some((n) => n > 0)) savedInner.set(key, arr)
  else savedInner.delete(key)
}
function restoreInnerScroll(key: string) {
  const arr = savedInner.get(key)
  if (!arr) return
  SCROLLERS.forEach((sel, i) => {
    const top = arr[i]
    if (!top) return
    const t0 = Date.now()
    const tick = () => {
      const el = document.querySelector(sel) as HTMLElement | null
      if (el && el.scrollHeight >= top + el.clientHeight && el.clientHeight > 0) el.scrollTop = top
      else if (Date.now() - t0 < 4000) setTimeout(tick, 80)
      else if (el) el.scrollTop = top
    }
    tick()
  })
}

function restoreScroll(pos: { left?: number; top?: number }) {
  const top = pos.top || 0
  if (top <= 0) return pos
  return new Promise<{ left?: number; top?: number }>((resolve) => {
    const t0 = Date.now()
    const tick = () => {
      const h = document.documentElement.scrollHeight
      if (h >= top + window.innerHeight || Date.now() - t0 > 4000) resolve(pos)
      else setTimeout(tick, 80)
    }
    tick()
  })
}

const router = createRouter({
  history: createWebHashHistory(),
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) {
      restoreInnerScroll(to.fullPath)
      return restoreScroll(savedPosition)
    }
    if (to.hash) return { el: to.hash, behavior: 'smooth' }
    // 换页回顶部；同页只换 query（筛选/翻页）时保持当前滚动位置
    if (to.path === from.path) return undefined
    return { top: 0 }
  },
  routes: [
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue') },
    { path: '/', name: 'home', component: () => import('@/views/HomeView.vue') },
    { path: '/vod', name: 'vod', component: () => import('@/views/VodView.vue') },
    { path: '/detail', name: 'detail', component: () => import('@/views/DetailView.vue') },
    { path: '/search', name: 'search', component: () => import('@/views/SearchView.vue') },
    { path: '/play', name: 'play', component: () => import('@/views/PlayerView.vue') },
    { path: '/live', name: 'live', component: () => import('@/views/LiveView.vue') },
    { path: '/collect', name: 'collect', component: () => import('@/views/CollectView.vue') },
    { path: '/downloads', name: 'downloads', component: () => import('@/views/DownloadView.vue') },
    { path: '/history', name: 'history', component: () => import('@/views/HistoryView.vue') },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue') },
    { path: '/webdav', name: 'webdav', component: () => import('@/views/WebdavView.vue') },
    { path: '/direct', name: 'direct', component: () => import('@/views/DirectView.vue') },
    { path: '/metrics', name: 'metrics', component: () => import('@/views/MetricsView.vue') }
  ]
})

/**
 * 登录守卫：除登录页外，所有页面都要先确认会话。
 * ensureSession() 内部有一次性的结果缓存，正常翻页不会每次都打接口。
 */
router.beforeResolve(() => beginLoad())
router.afterEach(() => endLoad())
router.onError(() => endLoad())

router.beforeEach((to, from) => {
  if (from.fullPath !== to.fullPath) saveInnerScroll(from.fullPath)
  if (to.name === 'collect' && favMode.value === 'none') return { name: 'home', replace: true }
  if (to.name === 'history' && historyMode.value === 'none') return { name: 'home', replace: true }
})

router.beforeEach(async (to) => {
  if (to.name === 'login') {
    // 已登录还去登录页 → 回首页，避免重复登录
    const authed = await ensureSession()
    return authed ? { name: 'home' } : true
  }
  const authed = await ensureSession()
  if (authed) return true
  return {
    name: 'login',
    query: to.fullPath && to.fullPath !== '/' ? { redirect: to.fullPath } : {}
  }
})

export default router
