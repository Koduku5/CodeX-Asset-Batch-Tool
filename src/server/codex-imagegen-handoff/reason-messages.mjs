

export const REASON_MESSAGES = Object.freeze({
  READY: '项目已具备交给 Codex 执行单项内置出图的基本状态',
  QUEUE_TERMINAL: '当前批次已无待处理资产；已完成项和已终止失败项不会自动重跑',
  GENERATION_LIMIT_REACHED: '当前批次已达到出图数量上限；重新保存批次配置后才能继续领取',
  QUEUE_CANCELLED: '当前队列已由用户取消；已生成图片和历史进度均已保留，重新建立队列后才能继续',
  CACHE_NOT_READY: '项目 Cache 尚未建立',
  QUEUE_NOT_BUILT: '项目出图队列尚未建立',
  QUEUE_EMPTY: '项目出图队列没有可检查的资产项',
  QUEUE_PREPARATION_REQUIRED: '旧版队列需要由任务 Supervisor 自动重新建立',
  QUEUE_MODE_UNSUPPORTED: '当前队列不是普通资产生成队列',
  PRESET_NOT_CONFIGURED: '内置提示词批次尚未确认',
  BATCH_NOT_ATTACHED: '当前队列尚未装填内置提示词批次',
  BATCH_OUT_OF_SYNC: '内置提示词预设与当前队列不一致',
  NO_SELECTED_ITEMS: '当前批次没有勾选任何队列资产类别',
  PROGRESS_NOT_READY: '当前队列的出图进度尚未建立',
  RECOVERY_REQUIRED: '项目存在未完成的状态事务，必须先按正式流程恢复',
  USER_PAUSED: '内置出图已由用户暂停；系统不会自动派发，继续任务后才会恢复',
  HANDOFF_PENDING: '正在等待 Codex 任务接管；超过接管窗口后系统会自动撤销旧派发并重试',
  PIPELINE_ACTIVE: '项目流水线当前已有活动任务',
  BUILTIN_ACTIVE: '项目当前已有内置出图任务',
  API_ACTIVE: '项目当前已有 API 出图任务',
  MULTIPLE_ACTIVE: '项目当前存在多个活动出图状态',
  ACTIVE_STATE_UNOWNED: '检测到无主的内置出图 claim；系统已停止自动重新派发，请由用户确认后继续'
});
