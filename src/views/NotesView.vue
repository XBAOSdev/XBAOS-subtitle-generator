<script setup lang="ts">
/**
 * 实时纪要的落地页。
 *
 * 这里只是一个壳：列表与工作台是同一个侧栏入口下的两种状态，由
 * `meeting.activeId` 决定显示哪一个。进工作台必须先离开列表，退出工作台
 * 又回到列表 —— 结构上就只可能有一个纪要项目在前端进程里（方案 7.1）。
 */
import { onActivated, onMounted } from 'vue'
import { useMeetingStore } from '@/stores/meeting'
import NoteList from '@/components/note/NoteList.vue'
import NoteWorkbench from '@/components/note/NoteWorkbench.vue'

const meeting = useMeetingStore()
let loaded = false

function ensure(): void {
  if (loaded) return
  loaded = true
  void meeting.refresh()
}

onMounted(ensure)
onActivated(ensure)
</script>

<template>
  <div class="notesview">
    <Transition name="noteswap" mode="out-in">
      <NoteWorkbench v-if="meeting.activeId" key="work" />
      <NoteList v-else key="list" />
    </Transition>
  </div>
</template>

<style scoped>
.notesview {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/*
 * 换页只动 opacity 与 6px 平移。列表与工作台都是整屏内容，
 * 大位移会让人以为跳到了别的页面。
 */
.noteswap-enter-active,
.noteswap-leave-active {
  transition: opacity 180ms var(--ease-out), transform 180ms var(--ease-out);
}

.noteswap-enter-from {
  opacity: 0;
  transform: translateX(6px);
}

.noteswap-leave-to {
  opacity: 0;
  transform: translateX(-6px);
}
</style>
