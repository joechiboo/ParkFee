import { describe, it, expect } from 'vitest'
import { deflateRawSync } from 'node:zlib'
import { parseSignDate, matchSignRows } from './sign-import.js'
import { readXlsxRows } from './xlsx-read.js'

describe('parseSignDate（簽約日期儲存格）', () => {
  it('各種寫法 → YYYY-MM-DD', () => {
    expect(parseSignDate('2026/12/3')).toBe('2026-12-03')
    expect(parseSignDate('2026-12-03')).toBe('2026-12-03')
    expect(parseSignDate('2026.12.3')).toBe('2026-12-03')
    expect(parseSignDate('2026/12/3 14:30')).toBe('2026-12-03')
    expect(parseSignDate('115/12/3')).toBe('2026-12-03')
    expect(parseSignDate('12/3', 2026)).toBe('2026-12-03')
    expect(parseSignDate('12月3日', 2026)).toBe('2026-12-03')
    expect(parseSignDate('2026年12月3日')).toBe('2026-12-03')
  })
  it('Excel 日期序號', () => {
    expect(parseSignDate('46359')).toBe('2026-12-03')
    expect(parseSignDate('46359.5')).toBe('2026-12-03')
  })
  it('空白 → 空字串；看不懂 → null', () => {
    expect(parseSignDate('')).toBe('')
    expect(parseSignDate('  ')).toBe('')
    expect(parseSignDate('已簽')).toBeNull()
    expect(parseSignDate('2026/13/40')).toBeNull()
    expect(parseSignDate('2026/2/30')).toBeNull()
  })
})

const households = () => [
  {
    戶號: 'A1-2',
    vehicles: [
      { 車號: 'ABC-1234', 車種: '一般', 第幾輛: 1, 車位編號: '100' },
      { 車號: 'XYZ-9999', 車種: '一般', 第幾輛: 2, 車位編號: null },
      { 車號: '自行車-A1-2-1', 車種: '自行車', 第幾輛: 1, 車位編號: '17' },
    ],
  },
  { 戶號: 'B2-3', vehicles: [{ 車號: 'EV-00001', 車種: '一般', 第幾輛: 1, 車位編號: '200', 簽約日期: '2026-12-02' }] },
]
const HEAD = ['戶號', '車號', '車種', '第幾輛', '已選定車位', '已繳費', '簽約日期']

describe('matchSignRows（對到名冊的車）', () => {
  it('名冊匯出檔：戶號＋車號對到車；空白日期的列不動', () => {
    const r = matchSignRows(
      [HEAD, ['A1-2', 'ABC-1234', '一般', '1', '100', '是', '2026/12/3'], ['A1-2', 'XYZ-9999', '一般', '2', '', '', '']],
      households(),
    )
    expect(r.items).toEqual([{ 車號: 'ABC-1234', 簽約日期: '2026-12-03' }])
    expect(r).toMatchObject({ fresh: 1, changed: 0, same: 0, 列數: 1 })
    expect(r.problems).toEqual([])
  })
  it('車號連字號位置不同也對得到', () => {
    const r = matchSignRows([HEAD, ['a1-2', 'abc1234', '一般', '1', '', '', '12/3']], households(), { defaultYear: 2026 })
    expect(r.items).toEqual([{ 車號: 'ABC-1234', 簽約日期: '2026-12-03' }])
  })
  it('自行車：用第幾輛對，送出的是資料庫的合成車號', () => {
    const r = matchSignRows([HEAD, ['A1-2', '自行車 第 1 輛（藍色）', '自行車', '1', '17', '', '46359']], households())
    expect(r.items).toEqual([{ 車號: '自行車-A1-2-1', 簽約日期: '2026-12-03' }])
  })
  it('已是同一天 → same，不重送；日期不同 → changed', () => {
    const same = matchSignRows([HEAD, ['B2-3', 'EV-00001', '一般', '1', '200', '是', '2026/12/2']], households())
    expect(same).toMatchObject({ items: [], same: 1 })
    const chg = matchSignRows([HEAD, ['B2-3', 'EV-00001', '一般', '1', '200', '是', '2026/12/4']], households())
    expect(chg).toMatchObject({ changed: 1, items: [{ 車號: 'EV-00001', 簽約日期: '2026-12-04' }] })
  })
  it('沒有車號欄 → 該戶有車位的車全部標（沒車位的第 2 輛不標）', () => {
    const r = matchSignRows([['說明：每天簽的'], ['戶號', '承諾書簽約日期'], ['A1-2', '2026/12/3']], households())
    expect(r.items.map((x) => x.車號).sort()).toEqual(['ABC-1234', '自行車-A1-2-1'])
  })
  it('對不到的列出原因，不擋其他列', () => {
    const r = matchSignRows(
      [
        HEAD,
        ['Z9-9', 'AAA-0001', '一般', '1', '', '', '2026/12/3'],
        ['A1-2', 'NOPE-000', '一般', '1', '', '', '2026/12/3'],
        ['A1-2', 'XYZ-9999', '一般', '2', '', '', '2026/12/3'],
        ['A1-2', 'ABC-1234', '一般', '1', '', '', '已簽'],
        ['B2-3', 'EV-00001', '一般', '1', '', '', '2026/12/5'],
      ],
      households(),
    )
    expect(r.problems.map((p) => p.列)).toEqual([2, 3, 4, 5])
    expect(r.problems.map((p) => p.原因).join('|')).toMatch(/沒有這個戶號.*沒有車號.*沒有車位.*日期看不懂/)
    expect(r.items).toEqual([{ 車號: 'EV-00001', 簽約日期: '2026-12-05' }])
  })
  it('秘書的承諾書清冊：門牌數字戶號＋車位號，標題有「自行車」只找自行車位', () => {
    // H3 房型 6 樓＝297 號 6 樓；Excel 自訂格式 000-00 存成 29706
    const hs = [
      {
        戶號: 'H3-6',
        vehicles: [
          { 車號: 'AAA-1111', 車種: '一般', 第幾輛: 1, 車位編號: '17' },
          { 車號: '自行車-H3-6-1', 車種: '自行車', 第幾輛: 1, 車位編號: '17' },
          { 車號: '自行車-H3-6-2', 車種: '自行車', 第幾輛: 2, 車位編號: null },
        ],
      },
    ]
    const table = [
      ['社區自行車車位使用承諾書簽署清冊'],
      ['戶號', '住戶姓名', '車位號', '領取貼紙', '貼紙編號', '簽約日期', '連絡電話', '備註'],
      ['29706', '某某', '17', '', '', '46359', '', ''],
      ['29706', '某某', '99', '', '', '46359', '', ''],
      ['99999', '某某', '5', '', '', '46359', '', ''],
      ['297-06', '某某', '17', '', '', '', '', ''],
    ]
    const r = matchSignRows(table, hs)
    expect(r.items).toEqual([{ 車號: '自行車-H3-6-1', 簽約日期: '2026-12-03' }])
    expect(r.problems.map((p) => p.列)).toEqual([4, 5])
    expect(r.problems[0].原因).toMatch(/沒有自行車車位 99/)
    expect(r.problems[1].原因).toMatch(/沒有 999 號/)
    // 標題沒寫車種 → 同號的機車、自行車分不出來 → 列警告不亂標
    const r2 = matchSignRows(table.slice(1, 3), hs)
    expect(r2.items).toEqual([])
    expect(r2.problems[0].原因).toMatch(/兩台車/)
  })

  it('缺欄位 → error', () => {
    expect(matchSignRows([['車號', '簽約日期']], households()).error).toMatch(/戶號/)
    expect(matchSignRows([['戶號', '車號', '簽約期限']], households()).error).toMatch(/簽約日期/)
  })
})

// ── 手工組一個最小的 xlsx（zip）來測讀取 ──
function makeZip(files) {
  const enc = new TextEncoder()
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, text, store] of files) {
    const nameB = enc.encode(name)
    const raw = enc.encode(text)
    const data = store ? raw : deflateRawSync(raw)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(store ? 0 : 8, 8)
    lh.writeUInt32LE(data.length, 18)
    lh.writeUInt32LE(raw.length, 22)
    lh.writeUInt16LE(nameB.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(store ? 0 : 8, 10)
    ch.writeUInt32LE(data.length, 20)
    ch.writeUInt32LE(raw.length, 24)
    ch.writeUInt16LE(nameB.length, 28)
    ch.writeUInt32LE(offset, 42)
    locals.push(lh, Buffer.from(nameB), Buffer.from(data))
    centrals.push(ch, Buffer.from(nameB))
    offset += 30 + nameB.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  const all = Buffer.concat([...locals, cd, end])
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength)
}

describe('readXlsxRows（第一張工作表）', () => {
  it('共用字串、行內字串、數字、空格、跳欄、分頁順序', async () => {
    const buf = makeZip([
      ['xl/workbook.xml', '<workbook><sheets><sheet name="簽約" sheetId="2" r:id="rId2"/><sheet name="其他" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>', true],
      ['xl/sharedStrings.xml', '<sst><si><t>戶號</t></si><si><r><t>簽約</t></r><r><t>日期</t></r><rPh><t>ㄑㄧㄢ</t></rPh></si><si><t>A1-2 &amp; 家人</t></si></sst>'],
      ['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>不是這張</t></is></c></row></sheetData></worksheet>'],
      [
        'xl/worksheets/sheet2.xml',
        '<worksheet><cols><col min="1" max="1"/></cols><sheetData>' +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="3"/><c r="C2" s="5"><v>46359</v></c><c r="D2" t="inlineStr"><is><t>備註</t></is></c></row>' +
          '</sheetData></worksheet>',
      ],
    ])
    expect(await readXlsxRows(buf)).toEqual([
      ['戶號', '', '簽約日期'],
      ['A1-2 & 家人', '', '46359', '備註'],
    ])
  })
  it('不是 zip → 報錯', async () => {
    await expect(readXlsxRows(new TextEncoder().encode('戶號,簽約日期').buffer)).rejects.toThrow(/不是 \.xlsx/)
  })
})
