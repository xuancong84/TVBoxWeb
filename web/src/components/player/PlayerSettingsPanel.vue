<script setup lang="ts">
// 播放设置面板：画质 / 直播线路 / 外挂字幕 / 画面比例 / 跳过片头片尾。
// 桌面端是居中浮层，移动端是底部弹出式 sheet，两套结构共用同一份选项数据，
// 从 PlayerView.vue 抽出以消除模板里几乎完全重复的两段。
import type { QLevel } from '@/utils/quality'
import { AUTO, TOP, labelOfLevel } from '@/utils/quality'
import { computed, ref } from 'vue'
import type { SubtitleTrack } from '@/composables/usePlayerSubtitles'

const props = withDefaults(defineProps<{
  modelValue: boolean
  variant: 'desktop' | 'mobile'
  isLive: boolean
  levels: QLevel[]
  qCap: number
  levelIdx: number
  /** 直播线路地址列表 */
  lines: string[]
  rawUrl: string
  /** 各条线路的轻量测速结果（url -> {ok, ms, kbps}），没测过的线路取不到值 */
  lineQuality?: Record<string, { ok: boolean; ms: number; kbps: number }>
  /** 点播的全部线路（播放源）；多于 1 条时可在面板里切换 */
  vodLines?: { name: string }[]
  vodLineIdx?: number
  /** 这一集已下载到本地：作为一条额外的播放源显示在线路里 */
  hasLocal?: boolean
  /** 当前正在播本地文件 */
  useLocal?: boolean
  /** 自动选线开关：关掉后，当前线路失败时原地无限重试，不切线路/不退出 */
  autoSwitch: boolean
  subDelay: number
  subFontSize: number
  externalSubActive: boolean
  subLabel: string
  /** HLS 内嵌字幕轨道（多语言），只有 m3u8 源才可能有。
   *  必须给默认值：模板里读的是 subTracks.length，一旦调用方漏传
   *  就会在渲染期抛 TypeError 把整个面板打崩。 */
  subTracks?: SubtitleTrack[]
  /** 当前激活的内嵌轨道下标，-1 表示关闭 */
  subTrackIdx?: number
  scaleNames: string[]
  scaleMode: number
  introSkipSec: number
  outroSkipSec: number
  /** 当前这部剧是否有自己的片头片尾设置（false 表示在用全局默认） */
  skipOwn?: boolean
  /** 全局默认值，用于说明「当前用的是默认」 */
  globalIntroSkip?: number
  globalOutroSkip?: number
}>(), {
  subTracks: () => [],
  vodLines: () => [],
  vodLineIdx: 0,
  lineQuality: () => ({}),
  subTrackIdx: -1,
  skipOwn: false,
  globalIntroSkip: 0,
  globalOutroSkip: 0
})

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'choose-level', cap: number): void
  (e: 'switch-line', url: string): void
  (e: 'switch-vod-line', idx: number): void
  (e: 'switch-local'): void
  (e: 'update:autoSwitch', v: boolean): void
  (e: 'sub-file', ev: Event): void
  (e: 'sub-url'): void
  (e: 'remove-sub'): void
  (e: 'choose-sub-track', idx: number): void
  (e: 'sub-delay', ms: number): void
  (e: 'sub-size', px: number): void
  (e: 'scale', i: number): void
  (e: 'intro-skip', sec: number): void
  (e: 'outro-skip', sec: number): void
  (e: 'mark-skip', kind: 'intro' | 'outro'): void
  (e: 'skip-apply-all'): void
  (e: 'skip-reset'): void
}>()

// 跳过片头/片尾：滑条 0~300 秒，数字框不设上限（>300 时滑条停在最右）。
// 拖动过程中只更新本地显示，松手才提交，避免每动一格就发一次保存请求。
const skipDrag = ref<{ intro?: number; outro?: number }>({})
function skipVal(kind: 'intro' | 'outro'): number {
  return skipDrag.value[kind] ?? (kind === 'intro' ? props.introSkipSec : props.outroSkipSec)
}
function onSlide(kind: 'intro' | 'outro', e: Event) {
  skipDrag.value = { ...skipDrag.value, [kind]: Number((e.target as HTMLInputElement).value) }
}
function commitSkip(kind: 'intro' | 'outro', v: number) {
  const { [kind]: _drop, ...rest } = skipDrag.value
  skipDrag.value = rest
  if (kind === 'intro') emit('intro-skip', v)
  else emit('outro-skip', v)
}
function onSlideEnd(kind: 'intro' | 'outro', e: Event) {
  commitSkip(kind, Number((e.target as HTMLInputElement).value))
}
function onNum(kind: 'intro' | 'outro', e: Event) {
  const el = e.target as HTMLInputElement
  const n = Math.floor(Number(el.value))
  if (!isFinite(n) || n < 0 || el.value.trim() === '') {
    el.value = String(skipVal(kind)) // 非法输入：还原
    return
  }
  commitSkip(kind, n)
}
const SUB_DELAYS = [-500, 0, 500]
const SUB_SIZES = [16, 20, 26, 32]

// 模板里所有内嵌轨道相关的地方都走这里，保证永远不会是 undefined。
// withDefaults 已兜住「不传」，这里再兜住「显式传 null」。
const subTrackList = computed<SubtitleTrack[]>(() => props.subTracks || [])

// 线路测速徽标：没测过时只显示「线路 N」，测过且连通时附上延迟，连不上标红字。
function lineLabel(u: string, i: number): string {
  const q = props.lineQuality?.[u]
  if (!q) return `线路 ${i + 1}`
  if (!q.ok) return `线路 ${i + 1} · 超时`
  return `线路 ${i + 1} · ${q.ms}ms`
}
function lineBad(u: string): boolean {
  const q = props.lineQuality?.[u]
  return !!q && !q.ok
}

function close() {
  emit('update:modelValue', false)
}

function levelCap(lv: QLevel) {
  return lv.height > 0 ? lv.height : TOP
}

function delayLabel(d: number) {
  return d === 0 ? '同步' : (d > 0 ? '+' : '') + (d / 1000).toFixed(1) + 's'
}
</script>

<template>
  <!-- 桌面端：居中浮层。
       可见性必须由 modelValue 决定 —— 之前这里只判断 variant，
       父组件把 modelValue 置 false 后组件自身不接受，面板永远关不掉。 -->
  <div v-if="props.modelValue && props.variant === 'desktop'" class="q-panel" @click.stop @click.self="close">
    <div class="q-content">
      <div class="q-title">播放设置</div>
      <div class="q-section">画质</div>
      <div class="q-chips">
        <span class="chip" :class="{ active: props.qCap === AUTO }" @click="emit('choose-level', AUTO)">自动</span>
        <span class="chip" :class="{ active: props.qCap >= TOP }" @click="emit('choose-level', TOP)">原画</span>
        <span
          v-for="(lv, i) in props.levels"
          :key="i"
          class="chip"
          :class="{ active: props.qCap > 0 && props.qCap < TOP && props.levelIdx === i }"
          @click="emit('choose-level', levelCap(lv))"
        >{{ labelOfLevel(lv) }}</span>
      </div>
      <div v-if="!props.levels.length" class="q-hint">源只提供这一档清晰度。</div>

      <template v-if="!props.isLive && (props.vodLines.length > 1 || props.hasLocal)">
        <div class="q-section">线路（{{ props.vodLines.length + (props.hasLocal ? 1 : 0) }} 条）</div>
        <div class="q-chips">
          <span
            v-if="props.hasLocal"
            class="chip"
            :class="{ active: props.useLocal }"
            @click="emit('switch-local')"
          >本地</span>
          <span
            v-for="(l, i) in props.vodLines"
            :key="'vl' + i"
            class="chip"
            :class="{ active: i === props.vodLineIdx && !props.useLocal }"
            @click="emit('switch-vod-line', i)"
          >{{ l.name }}</span>
        </div>
      </template>

      <template v-if="props.isLive">
        <div class="q-section">线路</div>
        <label class="line-auto-row">
          <el-checkbox
            :model-value="props.autoSwitch"
            @update:model-value="emit('update:autoSwitch', $event as boolean)"
          />
          <span>自动选线（当前线路播放失败时自动切换到其它线路；关闭后原地无限重试这条线路）</span>
        </label>
        <div v-if="props.lines.length > 1" class="q-chips">
          <span
            v-for="(u, i) in props.lines"
            :key="'line' + i"
            class="chip"
            :class="{ active: u === props.rawUrl, 'chip-bad': lineBad(u) }"
            @click="emit('switch-line', u)"
          >{{ lineLabel(u, i) }}</span>
        </div>
      </template>

      <!-- 内嵌字幕轨道：只有 m3u8 源可能带多语言字幕。
           这段功能（usePlayerSubtitles 的 subtitles/switchSubtitle）之前
           完全没有 UI，代码里留了句 `void switchSubtitle // 保留给将来 UI 使用`，
           等于内嵌字幕永远用不上。 -->
      <!-- 跳过片头片尾按「这部剧」保存：不同剧的片头长度差很多，
           全局一套值套所有剧必然错位，所以明确标注作用范围，
           并给出「应用到所有剧」「恢复默认」两个出口。
           排位放在画质之后：这是最常改的一项，原来排在面板最底部，
           手机上（尤其 360x640）整块落在折叠线以下，用户以为没这功能。 -->
      <div class="q-section">跳过片头 / 片尾 · 本剧</div>
      <div class="skip-row">
        <span class="skip-label">片头</span>
        <div class="skip-ctl">
          <input
            type="range"
            class="skip-slider"
            min="0"
            max="300"
            step="1"
            :value="Math.min(300, skipVal('intro'))"
            @input="onSlide('intro', $event)"
            @change="onSlideEnd('intro', $event)"
          />
          <input
            type="number"
            class="skip-num"
            min="0"
            step="1"
            inputmode="numeric"
            :value="skipVal('intro')"
            title="秒，0 = 关；不设上限"
            @change="onNum('intro', $event)"
            @keydown.stop
          />
          <span class="skip-unit">秒</span>
        </div>
        <button type="button" class="seg-mark" @click="emit('mark-skip', 'intro')">标当前</button>
      </div>
      <div class="skip-row">
        <span class="skip-label">片尾</span>
        <div class="skip-ctl">
          <input
            type="range"
            class="skip-slider"
            min="0"
            max="300"
            step="1"
            :value="Math.min(300, skipVal('outro'))"
            @input="onSlide('outro', $event)"
            @change="onSlideEnd('outro', $event)"
          />
          <input
            type="number"
            class="skip-num"
            min="0"
            step="1"
            inputmode="numeric"
            :value="skipVal('outro')"
            title="秒，0 = 关；不设上限"
            @change="onNum('outro', $event)"
            @keydown.stop
          />
          <span class="skip-unit">秒</span>
        </div>
        <button type="button" class="seg-mark" @click="emit('mark-skip', 'outro')">标当前</button>
      </div>
      <div class="q-hint q-hint-skip">
        <template v-if="props.skipOwn">本剧已有单独设置，其他剧不受影响。</template>
        <template v-else>
          正在使用默认值（片头 {{ props.globalIntroSkip }}s / 片尾 {{ props.globalOutroSkip }}s），
          改动后只对本剧生效。
        </template>
        <span class="skip-actions">
          <span class="chip chip-xs" @click="emit('skip-apply-all')">应用到所有剧</span>
          <span v-if="props.skipOwn" class="chip chip-xs" @click="emit('skip-reset')">恢复默认</span>
        </span>
      </div>

      <template v-if="subTrackList.length">
        <div class="q-section">内嵌字幕</div>
        <div class="q-chips">
          <span
            class="chip"
            :class="{ active: props.subTrackIdx === -1 }"
            @click="emit('choose-sub-track', -1)"
          >关闭</span>
          <span
            v-for="(t, i) in subTrackList"
            :key="'st' + i"
            class="chip"
            :class="{ active: props.subTrackIdx === i }"
            @click="emit('choose-sub-track', i)"
          >{{ t.label || t.lang || '字幕 ' + (i + 1) }}</span>
        </div>
      </template>

      <div class="q-section">外挂字幕</div>
      <div class="q-chips">
        <label class="chip" style="cursor: pointer">本地字幕
          <input type="file" accept=".srt,.vtt,.ass,.ssa" style="display: none" @change="emit('sub-file', $event)" />
        </label>
        <span class="chip" @click="emit('sub-url')">网络字幕</span>
        <span v-if="props.externalSubActive" class="chip" @click="emit('remove-sub')">移除字幕</span>
        <span
          v-for="d in SUB_DELAYS"
          :key="'sd' + d"
          class="chip"
          :class="{ active: props.subDelay === d }"
          @click="emit('sub-delay', d)"
        >{{ delayLabel(d) }}</span>
        <span
          v-for="s in SUB_SIZES"
          :key="'sf' + s"
          class="chip"
          :class="{ active: props.subFontSize === s }"
          @click="emit('sub-size', s)"
        >{{ s }}px</span>
      </div>
      <div class="q-hint">{{ props.subLabel || '支持 SRT / VTT / ASS，文件仅在本机解析' }}</div>

      <div class="q-section">画面比例</div>
      <div class="q-chips">
        <span
          v-for="(n, i) in props.scaleNames"
          :key="'sc' + i"
          class="chip"
          :class="{ active: props.scaleMode === i }"
          @click="emit('scale', i)"
        >{{ n }}</span>
      </div>

      <div class="q-footer"><el-button size="small" @click="close">关闭</el-button></div>
    </div>
  </div>

  <!-- 移动端：底部弹出 sheet（同样受 modelValue 控制） -->
  <div v-else-if="props.modelValue" class="m-q-mask" @click.stop @click.self="close">
    <div class="m-q-sheet">
      <div class="m-q-handle"></div>
      <div class="m-q-title">播放设置</div>
      <div class="m-q-section">画质</div>
      <div class="m-q-chips">
        <span class="chip" :class="{ active: props.qCap === AUTO }" @click="emit('choose-level', AUTO)">自动</span>
        <span class="chip" :class="{ active: props.qCap >= TOP }" @click="emit('choose-level', TOP)">原画</span>
        <span
          v-for="(lv, i) in props.levels"
          :key="i"
          class="chip"
          :class="{ active: props.qCap > 0 && props.qCap < TOP && props.levelIdx === i }"
          @click="emit('choose-level', levelCap(lv))"
        >{{ labelOfLevel(lv) }}</span>
      </div>

      <template v-if="!props.isLive && (props.vodLines.length > 1 || props.hasLocal)">
        <div class="m-q-section">线路（{{ props.vodLines.length + (props.hasLocal ? 1 : 0) }} 条）</div>
        <div class="m-q-chips">
          <span
            v-if="props.hasLocal"
            class="chip"
            :class="{ active: props.useLocal }"
            @click="emit('switch-local')"
          >本地</span>
          <span
            v-for="(l, i) in props.vodLines"
            :key="'vl' + i"
            class="chip"
            :class="{ active: i === props.vodLineIdx && !props.useLocal }"
            @click="emit('switch-vod-line', i)"
          >{{ l.name }}</span>
        </div>
      </template>

      <template v-if="props.isLive">
        <div class="m-q-section">线路</div>
        <label class="line-auto-row">
          <el-checkbox
            :model-value="props.autoSwitch"
            @update:model-value="emit('update:autoSwitch', $event as boolean)"
          />
          <span>自动选线（当前线路播放失败时自动切换到其它线路；关闭后原地无限重试这条线路）</span>
        </label>
        <div v-if="props.lines.length > 1" class="m-q-chips">
          <span
            v-for="(u, i) in props.lines"
            :key="'line' + i"
            class="chip"
            :class="{ active: u === props.rawUrl, 'chip-bad': lineBad(u) }"
            @click="emit('switch-line', u)"
          >{{ lineLabel(u, i) }}</span>
        </div>
      </template>

      <div class="m-q-section">跳过片头 / 片尾 · 本剧</div>
      <div class="skip-row">
        <span class="skip-label">片头</span>
        <div class="skip-ctl">
          <input
            type="range"
            class="skip-slider"
            min="0"
            max="300"
            step="1"
            :value="Math.min(300, skipVal('intro'))"
            @input="onSlide('intro', $event)"
            @change="onSlideEnd('intro', $event)"
          />
          <input
            type="number"
            class="skip-num"
            min="0"
            step="1"
            inputmode="numeric"
            :value="skipVal('intro')"
            title="秒，0 = 关；不设上限"
            @change="onNum('intro', $event)"
            @keydown.stop
          />
          <span class="skip-unit">秒</span>
        </div>
        <button type="button" class="seg-mark" @click="emit('mark-skip', 'intro')">标当前</button>
      </div>
      <div class="skip-row">
        <span class="skip-label">片尾</span>
        <div class="skip-ctl">
          <input
            type="range"
            class="skip-slider"
            min="0"
            max="300"
            step="1"
            :value="Math.min(300, skipVal('outro'))"
            @input="onSlide('outro', $event)"
            @change="onSlideEnd('outro', $event)"
          />
          <input
            type="number"
            class="skip-num"
            min="0"
            step="1"
            inputmode="numeric"
            :value="skipVal('outro')"
            title="秒，0 = 关；不设上限"
            @change="onNum('outro', $event)"
            @keydown.stop
          />
          <span class="skip-unit">秒</span>
        </div>
        <button type="button" class="seg-mark" @click="emit('mark-skip', 'outro')">标当前</button>
      </div>
      <div class="q-hint q-hint-skip">
        <template v-if="props.skipOwn">本剧已有单独设置，其他剧不受影响。</template>
        <template v-else>
          正在使用默认值（片头 {{ props.globalIntroSkip }}s / 片尾 {{ props.globalOutroSkip }}s），
          改动后只对本剧生效。
        </template>
        <span class="skip-actions">
          <span class="chip chip-xs" @click="emit('skip-apply-all')">应用到所有剧</span>
          <span v-if="props.skipOwn" class="chip chip-xs" @click="emit('skip-reset')">恢复默认</span>
        </span>
      </div>

      <template v-if="subTrackList.length">
        <div class="m-q-section">内嵌字幕</div>
        <div class="m-q-chips">
          <span
            class="chip"
            :class="{ active: props.subTrackIdx === -1 }"
            @click="emit('choose-sub-track', -1)"
          >关闭</span>
          <span
            v-for="(t, i) in subTrackList"
            :key="'mst' + i"
            class="chip"
            :class="{ active: props.subTrackIdx === i }"
            @click="emit('choose-sub-track', i)"
          >{{ t.label || t.lang || '字幕 ' + (i + 1) }}</span>
        </div>
      </template>

      <div class="m-q-section">外挂字幕</div>
      <div class="m-q-chips">
        <label class="chip" style="cursor: pointer">本地字幕
          <input type="file" accept=".srt,.vtt,.ass,.ssa" style="display: none" @change="emit('sub-file', $event)" />
        </label>
        <span class="chip" @click="emit('sub-url')">网络字幕</span>
        <span v-if="props.externalSubActive" class="chip" @click="emit('remove-sub')">移除字幕</span>
        <span
          v-for="d in SUB_DELAYS"
          :key="'msd' + d"
          class="chip"
          :class="{ active: props.subDelay === d }"
          @click="emit('sub-delay', d)"
        >{{ delayLabel(d) }}</span>
        <span
          v-for="s in SUB_SIZES"
          :key="'msf' + s"
          class="chip"
          :class="{ active: props.subFontSize === s }"
          @click="emit('sub-size', s)"
        >{{ s }}px</span>
      </div>
      <div class="q-hint">{{ props.subLabel || '支持 SRT / VTT / ASS，文件仅在本机解析' }}</div>

      <div class="m-q-section">画面比例</div>
      <div class="m-q-chips">
        <span
          v-for="(n, i) in props.scaleNames"
          :key="'sc' + i"
          class="chip"
          :class="{ active: props.scaleMode === i }"
          @click="emit('scale', i)"
        >{{ n }}</span>
      </div>

      <div class="m-q-close">
        <el-button size="small" style="width: 100%" @click="close">关闭</el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ===== 桌面端浮层 ===== */
.q-panel {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
}
.q-content {
  background: var(--surface);
  border-radius: 16px;
  padding: 24px;
  max-width: 640px;
  width: 80%;
  max-height: 80vh;
  overflow-y: auto;
}
.q-title { font-size: 16px; font-weight: 600; margin-bottom: 6px; }
.q-section { font-size: 13px; color: var(--sub); margin: 16px 0 8px; }
.q-chips { display: flex; flex-wrap: wrap; gap: 10px; }
.q-hint { margin-top: 8px; color: var(--dim); font-size: 13px; }
/* 跳过区的说明文字 + 两个操作按钮要能同排也能折行，
   否则窄屏上按钮会被挤到下一行白白多占 30px 高度。
   不用 :has() —— 部分旧 WebView 不支持。 */
.q-hint-skip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 0;
}
.q-footer { margin-top: 20px; text-align: right; }

.chip {
  padding: 8px 16px;
  border-radius: 20px;
  background: var(--card);
  border: 1px solid transparent;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.15s;
}
.chip:hover { background: var(--card-hi); }
.chip.active {
  background: var(--live);
  color: #fff;
  font-weight: 600;
}
.chip-bad {
  color: var(--warn, #ffb4ab);
  border-color: var(--warn, #ffb4ab);
}
.line-auto-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--sub);
  cursor: pointer;
  margin-bottom: 10px;
}

/* ===== 跳过片头/片尾：分段控件 =====
   早先用「一堆小 chip 横排」的写法：6 个选项 + 标签在 390 宽的面板里
   需要 365px，而可用宽度只有 358px —— 一行本来就不够，只能把按钮压到
   25px 高才塞得下，结果又小又难点（手指约 45px 宽，25px 连一半都不到）。
   改成连体分段控件后，宽度由容器均分决定，高度可以放心做到 44px。 */
.skip-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.skip-label {
  flex: 0 0 auto;
  font-size: 13px;
  color: var(--dim);
}
/* 5 段均分：关 / 15 / 30 / 60 / 90 */
.seg {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  /* 外径 46 = 内容 44 + 上下各 1px 边框。
     这样段内可点高度正好 44（iOS HIG 最小值），而且与「标当前」外径齐平。
     若把外径写成 44，扣掉边框后段内只剩 42，点起来会略窄。 */
  box-sizing: border-box;
  height: 46px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
.seg-item {
  flex: 1 1 0;
  min-width: 0;
  box-sizing: border-box;
  /* 撑满 .seg 的内容区 = 44px 可点高度。
     注意不能写 min-height: 44px —— 会撑破 box-sizing 的父容器。 */
  height: 100%;
  padding: 0 4px;
  border: 0;
  background: transparent;
  color: var(--sub);
  font-size: 14px;
  font-family: inherit;
  cursor: pointer;
  /* 相邻段之间加细分隔线，替代 chip 之间的空隙 */
  border-left: 1px solid var(--border);
  transition: background 0.15s, color 0.15s;
  -webkit-tap-highlight-color: transparent;
}
.seg-item:first-child { border-left: 0; }
.seg-item:hover { background: var(--card-hi); }
.seg-item:active { background: var(--card-hi); }
.seg-item.active {
  background: var(--live);
  color: #fff;
  font-weight: 600;
}
.skip-ctl {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 46px;
}
.skip-slider { flex: 1 1 auto; min-width: 0; accent-color: var(--live); }
.skip-num {
  flex: 0 0 auto;
  width: 64px;
  box-sizing: border-box;
  height: 38px;
  padding: 0 6px;
  text-align: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--card);
  color: var(--txt);
  font-size: 14px;
  font-family: inherit;
}
.skip-unit { flex: 0 0 auto; font-size: 13px; color: var(--dim); }
/* 「标当前」独立成一个按钮，高度与分段条齐平，便于单点 */
.seg-mark {
  flex: 0 0 auto;
  box-sizing: border-box;
  /* 与 .seg 外径一致，视觉上齐平 */
  height: 46px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--txt);
  font-size: 14px;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.15s;
  -webkit-tap-highlight-color: transparent;
}
.seg-mark:hover { background: var(--card-hi); }
.seg-mark:active { background: var(--card-hi); }

/* 「应用到所有剧 / 恢复默认」跟在说明文字后面，不单独占一行 */
.skip-actions {
  display: inline-flex;
  gap: 8px;
  margin-left: 8px;
  vertical-align: middle;
}
/* 「应用到所有剧 / 恢复默认」：低频但有破坏性（恢复默认会清掉本剧设置），
   点击区同样不能太小 —— 定 40px 高，比主选项 44px 略收但仍在可点范围。
   原来是 25px，误触概率高。 */
.chip-xs {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: 0 14px;
  font-size: 13px;
  border-radius: 20px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--sub);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
  -webkit-tap-highlight-color: transparent;
}
.chip-xs:hover { background: var(--card-hi); color: var(--txt); }
.chip-xs:active { background: var(--card-hi); }

/* ===== 移动端 sheet ===== */
.m-q-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: flex-end;
  z-index: 100;
}
.m-q-sheet {
  width: 100%;
  background: var(--surface);
  border-radius: 16px 16px 0 0;
  padding: 20px 16px;
  max-height: 80vh;
  overflow-y: auto;
}
.m-q-handle {
  width: 36px;
  height: 4px;
  border-radius: 2px;
  background: var(--card-hi);
  margin: 0 auto 16px;
}
.m-q-title {
  font-size: 16px;
  font-weight: 600;
  margin-bottom: 16px;
  text-align: center;
}
.m-q-section {
  font-size: 13px;
  color: var(--sub);
  margin: 16px 0 8px;
}
.m-q-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.m-q-close {
  margin-top: 16px;
}

/* ===== 移动端分段控件微调 ===== */
/* 360 宽的手机面板内宽 328，5 段均分后每段约 43px。
   实测 14px 字号下「15秒」仍不裁切（scrollWidth 未超 clientWidth），
   所以字号统一保持 14px，只收横向留白和「标当前」的宽度，
   把省下的空间让给点击区域 —— 宁可少留边，也不要小字小按钮。 */
.m-q-sheet .skip-row {
  gap: 6px;
  margin-top: 6px;
}
.m-q-sheet .skip-label {
  font-size: 12px;
}
.m-q-sheet .seg-item {
  font-size: 14px;
  padding: 0 2px;
}
.m-q-sheet .seg-mark {
  padding: 0 10px;
  font-size: 14px;
}
.m-q-sheet .skip-actions {
  gap: 6px;
  margin-left: 4px;
}
.m-q-sheet .chip-xs {
  min-height: 38px;
  padding: 0 12px;
  font-size: 13px;
}
</style>
