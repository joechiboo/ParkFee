// 維護頁匯入社區幫繳費檔用的解析：匯出檔每格包 ="…"、合併帳單備註含逗號、繳費方式各種寫法都算已繳。
import { describe, it, expect } from 'vitest'
import { paidHouseholdsFrom, parseExportText, roundCategory } from './shequbang.js'

const header = '"=""帳單編號""","=""總金額""","=""住戶地址""","=""收費類別""","=""帳單備註""","=""繳費狀態"""'
const line = (no, addr, cat, note, st) => `"=""${no}""",1200,"=""${addr}""","=""${cat}""","=""${note}""","=""${st}"""`

describe('parseExportText＋paidHouseholdsFrom — 社區幫帳單列表匯出', () => {
  const text = [
    header,
    line('p1', 'H3-297-6樓', '2027年機車清潔費第一輪', '2026/12/02信用卡繳費4573元[合併帳單p0, p1]', '信用卡'),
    line('p2', 'H8-289-14樓', '2027年機車清潔費第一輪', '2026/12/01轉帳繳費1200元', '虛擬帳號'),
    line('p3', 'S9-32-1樓', '2027年機車清潔費第一輪', '', '未繳費'),
    line('p4', 'A1-375-2樓', '2027年機車清潔費第二輪', '', '溢繳沖銷'),
  ].join('\r\n')

  it('剝掉 ="…"、備註裡的逗號不會把欄位錯開', () => {
    const rows = parseExportText(text)
    expect(rows).toHaveLength(4)
    expect(rows[0].繳費狀態).toBe('信用卡')
    expect(rows[0].住戶地址).toBe('H3-297-6樓')
  })

  it('第一輪只看第一輪帳單；繳費方式任一種都算已繳', () => {
    const r = paidHouseholdsFrom(parseExportText(text), { category: roundCategory(1) })
    expect(r.帳單數).toBe(3)
    expect(r.已繳戶號).toEqual(['H3-6', 'H8-14'])
    expect(r.未繳戶號).toEqual(['S9-1'])
  })

  it('第二輪只看第二輪帳單（溢繳沖銷也算已繳）', () => {
    const r = paidHouseholdsFrom(parseExportText(text), { category: roundCategory(2) })
    expect(r.帳單數).toBe(1)
    expect(r.已繳戶號).toEqual(['A1-2'])
  })
})
