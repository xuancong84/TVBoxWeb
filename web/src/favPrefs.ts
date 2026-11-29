// 收藏模式（纯本机偏好，存浏览器 cookie），与播放历史（historyPrefs.ts）同一套三态：
//   none  不使用收藏（列表为空，收藏/取消都不生效）
//   local 只存在本浏览器（localStorage），不上传服务端
//   sync  存服务端 store.json，各设备共享（原有行为，默认）
// 三份数据互相独立，切换模式不会迁移已有收藏。
import { ref } from 'vue'
import { getCookie, setCookie } from '@/utils/cookie'
import type { FavItem, FavGroup } from '@/types'

export type FavMode = 'none' | 'local' | 'sync'
const KEY = 'yz_fav_mode'

function loadMode(): FavMode {
  const v = getCookie(KEY)
  return v === 'none' || v === 'local' ? v : 'sync'
}
export const favMode = ref<FavMode>(loadMode())
export function setFavMode(m: FavMode): void {
  favMode.value = m
  setCookie(KEY, m)
}

const LS_ITEMS = 'yz_fav_items'
const LS_GROUPS = 'yz_fav_groups'
const same = (a: FavItem, b: FavItem) => a.siteKey === b.siteKey && a.vodId === b.vodId
const keyOf = (f: FavItem) => `${f.siteKey}|${f.vodId}`

function read<T>(k: string): T[] {
  try {
    const a = JSON.parse(localStorage.getItem(k) || '[]')
    return Array.isArray(a) ? a : []
  } catch {
    return []
  }
}
function write(k: string, v: unknown[]) {
  try {
    localStorage.setItem(k, JSON.stringify(v))
  } catch {
    /* 存储满/被禁用：尽力而为 */
  }
}

export function localFavList(): FavItem[] {
  return read<FavItem>(LS_ITEMS)
}

/** 与服务端 ToggleFavorite 同语义：已存在则移除，否则插到最前。 */
export function localFavToggle(f: FavItem): { added: boolean } {
  const list = localFavList()
  const i = list.findIndex((x) => same(x, f))
  if (i >= 0) {
    list.splice(i, 1)
    write(LS_ITEMS, list)
    return { added: false }
  }
  list.unshift(f)
  write(LS_ITEMS, list)
  return { added: true }
}

export function localFavGroups(): { groups: FavGroup[]; defaultCount: number; total: number } {
  const items = localFavList()
  const groups = read<FavGroup>(LS_GROUPS).map((g) => ({
    ...g,
    count: items.filter((f) => f.groupId === g.id).length
  }))
  const known = new Set(groups.map((g) => g.id))
  return {
    groups,
    defaultCount: items.filter((f) => !f.groupId || !known.has(f.groupId)).length,
    total: items.length
  }
}

export function localFavCreateGroup(name: string): FavGroup {
  const g: FavGroup = { id: Date.now().toString(16) + Math.random().toString(16).slice(2, 6), name, time: Date.now() }
  write(LS_GROUPS, [...read<FavGroup>(LS_GROUPS), g])
  return g
}

export function localFavUpdateGroup(id: string, name: string): { ok: boolean } {
  const gs = read<FavGroup>(LS_GROUPS)
  const g = gs.find((x) => x.id === id)
  if (!g) return { ok: false }
  g.name = name
  write(LS_GROUPS, gs)
  return { ok: true }
}

/** 删除分组：其中的收藏回到未分组。 */
export function localFavDeleteGroup(id: string): { ok: boolean } {
  const gs = read<FavGroup>(LS_GROUPS)
  if (!gs.some((x) => x.id === id)) return { ok: false }
  write(LS_GROUPS, gs.filter((x) => x.id !== id))
  write(LS_ITEMS, localFavList().map((f) => (f.groupId === id ? { ...f, groupId: '' } : f)))
  return { ok: true }
}

export function localFavMove(siteKey: string, vodId: string, groupId: string): { ok: boolean } {
  const list = localFavList()
  const f = list.find((x) => x.siteKey === siteKey && x.vodId === vodId)
  if (!f) return { ok: false }
  f.groupId = groupId
  write(LS_ITEMS, list)
  return { ok: true }
}

export function localFavBatchRemove(items: FavItem[]): { removed: number } {
  const rm = new Set(items.map(keyOf))
  const list = localFavList()
  const out = list.filter((f) => !rm.has(keyOf(f)))
  write(LS_ITEMS, out)
  return { removed: list.length - out.length }
}

export function localFavBatchMove(items: FavItem[], groupId: string): { moved: number } {
  const mv = new Set(items.map(keyOf))
  let moved = 0
  const list = localFavList().map((f) => {
    if (!mv.has(keyOf(f))) return f
    moved++
    return { ...f, groupId }
  })
  write(LS_ITEMS, list)
  return { moved }
}

/** 去重合并导入：新增的放在最前。 */
export function localFavImport(items: FavItem[]): { added: number; duplicate: number } {
  const list = localFavList()
  const have = new Set(list.map(keyOf))
  const add: FavItem[] = []
  let duplicate = 0
  for (const it of items) {
    const k = keyOf(it)
    if (have.has(k)) {
      duplicate++
      continue
    }
    have.add(k)
    add.push(it)
  }
  write(LS_ITEMS, [...add, ...list])
  return { added: add.length, duplicate }
}
