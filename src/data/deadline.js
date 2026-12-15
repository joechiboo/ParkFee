// 繳費截止日的顯示文字（住戶頁用）。資料庫的簽約期限只存日期；截止「時刻」另列在這裡。
// 第一輪 12/11 晚上 8 點截止（經理 2026-11-27）；公告 PDF 的同一時刻在 scripts/build-result-notice.mjs（--deadline-time）。
// 第二輪 12/26（2026-12-15 由 12/25 改）時刻未定 → 不列，只顯示日期。

export const DEADLINE_TIMES = {
  '2026-12-11': '20:00',
}

// '2026-12-11' → '2026-12-11 20:00 前'；沒有時刻的日期 → '2026-12-11 前'；空值 → ''。
export function formatDeadline(date) {
  if (!date) return ''
  const t = DEADLINE_TIMES[date]
  return t ? `${date} ${t} 前` : `${date} 前`
}
