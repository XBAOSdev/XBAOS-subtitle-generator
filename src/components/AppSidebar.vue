<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useUiStore, type ViewKey } from '@/stores/ui'
import { useProjectStore } from '@/stores/project'
import { useUpdateStore } from '@/stores/update'
import { useI18n } from '@/composables/useI18n'
import { appVersion } from '@/branding'
import Icon from '@/components/Icon.vue'

const ui = useUiStore()
const project = useProjectStore()
const update = useUpdateStore()
const { t } = useI18n()

interface NavItem {
  key: ViewKey
  icon: string
  label: string
  badge?: number
  /** 右下角的小标签。目前只有「实时纪要」用 */
  beta?: boolean
}

/**
 * 「字幕制作」下的两页。导入与工作台是同一条流程的前后两步，收进一组之后
 * 仍各自保留原来的名字与角标。
 */
const captionChildren = computed<NavItem[]>(() => [
  {
    key: 'home',
    icon: 'import',
    label: t('nav.home'),
    badge: project.pendingIntake.length || undefined,
  },
  {
    key: 'editor',
    icon: 'list',
    label: t('nav.editor'),
    // 报**全部项目**的子项目数：这一栏在界面最外层，说的是「整个软件里有多少条」
    badge: project.allFiles || undefined,
  },
])

/** 当前页是否落在这一组里。父行的强调态与收起态的判定都靠它 */
const captionActive = computed(() => captionChildren.value.some((item) => item.key === ui.currentView))

/** 展开态下父行是否铺开子项。不进设置，切回本组页面时自动打开 */
const groupOpen = ref(true)

/** 收起态点父行回到本组哪一页：最近停留的那一页 */
const lastCaptionView = ref<ViewKey>('editor')

watch(
  () => ui.currentView,
  (view) => {
    if (view !== 'home' && view !== 'editor') return
    lastCaptionView.value = view
    groupOpen.value = true
  },
)

/*
 * 收起态的悬浮子项。
 *
 * 侧栏 `overflow: hidden` 是收窄过程中挡住文字用的，浮层必须躲开它，所以走
 * `position: fixed`，坐标在打开时按父行的位置现算。父行与浮层之间留 8px，
 * 指针穿过去会先离开父行 —— 收起延迟到 160ms，指针能在浮层里接上。
 */
const groupEl = ref<HTMLElement | null>(null)
const flyoutOpen = ref(false)
const flyoutTop = ref(0)
const flyoutLeft = ref(60)
let hideTimer = 0

function openFlyout(): void {
  if (!ui.sidebarCollapsed) return
  const rect = groupEl.value?.getBoundingClientRect()
  if (rect) {
    flyoutTop.value = Math.round(rect.top)
    flyoutLeft.value = Math.round(rect.right + 8)
  }
  window.clearTimeout(hideTimer)
  flyoutOpen.value = true
}

function scheduleHideFlyout(): void {
  window.clearTimeout(hideTimer)
  hideTimer = window.setTimeout(() => {
    // 焦点还在里面（键盘 Tab 进来过）就不收，否则会把焦点元素藏掉
    if (groupEl.value?.contains(document.activeElement)) return
    flyoutOpen.value = false
  }, 160)
}

function onGroupFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as Node | null
  if (!next || !groupEl.value?.contains(next)) flyoutOpen.value = false
}

onBeforeUnmount(() => window.clearTimeout(hideTimer))

// 展开时浮层整个不渲染，状态一并复位，免得下次收起时带着上一轮的 is-open
watch(
  () => ui.sidebarCollapsed,
  (collapsed) => {
    if (!collapsed) flyoutOpen.value = false
  },
)

function onGroupClick(): void {
  if (!ui.sidebarCollapsed) {
    groupOpen.value = !groupOpen.value
    return
  }
  // 收起态看不到子项，点父行回到本组最近停留的那一页
  const target = captionChildren.value.find((item) => item.key === lastCaptionView.value)
  if (target) go(target)
}

/**
 * 其余入口。这一列**都常驻可点**。
 *
 * 曾经「字幕工作台」在没有可编辑文件时是灰的（`disabled`）。那条规则在
 * 「第一批识别完成、又拖入第二批」时变成了纯障碍：项目里明明有字幕可看，
 * 却因为此刻正在识别而进不去 —— 按钮拿识别状态当了门槛，而用户要的恰恰是
 * 「一边识别一边翻已完成的那些」。有内容就显示内容，没内容就显示空态，
 * 这在任何时刻都是成立的。
 */
const items = computed<NavItem[]>(() => [
  {
    /*
     * 实时纪要。beta 标签打在按钮右下角，收起侧栏时同样显示 ——
     * 收起后文字没了，这个小标签是唯一能说明「这一栏还是试验品」的东西。
     */
    key: 'notes',
    icon: 'mic',
    label: t('nav.notes'),
    beta: true,
  },
  { key: 'models', icon: 'cpu', label: t('nav.models') },
  { key: 'settings', icon: 'settings', label: t('nav.settings') },
  { key: 'about', icon: 'info', label: t('nav.about') },
])

function go(item: NavItem): void {
  ui.navigate(item.key)
  // 从收起态的浮层里点进来：先收起浮层，别让它在跳页后还挂在右边
  if (flyoutOpen.value) flyoutOpen.value = false
}

/**
 * 左下角提示条的唯一动作。
 *
 *   有新版本 → 打开更新详情弹窗
 *   查不到   → 再查一次；查到了就直接把弹窗打开，省一次点击
 */
async function onUpdateClick(): Promise<void> {
  // 已经在提示新版本：直接看详情，不必再跑一次请求。
  // 这里用 hasUpdate 而不是 `phase === 'update'` —— 后者会让 TS 把 phase 收窄，
  // 下面那句 await 之后的同类比较就会被判成「不可能成立」。
  if (update.hasUpdate) {
    ui.openDialog('update')
    return
  }
  await update.check()
  if (update.phase === 'update') ui.openDialog('update')
  else if (update.phase === 'latest') ui.notify('success', '已是最新版本', `当前 v${update.current}`)
}
</script>

<template>
  <nav class="sidebar" :class="{ 'is-collapsed': ui.sidebarCollapsed }" aria-label="主导航">
    <ul class="sidebar__list">
      <li
        ref="groupEl"
        class="sidebar__group"
        @mouseenter="openFlyout"
        @mouseleave="scheduleHideFlyout"
        @focusin="openFlyout"
        @focusout="onGroupFocusOut"
      >
        <button
          class="sidebar__item sidebar__item--group"
          type="button"
          :class="{ 'is-current': captionActive }"
          :aria-expanded="ui.sidebarCollapsed ? flyoutOpen : groupOpen"
          :title="ui.sidebarCollapsed ? t('nav.caption') : undefined"
          :data-badge="project.pendingIntake.length ? '1' : undefined"
          @click="onGroupClick"
        >
          <Icon name="type" :size="16" />
          <span class="sidebar__label">
            <span class="sidebar__label-text">{{ t('nav.caption') }}</span>
          </span>
          <Icon
            v-if="!ui.sidebarCollapsed"
            :name="groupOpen ? 'chevron-down' : 'chevron-right'"
            :size="12"
            class="sidebar__caret"
          />
        </button>

        <!--
          子项用 grid-template-rows 0fr → 1fr 过渡：它按内容真实高度收放，
          不用在 JS 里量 scrollHeight，也不会像 max-height 那样留一段空行程。
          `inert` 管住收起后的 Tab 与点击 —— 高度为 0 的元素仍然在 DOM 里。
        -->
        <div
          v-if="!ui.sidebarCollapsed"
          class="sidebar__subwrap"
          :class="{ 'is-open': groupOpen }"
          :inert="!groupOpen"
        >
          <ul class="sidebar__sub">
            <li v-for="child in captionChildren" :key="child.key">
              <button
                class="sidebar__item sidebar__item--sub"
                type="button"
                :class="{ 'is-active': ui.currentView === child.key }"
                :aria-current="ui.currentView === child.key ? 'page' : undefined"
                @click="go(child)"
              >
                <Icon :name="child.icon" :size="16" />
                <span class="sidebar__label">
                  <span class="sidebar__label-text">{{ child.label }}</span>
                </span>
                <span v-if="child.badge" class="sidebar__badge">{{ child.badge }}</span>
              </button>
            </li>
          </ul>
        </div>

        <!--
          收起态：父行右侧淡入的浮层。
          `position: fixed` 是为了躲开侧栏的 overflow: hidden（收窄时挡文字用的），
          坐标在打开时按父行位置现算。z-index 取 35：高于正文，低于辅助窗口的
          遮罩（40）与弹窗（60），弹窗打开时它不会浮到最上层。
        -->
        <ul
          v-if="ui.sidebarCollapsed"
          class="sidebar__flyout"
          :class="{ 'is-open': flyoutOpen }"
          :style="{ top: `${flyoutTop}px`, left: `${flyoutLeft}px` }"
          @mouseenter="openFlyout"
          @mouseleave="scheduleHideFlyout"
        >
          <li v-for="child in captionChildren" :key="child.key">
            <button
              class="sidebar__flyout-item"
              type="button"
              :class="{ 'is-active': ui.currentView === child.key }"
              :aria-current="ui.currentView === child.key ? 'page' : undefined"
              @click="go(child)"
            >
              <Icon :name="child.icon" :size="16" />
              <span class="sidebar__flyout-label">{{ child.label }}</span>
              <span v-if="child.badge" class="sidebar__flyout-badge">{{ child.badge }}</span>
            </button>
          </li>
        </ul>
      </li>

      <li v-for="item in items" :key="item.key">
        <button
          class="sidebar__item"
          type="button"
          :class="{ 'is-active': ui.currentView === item.key }"
          :aria-current="ui.currentView === item.key ? 'page' : undefined"
          :title="ui.sidebarCollapsed ? item.label : undefined"
          :data-badge="item.badge ? '1' : undefined"
          @click="go(item)"
        >
          <Icon :name="item.icon" :size="16" />
          <span class="sidebar__label">
            <span class="sidebar__label-text">{{ item.label }}</span>
            <!--
              beta 标签跟在文字右下角，底边与文字底边齐平。
              放进标签容器里而不是绝对定位在按钮上：侧栏收起时这一整块
              max-width 归零并淡出，标签跟着一起收掉，不用另写一套折叠样式。
            -->
            <span v-if="item.beta" class="sidebar__beta">beta</span>
          </span>
          <span v-if="item.badge" class="sidebar__badge">{{ item.badge }}</span>
        </button>
      </li>
    </ul>

    <div class="sidebar__foot">
      <!--
        更新提示。只在「有新版本」或「查不到」时出现 ——
        「已是最新」「还没查过」不该在侧边栏常驻占位置。
        收起后只留图标（那里放不下一行字）。
      -->
      <button
        v-if="update.hintLabel"
        class="sidebar__update"
        :class="{ 'is-error': update.phase === 'error' }"
        type="button"
        :title="update.phase === 'update' ? '查看这个版本更新了什么' : '点击重试'"
        @click="onUpdateClick"
      >
        <Icon :name="update.phase === 'update' ? 'download' : 'refresh'" :size="13" />
        <span class="sidebar__update-text">{{ update.hintLabel }}</span>
      </button>

      <div class="sidebar__meta">
        <!--
          收起 / 展开。放在版本号这一行：截图里用户圈的正是左下角那一带，
          而它也确实是「这一栏的开关」最该待的地方 —— 离栏本身近，离内容远。
        -->
        <button
          class="sidebar__collapse"
          type="button"
          :title="ui.sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
          :aria-label="ui.sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
          @click="ui.sidebarCollapsed = !ui.sidebarCollapsed"
        >
          <Icon :name="ui.sidebarCollapsed ? 'chevron-right' : 'chevron-left'" :size="13" />
        </button>

        <!-- 版本号：收起时淡出，位置让给开关本身 -->
        <span class="sidebar__version">v{{ appVersion }}</span>
      </div>
    </div>
  </nav>
</template>

<style scoped>
.sidebar {
  width: var(--sidebar-width);
  flex: none;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-surface);
  border-right: 1px solid var(--color-border);
  /*
   * 收起 / 展开走宽度过渡，配合下面各元素一起收 —— 单改宽度会看到文字先溢出、
   * 再被裁掉的错位感。`overflow: hidden` 是收窄过程中唯一能挡住文字的措施
   * （窄到 52px 时里面的 208px 宽的行本来就在外面）。
   */
  overflow: hidden;
  transition: width var(--dur-base) var(--ease-out);
}

.sidebar__list {
  flex: 1;
  padding: var(--space-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar__item {
  position: relative;
  width: 100%;
  height: 36px;
  display: flex;
  /* 单个图标时靠它居中；展开时标签 flex: 1 撑满，这条不起作用 */
  justify-content: center;
  align-items: center;
  gap: var(--space-3);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  text-align: left;
  transition: background var(--dur-fast) var(--ease-out),
    color var(--dur-fast) var(--ease-out),
    padding var(--dur-base) var(--ease-out),
    gap var(--dur-base) var(--ease-out);
}

.sidebar__item:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.sidebar__item.is-active {
  background: var(--color-accent-subtle);
  color: var(--color-accent-text);
}

.sidebar__label {
  flex: 1;
  min-width: 0;
  /* 收起时靠 max-width 归零收掉（width 从 auto 到 0 不可过渡），同时淡出 */
  max-width: 200px;
  display: flex;
  align-items: flex-end;
  gap: 4px;
  overflow: hidden;
  transition:
    max-width var(--dur-base) var(--ease-out),
    opacity var(--dur-fast) var(--ease-out);
}

/* 文字自己负责超长省略：标签容器改成 flex 之后，省略号必须落在这里 */
.sidebar__label-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__badge {
  flex: none;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-pill);
  background: var(--color-bg-subtle);
  color: var(--color-text-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  transition:
    width var(--dur-base) var(--ease-out),
    padding var(--dur-base) var(--ease-out),
    opacity var(--dur-fast) var(--ease-out);
}

/*
 * 收起态用一个 6px 圆点代替数字角标：位置放不下数字，但「这儿有东西」要留记号。
 * 单独用伪元素而不是改角标本身 —— 从「行内胶囊」跳到「图标右上角」不是位置过渡
 * 能表达的，换一个元素纯淡入反而干净。
 */
.sidebar__item[data-badge]::after {
  content: '';
  position: absolute;
  top: 6px;
  right: 8px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--color-text-tertiary);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-out);
  pointer-events: none;
}

.sidebar.is-collapsed .sidebar__item[data-badge]::after {
  opacity: 1;
}

.sidebar__item.is-active .sidebar__badge {
  background: var(--color-bg-surface);
  color: var(--color-accent-text);
}

/*
 * beta 小标签。
 *
 * 跟在「实时纪要」四个字的右下角，底边与文字底边齐平（`align-items: flex-end`
 * 对齐的是行盒底，中文形心比行盒底略高，所以再往下压 1px 才是视觉上的齐平）。
 * 字号压到 8px：它只承担一个「这是试验功能」的提示，不该和导航标签争视觉重量。
 *
 * 只展开时可见 —— 它就在标签容器内部，收起时容器 max-width 归零、整体淡出。
 */
.sidebar__beta {
  flex: none;
  margin-bottom: 1px;
  padding: 0 3px;
  border-radius: 3px;
  background: var(--color-accent-subtle);
  color: var(--color-accent-text);
  font-size: 8px;
  line-height: 12px;
  letter-spacing: 0.02em;
  pointer-events: none;
}

/* 底栏与上面的导航列表之间不画分割线：两者本来就在同一块面板里，
 * 一条横贯全宽的线只把「五个入口 + 开关」切成了两半，没有分区含义。 */
.sidebar__foot {
  flex: none;
  padding: var(--space-3) var(--space-4);
  transition: padding var(--dur-base) var(--ease-out);
}

/**
 * 更新提示条。
 *
 * 用 info 色系（本项目调色板里的中性灰蓝）而不是新造一个强调色 ——
 * 界面里唯一的彩色例外已经给了「AI 校对」，这里再插一个高饱和色会打乱整体。
 * 有真更新时用 primary 文字色加粗，靠字重而不是色相把注意力拉过来。
 */
.sidebar__update {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: 6px var(--space-2);
  border: 1px solid var(--color-info-border);
  border-radius: var(--radius-md);
  background: var(--color-info-subtle);
  color: var(--color-text-primary);
  font-size: 11px;
  font-weight: var(--weight-medium);
  text-align: left;
  transition: background var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    padding var(--dur-base) var(--ease-out);
}

.sidebar__update:hover {
  border-color: var(--color-info);
  background: var(--color-bg-raised);
}

/* 查不到更新是「没成功」，不是「有事要做」—— 降一档，别抢视线 */
.sidebar__update.is-error {
  border-color: var(--color-border);
  background: var(--color-bg-inset);
  color: var(--color-text-tertiary);
  font-weight: var(--weight-regular);
}

.sidebar__update.is-error:hover {
  border-color: var(--color-border-strong);
  color: var(--color-text-secondary);
}

.sidebar__update-text {
  min-width: 0;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition:
    max-width var(--dur-base) var(--ease-out),
    opacity var(--dur-fast) var(--ease-out);
}

.sidebar__version {
  /*
   * 光学对齐，不是几何对齐。
   *
   * `align-items: center` 居中的是**行盒**（16.5px），而 "v1.3.2" 里只有数字与
   * 一个小写 v —— 没有下伸部，墨迹全压在基线上方，墨迹中心天生比行盒中心低
   * 约 0.5px。旁边那个箭头是居中的 13px 图标，两者于是差半格：正常看不太出来，
   * 放大截图就很明显（用户就是这么发现的）。
   * 量过（4 倍图设备像素）：箭头墨迹中心 53.5，文字 55.5。
   * 补 -0.5px 让两者重合；别改成动字号或行高，那会牵动别的排版。
   */
  position: relative;
  /* 用 transform 而不是 top：top 会走布局、被吸附到整像素，-0.5 实际挪了 1px，
     反而从「低半格」变成「高半格」；transform 在合成阶段生效，留得住半像素。 */
  transform: translateY(-0.5px);
  white-space: nowrap;
  overflow: hidden;
  max-width: 140px;
  transition:
    max-width var(--dur-base) var(--ease-out),
    opacity var(--dur-fast) var(--ease-out);
}

.sidebar__meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.sidebar__collapse {
  flex: none;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  transition:
    background var(--dur-fast) var(--ease-out),
    color var(--dur-fast) var(--ease-out);
}

.sidebar__collapse:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

/* ---- 收起态：只留图标 ---- */
/*
 * 宽度压到只够放一个图标 + 两侧留白。标签、角标数字、版本号一起收掉，
 * 这一块就只剩「一列能点的图标」—— 要认是哪一个，靠 hover 的 title。
 *
 * 全部用 max-width / opacity / padding 过渡，不用 `display: none` ——
 * 后者是瞬时切换，宽度动画走到一半时会看到文字先凭空消失。
 */
.sidebar.is-collapsed {
  width: 52px;
}

.sidebar.is-collapsed .sidebar__item {
  padding: 0;
  gap: 0;
}

.sidebar.is-collapsed .sidebar__label {
  max-width: 0;
  opacity: 0;
}

.sidebar.is-collapsed .sidebar__badge {
  min-width: 0;
  width: 0;
  height: 0;
  padding: 0;
  opacity: 0;
  overflow: hidden;
  font-size: 0;
}

.sidebar.is-collapsed .sidebar__update-text,
.sidebar.is-collapsed .sidebar__version {
  max-width: 0;
  opacity: 0;
}

/*
 * 收起后按钮里只剩图标，文字是「max-width 归零」而不是移除 ——
 * 它仍占掉一个 gap，于是 justify-content: center 居中的是「图标 + 间隙」这一坨，
 * 图标本身偏左半个 gap。gap 必须同时归零，图标才落在 52px 栏的正中。
 */
.sidebar.is-collapsed .sidebar__update {
  gap: 0;
  padding: 6px 0;
}

.sidebar.is-collapsed .sidebar__foot {
  padding: var(--space-3) var(--space-2);
}

/*
 * 收起后这一行只剩开关本身（版本号 max-width 归零、不可见）。
 * 必须居中：`.sidebar__meta` 是 flex 行，默认从左排 —— 22px 的按钮落在
 * 52px 栏里会偏左 7px，和上面那列居中的导航图标对不上，看着像没对齐的意外。
 * gap 同时归零：零宽度的版本号仍会占掉一个间隙，居中的是「按钮 + 间隙」这一坨。
 */
.sidebar.is-collapsed .sidebar__meta {
  gap: 0;
  justify-content: center;
}

/* -------------------------------------------------------------- 分组与子项 */

.sidebar__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar__item--group {
  height: 36px;
}

/*
 * 组内有当前页时，父行只提一档文字色。
 * 选中底留给子项：两行同时铺底色，看着像两个入口都被选中了。
 */
.sidebar__item.is-current {
  color: var(--color-text-primary);
}

.sidebar__caret {
  flex: none;
  color: var(--color-text-tertiary);
}

/*
 * 子项的收放。
 *
 * `grid-template-rows: 0fr → 1fr` 按内容真实高度过渡，不用在 JS 里量
 * scrollHeight，也不会像 max-height 那样在动画末尾空走一段。内层必须
 * `min-height: 0` 与 `overflow: hidden`，否则 0fr 时仍被内容撑开。
 */
.sidebar__subwrap {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows var(--dur-base) var(--ease-out),
    opacity var(--dur-base) var(--ease-out);
}

.sidebar__subwrap.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
}

/* 子项缩进一档，左侧一条竖线表示从属 */
.sidebar__sub {
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-left: var(--space-4);
  padding-left: var(--space-2);
  border-left: 1px solid var(--color-border);
}

.sidebar__item--sub {
  height: 32px;
  padding: 0 var(--space-2);
  gap: var(--space-2);
  font-weight: var(--weight-regular);
}

/*
 * 收起态浮层。
 * 固定定位，坐标由打开时的父行位置算出；`visibility` 而不是 `display`，
 * 这样淡入淡出有过渡，隐藏时也不会留在 Tab 序列里。
 */
.sidebar__flyout {
  position: fixed;
  z-index: 35;
  min-width: 176px;
  margin: 0;
  padding: var(--space-1);
  display: flex;
  flex-direction: column;
  gap: 1px;
  border-radius: var(--radius-md);
  background: var(--color-bg-raised);
  box-shadow: var(--shadow-md), inset 0 0 0 1px var(--color-border);
  opacity: 0;
  visibility: hidden;
  transform: translateX(-4px);
  pointer-events: none;
  transition:
    opacity var(--dur-fast) var(--ease-out),
    transform var(--dur-fast) var(--ease-out),
    visibility var(--dur-fast) var(--ease-out);
}

.sidebar__flyout.is-open {
  opacity: 1;
  visibility: visible;
  transform: none;
  pointer-events: auto;
}

.sidebar__flyout-item {
  width: 100%;
  height: 32px;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  text-align: left;
  white-space: nowrap;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}

.sidebar__flyout-item:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.sidebar__flyout-item.is-active {
  background: var(--color-accent-subtle);
  color: var(--color-accent-text);
}

.sidebar__flyout-label {
  flex: 1;
}

.sidebar__flyout-badge {
  flex: none;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-pill);
  background: var(--color-bg-subtle);
  color: var(--color-text-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

</style>
