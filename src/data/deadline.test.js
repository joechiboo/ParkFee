import { describe, it, expect } from 'vitest'
import { formatDeadline } from './deadline.js'

describe('formatDeadline', () => {
  it('第一輪 12/11 帶 20:00', () => {
    expect(formatDeadline('2026-12-11')).toBe('2026-12-11 20:00 前')
  })
  it('沒列時刻的日期只顯示日期', () => {
    expect(formatDeadline('2026-12-25')).toBe('2026-12-25 前')
  })
  it('空值回空字串', () => {
    expect(formatDeadline('')).toBe('')
    expect(formatDeadline(null)).toBe('')
  })
})
