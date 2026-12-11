<script setup lang="ts">
import { useSettingsStore } from '@/stores/settings'
import { useUpdateStore } from '@/stores/update'
import { useUiStore } from '@/stores/ui'
import { branding, appVersion } from '@/branding'
import Icon from '@/components/Icon.vue'

const settings = useSettingsStore()
const update = useUpdateStore()
const ui = useUiStore()

/** 手动检查。查到新版本直接把详情弹窗打开，省一次点击 */
async function checkNow(): Promise<void> {
  await update.check()
  if (update.phase === 'update') ui.openDialog('update')
}

async function openSite(): Promise<void> {
  const ok = await update.openTarget()
  if (!ok) ui.notify('error', '无法打开官网', `请手动访问 ${update.targetUrl}`)
}

/** 打开随包的许可原文目录。副本本来就在，只是没人会去安装目录里翻 */
async function openLicenses(): Promise<void> {
  const api = window.xbaos?.app
  if (!api?.openLicenses) {
    ui.notify('info', '浏览器预览无法打开许可目录', '请在桌面应用中使用')
    return
  }
  try {
    const res = await api.openLicenses()
    if (!res.ok && res.message) ui.notify('error', '无法打开许可目录', res.message)
  } catch (err) {
    ui.notify('error', '无法打开许可目录', err instanceof Error ? err.message : String(err))
  }
}

/** 协议入口。正文在 `src/legal`，这里只负责「看哪一份」 */
const LEGAL_ENTRIES = [
  {
    doc: 'terms' as const,
    name: '用户协议',
    desc: '软件授权范围、用户内容归属、识别结果性质、免责与责任限制',
  },
  {
    doc: 'privacy' as const,
    name: '隐私政策',
    desc: '会联网的功能逐项说明、本机保存的数据、剪贴板中继的边界',
  },
]

function openLegal(doc: 'terms' | 'privacy'): void {
  ui.openDialog('legal', { doc })
}

const LIBS = [
  { name: 'Electron', license: 'MIT License' },
  { name: 'Chromium', license: 'BSD 3-Clause License' },
  { name: 'Node.js', license: 'MIT License' },
  { name: 'Vue.js', license: 'MIT License' },
  { name: 'Pinia', license: 'MIT License' },
  { name: 'whisper.cpp', license: 'MIT License' },
  { name: 'ggml（whisper.cpp 的张量后端）', license: 'MIT License' },
  { name: 'sherpa-onnx', license: 'Apache License 2.0' },
  { name: 'ONNX Runtime', license: 'MIT License' },
  { name: 'kaldi-native-fbank / kaldifst / kaldi-decoder', license: 'Apache License 2.0' },
  { name: 'OpenFst / simple-sentencepiece', license: 'Apache License 2.0' },
  // fastcluster 是 BSD 两条款，**明文要求二进制分发时在文档里带上署名**，
  // 所以它必须出现在这里，不能只躺在 licenses 文件夹里
  { name: 'hclust-cpp / fastcluster（说话人聚类）', license: 'BSD 2-Clause License' },
  { name: 'Eigen', license: 'Mozilla Public License 2.0' },
  { name: 'kissfft', license: 'BSD 3-Clause License' },
  { name: 'utf8proc / nlohmann/json', license: 'MIT License' },
  { name: 'dr_libs（WAV / MP3 / FLAC 解码）', license: 'MIT-0 或 Public Domain' },
  { name: 'stb_vorbis（OGG Vorbis 解码）', license: 'MIT-0 或 Public Domain' },
  { name: 'libopus / libogg', license: 'BSD 3-Clause License' },
  { name: 'FFmpeg（non-proprietary 构建）', license: 'LGPL-2.1-or-later' },
  { name: 'Vulkan-Headers', license: 'Apache License 2.0' },
  // 随包分发的两个声纹模型。它们不是代码而是模型权重，但确实在安装包里，
  // 与「用户自行获取的识别模型」不是一回事，必须单独列出来。
  { name: 'pyannote 声纹切分模型', license: 'MIT License' },
  { name: '3D-Speaker CAM++ 声纹模型', license: 'Apache License 2.0' },
  // 断句词表的数据来源。不是代码组件，但词条随产物分发，按 MIT 的要求署名
  { name: 'jieba 分词词典（断句词表）', license: 'MIT License' },
  // 两个查表文件。同上：不是代码组件，但字表来自第三方，按许可署名
  { name: 'OpenCC 繁简字表（TSCharacters）', license: 'Apache License 2.0' },
  { name: 'Unihan / pinyin-data 拼音表', license: 'MIT License / Unicode License v3' },
  { name: '思源黑体（内嵌 Noto Sans SC 子集）', license: 'SIL Open Font License 1.1' },
  // 以下三个是识别模型，**不随安装包分发**，由使用者自行获取。列在这里是因为
  // 它们的许可各不相同，用户下载时用得上；权利归各自发布者，不在本软件范围内。
  { name: 'OpenAI Whisper 模型权重（自行获取）', license: 'MIT License' },
  { name: 'BELLE 中文微调模型权重（自行获取）', license: 'Apache License 2.0' },
  { name: 'SenseVoice-Small 模型权重（自行获取）', license: 'FunASR Model License 1.1' },
]
</script>

<template>
  <div class="view">
    <div class="view__body">
      <div class="view__body-inner">
        <section class="hero">
          <span class="hero__mark" aria-hidden="true">
            <!-- 品牌图标缩微版：五柱黄金分割双色 + 三色字幕条，全部直角 -->
            <svg viewBox="0 0 20 20" width="26" height="26">
              <rect x="1.2" y="9" width="2.4" height="2.3" fill="#F2EADB" />
              <rect x="1.2" y="11.3" width="2.4" height="3.7" fill="#4A7BA6" />
              <rect x="5" y="6" width="2.4" height="3.4" fill="#C08A5F" />
              <rect x="5" y="9.4" width="2.4" height="5.6" fill="#4A7BA6" />
              <rect x="8.8" y="3.8" width="2.4" height="4.2" fill="#F2EADB" />
              <rect x="8.8" y="8" width="2.4" height="7" fill="#4A7BA6" />
              <rect x="12.6" y="7" width="2.4" height="3.1" fill="#C08A5F" />
              <rect x="12.6" y="10.1" width="2.4" height="4.9" fill="#4A7BA6" />
              <rect x="16.4" y="10" width="2.4" height="1.9" fill="#F2EADB" />
              <rect x="16.4" y="11.9" width="2.4" height="3.1" fill="#4A7BA6" />
              <rect x="1.2" y="17.2" width="9.9" height="1.6" fill="#4A7BA6" />
              <rect x="11.9" y="17.2" width="3.8" height="1.6" fill="#F2EADB" />
              <rect x="16.5" y="17.2" width="2.3" height="1.6" fill="#C08A5F" />
            </svg>
          </span>

          <div class="hero__text">
            <h2 class="hero__name">{{ branding.productName }}</h2>
            <p class="hero__version mono">版本 {{ appVersion }}</p>
          </div>

          <dl class="hero__meta">
            <div>
              <dt>开发者</dt>
              <dd>{{ branding.developer }}</dd>
            </div>
            <div>
              <dt>官网</dt>
              <dd>
                <a
                  :href="branding.website"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="hero__link"
                >
                  {{ branding.websiteLabel }}
                  <Icon name="external" :size="12" />
                </a>
              </dd>
            </div>
            <div>
              <dt>主站</dt>
              <dd>
                <a
                  :href="branding.mainSite"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="hero__link"
                >
                  {{ branding.mainSiteLabel }}
                  <Icon name="external" :size="12" />
                </a>
              </dd>
            </div>
          </dl>

          <p class="hero__tagline">
            把音频转成字幕的 Windows 桌面工具，可通过两套识别引擎运行
            Whisper 系列（含中文微调的 Belle）与 SenseVoice 等模型。
          </p>
        </section>

        <section class="block">
          <div class="block__head">
            <Icon name="download" :size="14" />
            <span class="block__title">软件更新</span>
          </div>
          <div class="block__body">
            <dl class="upd">
              <div class="upd__row">
                <dt>当前版本</dt>
                <dd class="mono">v{{ update.current }}</dd>
              </div>
              <div class="upd__row">
                <dt>最新版本</dt>
                <dd class="mono">{{ update.latest ? `v${update.latest}` : '—' }}</dd>
              </div>
              <div class="upd__row">
                <dt>状态</dt>
                <dd
                  :class="{
                    'upd__state--ok': update.phase === 'latest',
                    'upd__state--new': update.phase === 'update',
                    'upd__state--bad': update.phase === 'error',
                  }"
                >
                  {{ update.statusLabel }}
                </dd>
              </div>
            </dl>

            <div class="upd__actions">
              <button
                class="btn btn--sm"
                type="button"
                :disabled="update.phase === 'checking'"
                @click="checkNow"
              >
                <Icon name="refresh" :size="13" />
                <span>{{ update.phase === 'checking' ? '正在检查' : '检查更新' }}</span>
              </button>
              <button
                v-if="update.phase === 'update'"
                class="btn btn--sm"
                type="button"
                @click="openSite"
              >
                <Icon name="external" :size="13" />
                <span>前往官网更新</span>
              </button>
              <span class="spacer" />
              <label class="switch">
                <input v-model="settings.checkUpdateOnStart" type="checkbox" />
                <span class="switch__track"></span>
                <span class="upd__switch-label">启动时自动检查</span>
              </label>
            </div>

            <p class="upd__note">
              检查更新只读取一份版本清单（<span class="mono">{{ branding.updateSiteLabel }}</span
              >），不会上传任何数据。
            </p>
          </div>
        </section>

        <section class="block">
          <div class="block__head">
            <Icon name="shield" :size="14" />
            <span class="block__title">许可与合规声明</span>
          </div>
          <div class="block__body">
            <ul class="licenses">
              <li v-for="item in LIBS" :key="item.name" class="licenses__row">
                <span class="licenses__name">{{ item.name }}</span>
                <span class="licenses__license mono">{{ item.license }}</span>
              </li>
            </ul>

            <p class="licenses__note">
              不含需付费授权的组件，自带解码器只覆盖可自由分发的开源实现
              （WAV、AIFF、MP3、FLAC、OGG Vorbis、Opus）。
              M4A、MP4、MOV、MKV 等容器里的音轨由 Windows 自带的解码器完成，
              本软件不含这些编码的实现代码，视频轨也不解码；
              WMA、AMR、DTS 尚未支持，请先转换为上列任一格式。
            </p>

            <button class="btn btn--sm licenses__open" type="button" @click="openLicenses">
              <Icon name="folder-open" :size="13" />
              <span>查看许可原文</span>
            </button>
          </div>
        </section>

        <section class="block">
          <div class="block__head">
            <Icon name="info" :size="14" />
            <span class="block__title">隐私说明</span>
          </div>
          <div class="block__body">
            <ul class="privacy">
              <li>解码、识别、编辑、导出均在本机完成，音频与字幕不上传。</li>
              <li>
                联网仅两处：<strong>检查更新</strong>（读取
                <span class="mono">{{ branding.updateSiteLabel }}</span> 的版本清单，可在设置中关闭）与
                <strong>下载模型</strong>（访问模型仓库）。关闭自动检查、模型就位后，可完全离线使用。
              </li>
              <li>不收集使用数据，不含统计与埋点组件。</li>
              <li>AI 校对与翻译经剪贴板中继：由用户粘贴至所选在线服务，本软件不接收、不存储。</li>
            </ul>
          </div>
        </section>

        <section class="block">
          <div class="block__head">
            <Icon name="book" :size="14" />
            <span class="block__title">协议与政策</span>
          </div>
          <div class="block__body">
            <div class="legal-grid">
              <button
                v-for="item in LEGAL_ENTRIES"
                :key="item.doc"
                class="legal-card"
                type="button"
                :data-legal="item.doc"
                @click="openLegal(item.doc)"
              >
                <span class="legal-card__head">
                  <span class="legal-card__name">{{ item.name }}</span>
                  <Icon name="chevron-right" :size="13" class="legal-card__arrow" />
                </span>
                <span class="legal-card__desc">{{ item.desc }}</span>
              </button>
            </div>
          </div>
        </section>

        <p class="copyright">{{ branding.copyright }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-5);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-bg-surface);
}

/* 一句话定位：占满整行并压一条分隔线，上面是身份、下面是它能做什么 */
.hero__tagline {
  flex: 0 0 100%;
  margin-top: var(--space-1);
  padding-top: var(--space-4);
  border-top: 1px solid var(--color-border);
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
  line-height: var(--line-base);
}

.hero__mark {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  flex: none;
  border-radius: var(--radius-lg);
  /* 品牌深灰底：固定色，保证米白/陶土块在深浅两套主题下都清晰 */
  background: #2e3236;
}

.hero__text {
  flex: 1;
  min-width: 0;
}

.hero__name {
  font-size: var(--font-size-lg);
  font-weight: var(--weight-semibold);
}

.hero__version {
  margin-top: 2px;
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary);
}

.hero__meta {
  display: flex;
  gap: var(--space-8);
}

.hero__meta dt {
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.hero__meta dd {
  margin: 2px 0 0;
  font-size: var(--font-size-sm);
}

.hero__link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

/* ---- 软件更新 ---- */

.upd {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.upd__row {
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  padding: 4px var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
}

.upd__row:nth-child(odd) {
  background: var(--color-bg-inset);
}

.upd__row dt {
  width: 64px;
  flex: none;
  color: var(--color-text-tertiary);
}

.upd__row dd {
  margin: 0;
  min-width: 0;
  color: var(--color-text-secondary);
}

.upd__state--ok {
  color: var(--color-success);
}

.upd__state--new {
  color: var(--color-text-primary);
  font-weight: var(--weight-medium);
}

.upd__state--bad {
  color: var(--color-warning);
}

.upd__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
}

.upd__switch-label {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.upd__note {
  margin-top: var(--space-3);
  font-size: var(--font-size-xs);
  line-height: var(--line-loose);
  color: var(--color-text-tertiary);
}

.licenses {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--space-1) var(--space-6);
}.licenses__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: 5px var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
}

/*
 * 斑马纹要按「行」算，不能按「项」算。
 * 两列网格是行优先填充的 —— nth-child(odd) 命中的永远是**左列**，
 * 于是左列整片有底色、右列整片裸着，两列看起来不像同一张表。
 * 每一项占一个格子，一行两格，所以隔一行等价于每四项取前两项。
 */
.licenses__row:nth-child(4n + 1),
.licenses__row:nth-child(4n + 2) {
  background: var(--color-bg-inset);
}

.licenses__name {
  color: var(--color-text-secondary);
}

.licenses__license {
  flex: none;
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.licenses__note {
  margin-top: var(--space-4);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-warning-subtle);
  font-size: var(--font-size-xs);
  line-height: var(--line-loose);
  color: var(--color-text-secondary);
}

.licenses__open {
  margin-top: var(--space-3);
}

.privacy {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  line-height: var(--line-loose);
  color: var(--color-text-secondary);
}

.privacy li {
  padding-left: var(--space-4);
  position: relative;
}

.privacy li::before {
  content: '';
  position: absolute;
  left: 4px;
  top: 8px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--color-accent);
}

.privacy strong {
  font-weight: var(--weight-semibold);
  color: var(--color-text-primary);
}

/* ---- 协议与政策入口 ---- */

.legal-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--space-3);
}

.legal-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface);
  text-align: left;
  transition: border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.legal-card:hover {
  border-color: var(--color-accent-border);
  background: var(--color-bg-raised);
}

.legal-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.legal-card__name {
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-primary);
}

.legal-card__arrow {
  flex: none;
  color: var(--color-text-tertiary);
  transition: transform var(--dur-fast) var(--ease-out);
}

.legal-card:hover .legal-card__arrow {
  transform: translateX(2px);
  color: var(--color-text-secondary);
}

.legal-card__desc {
  font-size: 11px;
  line-height: var(--line-base);
  color: var(--color-text-tertiary);
}

.copyright {
  text-align: center;
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary);
  padding: var(--space-2) 0 var(--space-4);
}
</style>
