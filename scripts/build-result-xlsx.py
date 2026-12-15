import csv, re, sys
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
src, out = sys.argv[1], sys.argv[2]
rows = list(csv.DictReader(open(src, encoding='utf-8-sig')))
cols = ['棟別', '戶號', '車號', '車位編號', '車位類型', '應繳金額', '簽約期限', '狀態', '備註']
def key(r):
    m = re.match(r'([A-Z])(\d+)-(\d+)', r['戶號'] or '')
    return (m.group(1), int(m.group(2)), int(m.group(3))) if m else ('Z', 0, 0)
rows.sort(key=key)
def rec(r):
    seated = bool(r['車位編號'])
    fee = None
    if seated:
        fee = 0 if (r['狀態'] == '已繳' or r['車位類型'] == '自行車') else int(r['應繳金額'] or 0)
    note = r['備註'] + ('（第一輪已繳，本輪不另收）' if r['狀態'] == '已繳' else '')
    return [(r['戶號'] or '?')[0], r['戶號'], r['車號'], r['車位編號'] or None, r['車位類型'] or None, fee, r['簽約期限'] or None, r['狀態'], note]
is_bike = lambda r: r['車位類型'] == '自行車' or r['車號'].startswith('自行車')
sheets = [('全部名單', rows),
          ('機車配到', [r for r in rows if r['車位編號'] and not is_bike(r)]),
          ('自行車配到', [r for r in rows if r['車位編號'] and is_bike(r)]),
          ('未配位', [r for r in rows if not r['車位編號']])]
wb = Workbook(); wb.remove(wb.active)
for name, rs in sheets:
    ws = wb.create_sheet(name); ws.append(cols)
    for r in rs: ws.append(rec(r))
    for c in ws[1]:
        c.font = Font(bold=True); c.fill = PatternFill('solid', fgColor='EEF2F7'); c.alignment = Alignment(horizontal='center')
    ws.freeze_panes = 'A2'; ws.auto_filter.ref = ws.dimensions
    for i, col in enumerate('ABCDEFGHI'):
        w = max([len(str(x[i].value or '')) * (2 if re.search(r'[^\x00-\x7f]', str(x[i].value or '')) else 1.2) for x in ws.iter_rows()] + [6])
        ws.column_dimensions[col].width = min(w + 2, 40)
    print(name, len(rs))
wb.save(out)
