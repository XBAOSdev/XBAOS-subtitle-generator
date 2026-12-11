/** 简体中文文案（一期唯一语言） */

export default {
  app: {
    name: '小包听幕',
    shortName: '听幕',
  },

  nav: {
    /** 侧栏分组：导入与字幕工作台收在这一组下面 */
    caption: '字幕制作',
    home: '导入',
    /*
     * 这一页原来叫「预览与编辑」。改名不只是换词：它现在同时承担
     * 「看识别出来什么」「改字幕」「校对 / 翻译后回看」三件事，
     * 「预览与编辑」把它的重心说成了「预览」。统一叫「字幕工作台」。
     */
    editor: '字幕工作台',
    notes: '实时纪要',
    models: '模型',
    settings: '设置',
    about: '关于',
  },

  view: {
    home: '导入音频',
    editor: '字幕工作台',
    notes: '实时纪要',
    models: '模型管理',
    settings: '设置',
    about: '关于本软件',
  },

  status: {
    queued: '排队中',
    processing: '识别中',
    pending: '处理完成',
    reviewed: '已通过',
    edited: '已编辑',
    issue: '有问题',
    failed: '识别失败',
    unsupported: '格式不支持',
  },

  batch: {
    merge: '合并为一条时间轴',
    separate: '各自独立处理',
  },

  action: {
    import: '添加音频',
    start: '开始识别',
    cancel: '取消',
    confirm: '确定',
    close: '关闭',
    export: '导出字幕',
    exportCurrent: '导出当前',
    exportAll: '导出全部',
    retry: '重试',
    remove: '移除',
    delete: '删除',
    reset: '恢复默认',
    openFolder: '打开所在文件夹',
    preview: '预览',
    apply: '应用',
  },

  common: {
    total: '共 {n} 条',
    duration: '时长 {time}',
    issues: '{n} 条问题',
    unsupportedCount: '{n} 个格式不支持',
  },

  format: {
    supported: '支持',
    unsupported: '不支持',
    unsupportedReason: '原因见帮助',
  },
}
