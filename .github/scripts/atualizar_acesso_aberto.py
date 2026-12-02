"""Builds acesso_aberto.json: for each journal in capes_data.json, whether it is open access
and whether the CAPES publisher agreements waive the publication fee (APC) for PUC-Rio authors.

Run locally (uses only the files already in the repository and the QualisComp snapshot):
    python .github/scripts/atualizar_acesso_aberto.py --dados capes_data.json --saida acesso_aberto.json \
        --qualiscomp ../fontes/veiculos-qualiscomp-2026-08-03.json.gz --relatorio relatorio.md

Run with --baixar (the GitHub Action does this) to also refresh, from the internet:
  - the QualisComp base (open-access flag and the CAPES agreement lists it already matched),
  - OpenAlex (whether each journal is fully open access and its listed APC),
  - the official journal lists of each agreement in .github/data/acordos-apc.json.
Any download that fails is skipped and reported; the previous information is used instead.

Inputs kept in the repository and edited by hand:
  .github/data/acordos-apc.json          the agreements (dates, coverage, links)
  .github/data/ieee-title-list.csv       IEEE title list (open access type of each IEEE journal)
  .github/data/acesso-aberto-ajustes.csv corrections checked by hand (they always win)
It never changes capes_data.json.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import io
import json
import pathlib
import re
import sys
import time
import urllib.request
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
DATA = HERE.parent / 'data'
QUALISCOMP_URL = 'https://raw.githubusercontent.com/tardellirs/qualiscomp/main/site/dist/api/v1/veiculos.json'
OPENALEX = 'https://api.openalex.org/sources'
UA = 'Plataforma-capes (github.com/yiselisr-crypto/Plataforma-capes)'
ISSN_RE = re.compile(r'\b(\d{4})-?(\d{3}[\dXx])\b')
AVISO_DIAS = 180  # warn when an agreement ends within this many days

# QualisComp names the agreement publishers like this; map them to our ids.
QC_EDITORA = {'IEEE': 'ieee', 'ACM': 'acm', 'Springer Nature': 'springer', 'Elsevier': 'elsevier',
              'Wiley': 'wiley', 'ACS': 'acs', 'Royal Society': 'rs'}


def norm(issn: object) -> str:
    return re.sub(r'[^0-9X]', '', str(issn or '').upper())


def hyph(issn8: str) -> str:
    return f'{issn8[:4]}-{issn8[4:]}' if len(issn8) == 8 else issn8


def get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (fixed https URLs)
        return resp.read()


def valid_issn(issn8: str) -> bool:
    """ISSN check digit, so that year ranges like 2024-2025 are not taken for ISSNs."""
    if len(issn8) != 8 or not issn8[:7].isdigit():
        return False
    total = sum(int(d) * w for d, w in zip(issn8[:7], range(8, 1, -1)))
    check = (11 - total % 11) % 11
    return issn8[7] == ('X' if check == 10 else str(check))


def issns_in_bytes(raw: bytes) -> set[str]:
    """All ISSNs found in a downloaded list, whatever its format (xlsx, csv or html)."""
    found: set[str] = set()
    texts: list[str] = []
    if raw[:2] == b'PK':  # xlsx is a zip of XML files: read the shared strings and the sheets
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            for name in z.namelist():
                if name.endswith('.xml'):
                    texts.append(z.read(name).decode('utf-8', 'ignore'))
    else:
        texts.append(raw.decode('utf-8', 'ignore'))
    for text in texts:
        for a, b in ISSN_RE.findall(text):
            if valid_issn(f'{a}{b}'.upper()):
                found.add(f'{a}{b}'.upper())
    return found


def load_qualiscomp(source: str | None, baixar: bool, log: list[str]) -> dict[str, dict]:
    raw = None
    if baixar:
        try:
            raw = get(QUALISCOMP_URL, timeout=120)
            log.append(f'QualisComp baixado de {QUALISCOMP_URL}')
        except Exception as exc:  # noqa: BLE001
            log.append(f'⚠ QualisComp não baixou ({exc}); usando o arquivo local, se houver')
    if raw is None and source:
        p = pathlib.Path(source)
        if p.exists():
            raw = p.read_bytes()
            log.append(f'QualisComp lido de {p.name}')
    if raw is None:
        log.append('⚠ Sem QualisComp: o status aberto/híbrido vem só do OpenAlex e das listas')
        return {}
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    data = json.loads(raw)
    log.append(f"QualisComp snapshot {data.get('snapshot', '?')}")
    out: dict[str, dict] = {}
    for v in data.get('veiculos', []):
        if v.get('tipo') != 'periodico':
            continue
        rec = {'aberto': bool(v.get('acesso_aberto')), 'acordo': QC_EDITORA.get(v.get('apc_editora') or '') if v.get('apc_capes') else None}
        for i in v.get('issns') or []:
            out.setdefault(norm(i), rec)
    out['_snapshot'] = data.get('snapshot')  # type: ignore[assignment]
    return out


def load_openalex(all_issns: list[str], log: list[str]) -> dict[str, dict]:
    out: dict[str, dict] = {}
    batch = 40
    fails = 0
    for k in range(0, len(all_issns), batch):
        part = [hyph(i) for i in all_issns[k:k + batch]]
        url = f"{OPENALEX}?filter=issn:{'|'.join(part)}&per-page=200&select=issn,is_oa,is_in_doaj,apc_usd,display_name"
        try:
            res = json.loads(get(url)).get('results', [])
        except Exception as exc:  # noqa: BLE001
            fails += 1
            if fails >= 3:
                log.append(f'⚠ OpenAlex falhou 3 vezes ({exc}); parando a consulta')
                break
            time.sleep(3)
            continue
        for s in res:
            rec = {'aberto': bool(s.get('is_oa')), 'doaj': bool(s.get('is_in_doaj')), 'apc_usd': s.get('apc_usd')}
            for i in s.get('issn') or []:
                out.setdefault(norm(i), rec)
        time.sleep(0.2)
    log.append(f'OpenAlex: {len(out)} ISSNs encontrados')
    return out


def load_ieee(log: list[str]) -> dict[str, str]:
    path = DATA / 'ieee-title-list.csv'
    out: dict[str, str] = {}
    if not path.exists():
        log.append('⚠ Sem lista da IEEE (.github/data/ieee-title-list.csv)')
        return out
    kind = {'Full Open Access': 'aberto', 'Hybrid Open Access': 'hibrido', 'Subscriber Based Access Only': 'assinatura'}
    with path.open(encoding='utf-8') as f:
        for row in csv.DictReader(f):
            t = kind.get((row.get('oa_type') or '').strip())
            if not t:
                continue
            for col in ('issn', 'eissn'):
                i = norm(row.get(col))
                if len(i) == 8:
                    out[i] = t
    log.append(f'Lista da IEEE: {len(out)} ISSNs')
    return out


def load_ajustes(log: list[str]) -> dict[str, dict]:
    path = DATA / 'acesso-aberto-ajustes.csv'
    out: dict[str, dict] = {}
    if path.exists():
        with path.open(encoding='utf-8') as f:
            for row in csv.DictReader(f):
                i = norm(row.get('issn'))
                if len(i) == 8:
                    out[i] = {k: (v or '').strip() for k, v in row.items()}
    log.append(f'Ajustes manuais: {len(out)}')
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--dados', default='capes_data.json')
    ap.add_argument('--saida', default='acesso_aberto.json')
    ap.add_argument('--qualiscomp', help='local QualisComp veiculos.json(.gz); used when not downloading or as fallback')
    ap.add_argument('--baixar', action='store_true', help='refresh QualisComp, OpenAlex and the agreement lists from the internet')
    ap.add_argument('--relatorio', help='write a Markdown report here')
    ap.add_argument('--hoje', help='date to use as today (YYYY-MM-DD), for tests')
    args = ap.parse_args()

    hoje = dt.date.fromisoformat(args.hoje) if args.hoje else dt.date.today()
    log: list[str] = []
    avisos: list[str] = []

    revistas = json.loads(pathlib.Path(args.dados).read_text(encoding='utf-8'))['revistas']
    cfg = json.loads((DATA / 'acordos-apc.json').read_text(encoding='utf-8'))
    acordos = {a['id']: a for a in cfg['acordos']}

    # Agreement validity: expired agreements stop counting; ones ending soon are flagged.
    vigente: dict[str, bool] = {}
    for a in cfg['acordos']:
        fim = dt.date.fromisoformat(a['fim']) if a.get('fim') else None
        vigente[a['id']] = fim is None or fim >= hoje
        if fim and fim < hoje:
            avisos.append(f"⚠ O acordo {a['nome']} venceu em {fim:%d/%m/%Y}. Confira se foi renovado e atualize acordos-apc.json.")
        elif fim and (fim - hoje).days <= AVISO_DIAS:
            avisos.append(f"⚠ O acordo {a['nome']} vence em {fim:%d/%m/%Y}. Confira se será renovado.")
        if not fim:
            avisos.append(f"O acordo {a['nome']} não tem data final registrada: confira a vigência na página do acordo.")

    qc = load_qualiscomp(args.qualiscomp, args.baixar, log)
    qc_snapshot = qc.pop('_snapshot', None)
    ieee = load_ieee(log)
    ajustes = load_ajustes(log)

    all_issns = sorted({norm(i) for r in revistas for i in (r.get('issns') or [r.get('issn')]) if len(norm(i)) == 8})
    oa_alex = load_openalex(all_issns, log) if args.baixar else {}

    # Official lists of the list-based agreements (Springer, Elsevier, Wiley).
    listas: dict[str, set[str]] = {}
    listas_info: dict[str, str] = {}
    if args.baixar:
        for a in cfg['acordos']:
            if not a.get('listas'):
                continue
            found: set[str] = set()
            for url in a['listas']:
                try:
                    found |= issns_in_bytes(get(url, timeout=120))
                except Exception as exc:  # noqa: BLE001
                    log.append(f"⚠ Lista {a['nome']} não baixou: {url} ({exc})")
            if len(found) >= a.get('lista_minimo', 1):
                listas[a['id']] = found
                listas_info[a['id']] = f'lista oficial baixada em {hoje.isoformat()} ({len(found)} ISSNs)'
                log.append(f"Lista {a['nome']}: {len(found)} ISSNs")
            else:
                msg = f"⚠ Lista {a['nome']} com só {len(found)} ISSNs (mínimo {a.get('lista_minimo')}): ignorada; usando a base QualisComp"
                log.append(msg)
                avisos.append(msg + '. O formato da página pode ter mudado.')
    for a in cfg['acordos']:
        if a.get('listas') and a['id'] not in listas:
            listas_info[a['id']] = f'lista do acordo segundo a base QualisComp (snapshot {qc_snapshot})'

    por_editora = {}  # agreements that cover a whole publisher (ACM, ACS, Royal Society)
    for a in cfg['acordos']:
        for nome in a.get('editora_inteira', []):
            por_editora[nome.lower()] = a['id']
    lista_editoras = {acordos[k]['editora'].lower(): k for k in ('springer', 'elsevier', 'wiley') if k in acordos}

    out: dict[str, dict] = {}
    contagem: dict[str, int] = {}
    conferir: list[str] = []
    for r in revistas:
        ids = [norm(i) for i in (r.get('issns') or [r.get('issn')])]
        ids = [i for i in ids if len(i) == 8]
        pub = (r.get('publisher') or '').strip()
        pick = lambda d: next((d[i] for i in ids if i in d), None)  # noqa: E731
        q, alex, tipo_ieee, aj = pick(qc), pick(oa_alex), pick(ieee), pick(ajustes)

        fonte_oa = ''
        acordo = None
        # 1. Which agreement lists the journal.
        if tipo_ieee:
            acordo = 'ieee' if tipo_ieee in ('aberto', 'hibrido') else None
        elif pub.lower() in por_editora:
            acordo = por_editora[pub.lower()]
        else:
            for aid, issns in listas.items():
                if any(i in issns for i in ids):
                    acordo = aid
                    break
            if acordo is None and q and q.get('acordo') and q['acordo'] not in listas:
                acordo = q['acordo']
        # 2. Open access status.
        if tipo_ieee:
            oa = 'aberto' if tipo_ieee == 'aberto' else ('hibrido' if tipo_ieee == 'hibrido' else 'nao')
            fonte_oa = 'lista de títulos da IEEE'
        elif acordo == 'acm':
            oa, fonte_oa = 'aberto', 'ACM: tudo aberto desde jan/2026'
        elif acordo and acordos[acordo]['cobre'] == 'hibridos':
            oa, fonte_oa = 'hibrido', f"lista do acordo {acordos[acordo]['nome']}"
        elif alex is not None:
            oa, fonte_oa = ('aberto' if alex['aberto'] else 'nao'), 'OpenAlex'
        elif q is not None:
            oa, fonte_oa = ('aberto' if q['aberto'] else 'nao'), 'Scopus (via QualisComp)'
        else:
            oa, fonte_oa = '?', ''
        if oa == 'nao' and acordo and acordos[acordo]['cobre'] == 'todos':
            oa = 'hibrido'  # in an agreement that covers hybrids, so it has an open option
        # 3. Fee: APC known from OpenAlex for open journals outside the agreements.
        taxa = ''
        if alex and oa == 'aberto':
            if alex.get('apc_usd') == 0:
                taxa = 'sem taxa'
            elif alex.get('apc_usd'):
                taxa = f"cobra (cerca de US$ {int(alex['apc_usd']):,})".replace(',', '.')
        # 4. Waiver.
        nota = ''
        acordo_ref = None
        if acordo:
            a = acordos[acordo]
            if a['cobre'] == 'hibridos' and oa == 'aberto':
                isento, nota = False, f"O acordo {a['nome']} só cobre periódicos híbridos."
                acordo_out = None
            elif not vigente[acordo]:
                isento, nota = False, f"O acordo {a['nome']} venceu; confira se foi renovado."
                acordo_out = acordo
            else:
                isento, acordo_out = True, acordo
        else:
            acordo_out = None
            isento = False
            if oa != 'aberto' and (pub.lower() in lista_editoras or (pub == 'IEEE' and not tipo_ieee)):
                isento = None
                acordo_ref = 'ieee' if pub == 'IEEE' else lista_editoras[pub.lower()]
                nota = (f"A editora tem o acordo {acordos[acordo_ref]['nome']}, mas este periódico não aparece na lista que consultamos "
                        '(a lista pode ter mudado). Confira na página do acordo.')
        if oa == 'aberto' and isento is False and taxa == 'sem taxa':
            nota = nota or 'Periódico aberto sem taxa de publicação, segundo o OpenAlex.'
        # 5. Hand-checked corrections always win.
        fonte = ''
        if aj:
            if aj.get('oa'):
                oa, fonte_oa = aj['oa'], 'conferido à mão'
            if aj.get('isento'):
                isento = {'sim': True, 'nao': False, 'não': False}.get(aj['isento'].lower(), None)
            if aj.get('acordo'):
                acordo_out = aj['acordo']
            if isento is False and not aj.get('acordo'):
                acordo_out = None
            if aj.get('taxa'):
                taxa = aj['taxa']
            if aj.get('nota'):
                nota = aj['nota']
            fonte = aj.get('fonte', '')
        rec = {'oa': oa, 'isento': isento}
        if acordo_out:
            rec['acordo'] = acordo_out
        elif acordo_ref and isento is None:
            rec['acordo'] = acordo_ref  # agreement to check (not a waiver: isento is null)
        if taxa:
            rec['taxa'] = taxa
        if nota:
            rec['nota'] = nota
        if fonte_oa:
            rec['fonte_oa'] = fonte_oa
        if fonte:
            rec['fonte'] = fonte
        out[r['issn']] = rec
        key = f"{oa}/{'isento' if isento else ('conferir' if isento is None else 'não isento')}"
        contagem[key] = contagem.get(key, 0) + 1
        if isento is None or oa == '?':
            conferir.append(f"{r['issn']} {r['name']} ({pub or 'editora?'}, {r.get('estrato')})")

    meta = {
        'generated': hoje.isoformat(),
        'revisado_acordos': cfg.get('revisado'),
        'fontes': {
            'qualiscomp': f'snapshot {qc_snapshot}' if qc_snapshot else None,
            'openalex': f'consultado em {hoje.isoformat()}' if oa_alex else None,
            'listas': listas_info,
            'ieee': 'IEEE Title List, setembro de 2026',
        },
        'condicoes': cfg.get('condicoes', []),
        'acordos': {a['id']: {k: a.get(k) for k in ('nome', 'editora', 'cobre', 'datas', 'fim', 'puc', 'url', 'nota')} for a in cfg['acordos']},
        'avisos': [x for x in avisos if x.startswith('⚠')],
    }
    pathlib.Path(args.saida).write_text(json.dumps({'meta': meta, 'revistas': out}, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')

    lines = [f'# Acesso aberto e isenção de taxa — {hoje:%d/%m/%Y}', '', f'{len(out)} periódicos.', '']
    lines += ['| Situação | Periódicos |', '|---|---|'] + [f'| {k} | {v} |' for k, v in sorted(contagem.items())] + ['']
    if avisos:
        lines += ['## Avisos', ''] + [f'- {x}' for x in avisos] + ['']
    lines += ['## Fontes usadas', ''] + [f'- {x}' for x in log] + ['']
    if conferir:
        lines += [f'## A conferir ({len(conferir)})', '', 'Periódicos sem informação ou fora da lista do acordo da própria editora.', '']
        lines += [f'- {x}' for x in conferir] + ['']
    report = '\n'.join(lines)
    if args.relatorio:
        pathlib.Path(args.relatorio).write_text(report, encoding='utf-8')
    print(report if not args.relatorio else f'{len(out)} periódicos; relatório em {args.relatorio}')
    for k, v in sorted(contagem.items()):
        print(f'  {k}: {v}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
