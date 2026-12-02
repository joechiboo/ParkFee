import { describe, it, expect } from 'vitest'
import { windowClosedMessage } from './registerWindow.js'

// 台北時間 → epoch ms
const at = (s) => Date.parse(`${s}+08:00`)

describe('windowClosedMessage（前端登記時窗）', () => {
  it('期間內＝開放', () => {
    expect(windowClosedMessage('登記', at('2026-11-15T00:00:00'))).toBeNull()
    expect(windowClosedMessage('登記', at('2026-11-30T23:59:59'))).toBeNull()
  })
  it('12/1 00:00 起＝截止，訊息帶標籤與截止日', () => {
    expect(windowClosedMessage('志願排序', at('2026-12-01T00:00:00'))).toBe('志願排序已於 2026/11/30 截止，如需協助請洽管理中心')
  })
  it('開放前＝尚未開放', () => {
    expect(windowClosedMessage('登記', at('2026-11-14T23:59:59'))).toMatch('尚未開放')
  })
})
