"""Checks capes_data.json and the site files before publishing.

Run locally with:  python .github/scripts/validate_data.py
The GitHub Action in .github/workflows/validate.yml runs it on every push.
It only reads files: it never changes the data.
"""
import datetime
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
ORDER = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8']
errors, warnings = [], []


def err(msg):
    errors.append(msg)


def check_rows(rows, kind, key, required, allowed, areas):
    if not isinstance(rows, list) or not rows:
        err(f'{kind}: list is missing or empty')
        return
    seen = {}
    for i, row in enumerate(rows):
        label = f"{kind}[{i}] {row.get(key) or row.get('name') or '?'}"
        for field in required:
            if field not in row:
                err(f'{label}: missing field "{field}"')
        if not row.get('name'):
            err(f'{label}: empty name')
        if row.get('estrato') not in allowed:
            err(f'{label}: estrato {row.get("estrato")!r} outside {allowed[0]}–{allowed[-1]}')
        if not isinstance(row.get('areas'), list) or not row['areas']:
            err(f'{label}: no areas')
        else:
            for area in row['areas']:
                if area not in areas:
                    err(f'{label}: area {area!r} is not in the top-level "areas" list')
        if row.get('estrato_prev') not in (None, *ORDER, 'NC'):
            err(f'{label}: estrato_prev {row.get("estrato_prev")!r} is not a valid estrato')
        ident = (row.get(key) or '').upper()
        if ident:
            if ident in seen:
                err(f'{label}: duplicate {key} (also at {kind}[{seen[ident]}])')
            seen[ident] = i
        else:
            err(f'{label}: empty {key}')


def main():
    path = ROOT / 'capes_data.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except Exception as exc:  # noqa: BLE001
        print(f'ERROR: could not read {path.name}: {exc}')
        return 1

    for top in ('meta', 'revistas', 'conferencias', 'areas'):
        if top not in data:
            err(f'top-level key "{top}" is missing')
    meta = data.get('meta', {})
    areas = data.get('areas', [])

    cut = meta.get('cut', 'A4')
    if cut not in ORDER:
        err(f'meta.cut {cut!r} is not a valid estrato')
        cut = 'A4'
    allowed = ORDER[:ORDER.index(cut) + 1]

    try:
        generated = datetime.date.fromisoformat(meta.get('generated', ''))
        age = (datetime.date.today() - generated).days
        if age > 400:
            warnings.append(f'data generated on {generated} ({age} days ago): the yearly August update is overdue')
        if generated > datetime.date.today():
            err(f'meta.generated {generated} is in the future')
    except ValueError:
        err(f'meta.generated {meta.get("generated")!r} is not a YYYY-MM-DD date')

    check_rows(data.get('revistas'), 'revistas', 'issn',
               ['issn', 'issns', 'name', 'percentile', 'percentile_wos', 'estrato', 'areas', 'notes', 'flags', 'status'],
               allowed, areas)
    check_rows(data.get('conferencias'), 'conferencias', 'sigla',
               ['sigla', 'name', 'h5', 'ce_sbc', 'estrato', 'areas', 'notes', 'flags', 'status', 'workshop'],
               allowed, areas)

    for row in data.get('revistas', []):
        for field in ('percentile', 'percentile_wos'):
            value = row.get(field)
            if value is not None and not (isinstance(value, (int, float)) and 0 <= value <= 100):
                err(f'revistas {row.get("issn")}: {field} {value!r} is not a number between 0 and 100')
        if row.get('issn') and not re.fullmatch(r'\d{4}-\d{3}[\dX]', row['issn']):
            warnings.append(f'revistas {row.get("name")}: ISSN {row["issn"]!r} has an unusual format')
    for row in data.get('conferencias', []):
        h5 = row.get('h5')
        if h5 is not None and not (isinstance(h5, int) and h5 >= 0):
            err(f'conferencias {row.get("sigla")}: h5 {h5!r} is not a non-negative integer')

    # The page must reference files that exist.
    index = (ROOT / 'index.html').read_text(encoding='utf-8') if (ROOT / 'index.html').exists() else ''
    for name in ('app.js', 'styles.css'):
        if not (ROOT / name).exists():
            err(f'{name} is missing')
        elif name not in index:
            err(f'index.html does not reference {name}')
    if 'capes_data.json' not in (ROOT / 'app.js').read_text(encoding='utf-8') if (ROOT / 'app.js').exists() else '':
        err('app.js does not load capes_data.json')

    for w in warnings[:20]:
        print(f'WARNING: {w}')
    if len(warnings) > 20:
        print(f'WARNING: … and {len(warnings) - 20} more warnings')
    for e in errors[:50]:
        print(f'ERROR: {e}')
    if len(errors) > 50:
        print(f'ERROR: … and {len(errors) - 50} more errors')
    print(f"{len(data.get('revistas', []))} journals, {len(data.get('conferencias', []))} conferences, "
          f'cut {cut}: {len(errors)} errors, {len(warnings)} warnings')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
