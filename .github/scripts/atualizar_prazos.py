"""Gera prazos.json: prazos de submissão das conferências da lista, a partir de bases abertas.

Fontes (ambas com licença MIT):
  - ccf-deadlines          https://github.com/ccfddl/ccf-deadlines      (pasta conference/*/*.yml)
  - Hugging Face ai-deadlines https://github.com/huggingface/ai-deadlines (pasta src/data/conferences/*.yml)

Uso (na pasta plataforma-capes):
  python site/.github/scripts/atualizar_prazos.py --dados site/capes_data.json --saida site/prazos.json --baixar --relatorio relatorio-prazos.md
ou, com cópias já baixadas das duas bases:
  python site/.github/scripts/atualizar_prazos.py --dados site/capes_data.json --saida site/prazos.json --ccf PASTA --aid PASTA

O script só lê capes_data.json; nunca muda estratos nem a base. O casamento é pela sigla,
conferido pela semelhança do nome completo. Casamentos duvidosos ficam de fora e aparecem no relatório.
Precisa de PyYAML (pip install pyyaml).
"""
import argparse
import datetime as dt
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

try:
    import yaml
except ImportError:
    sys.exit('Falta o PyYAML: rode "pip install pyyaml" e tente de novo.')
try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python < 3.9
    ZoneInfo = None

SOURCES = {
    'ccf': ('ccf-deadlines', 'https://github.com/ccfddl/ccf-deadlines'),
    'aid': ('Hugging Face ai-deadlines', 'https://github.com/huggingface/ai-deadlines'),
}

# Sigla na nossa base -> título usado nas fontes, quando são diferentes.
ALIASES = {
    'ACM Multimedia': 'ACM MM',
    'ACM-CIKM': 'CIKM',
    'FSE/ESEC': 'FSE',
    'ECML': 'ECML-PKDD',
    'SIGGRAPH Asia': 'ACM SIGGRAPH ASIA',
    'SIGGRAPH': 'ACM SIGGRAPH',
    'VR': 'IEEE VR',
    'IEEE VIS': 'IEEE VIS',
    'InfoVis': 'IEEE VIS',
    'SciVis': 'IEEE VIS',
    'VAST': 'IEEE VIS',
    'BTAS': 'IJCB',
    'INTERSPEECH': 'INTERSPEECH',
    'SEC': 'SEC',  # IFIP SEC
}
# Casamentos que parecem certos pela sigla mas são outra conferência (preencher se aparecer algum).
IGNORAR = set()
# Workshops não contam para o grupo: não buscamos prazos para eles.

STOP = set('a an and the of on for in to at with ieee acm international conference conf symposium workshop annual '
           'joint european asian north american proceedings meeting'.split())
TYPES_AID = {'abstract': 'Abstract', 'paper': 'Paper', 'submission': 'Submission'}


def norm(text):
    return re.sub(r'[^A-Z0-9]', '', str(text).upper())


def words(text):
    return {w for w in re.findall(r'[a-z0-9]+', str(text).lower()) if w not in STOP and len(w) > 1}


def similarity(a, b):
    wa, wb = words(a), words(b)
    if not wa or not wb:
        return 0.0
    return len(wa & wb) / len(wa | wb)


def parse_offset(tz):
    """Devolve um tzinfo para os formatos usados nas fontes, ou None se não reconhecer."""
    tz = str(tz or 'UTC').strip()
    if tz.upper() in ('AOE',):
        return dt.timezone(dt.timedelta(hours=-12))
    if tz.upper() in ('PT', 'PST', 'PDT'):
        tz = 'America/Los_Angeles'
    m = re.fullmatch(r'(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?', tz, re.I)
    if m:
        sign = 1 if m.group(1) == '+' else -1
        return dt.timezone(sign * dt.timedelta(hours=int(m.group(2)), minutes=int(m.group(3) or 0)))
    if tz.upper() in ('UTC', 'GMT', 'Z'):
        return dt.timezone.utc
    if ZoneInfo:
        try:
            return ZoneInfo(tz)
        except Exception:  # noqa: BLE001
            return None
    return None


def to_utc(value, tz):
    text = str(value or '').strip()
    if not re.match(r'\d{4}-\d{2}-\d{2}', text):
        return None  # TBD, vazio etc.
    try:
        local = dt.datetime.fromisoformat(text[:19].replace('T', ' '))
    except ValueError:
        try:
            local = dt.datetime.fromisoformat(text[:10])
        except ValueError:
            return None
    info = parse_offset(tz)
    if info is None:
        return None
    return local.replace(tzinfo=info).astimezone(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def load_ccf(folder):
    out = {}
    for path in sorted(glob.glob(os.path.join(folder, 'conference', '*', '*.yml'))):
        with open(path, encoding='utf-8') as fh:
            for entry in yaml.safe_load(fh) or []:
                editions = []
                for conf in entry.get('confs') or []:
                    tz = conf.get('timezone', 'UTC')
                    deadlines = []
                    for item in conf.get('timeline') or []:
                        comment = str(item.get('comment') or '').strip()
                        for field, label in (('abstract_deadline', 'Abstract'), ('deadline', 'Paper')):
                            utc = to_utc(item.get(field), tz)
                            if utc:
                                deadlines.append({'label': label, 'comment': comment or None, 'utc': utc,
                                                  'local': str(item.get(field))[:16], 'tz': str(tz)})
                    editions.append({'year': conf.get('year'), 'link': conf.get('link'), 'date': conf.get('date'),
                                     'place': conf.get('place'), 'deadlines': deadlines})
                # A mesma sigla pode ser de duas conferências (ex.: FSE): guarda todas e escolhe pelo nome.
                out.setdefault(norm(entry.get('title')), []).append(
                    {'source': 'ccf', 'title': entry.get('title'), 'full_name': entry.get('description'), 'editions': editions})
    return out


def load_aid(folder):
    out = {}
    for path in sorted(glob.glob(os.path.join(folder, 'src', 'data', 'conferences', '*.yml'))):
        with open(path, encoding='utf-8') as fh:
            for conf in yaml.safe_load(fh) or []:
                deadlines = []
                for item in conf.get('deadlines') or []:
                    kind = str(item.get('type') or '').lower()
                    if kind not in TYPES_AID:
                        continue
                    tz = item.get('timezone') or conf.get('timezone') or 'AoE'
                    utc = to_utc(item.get('date'), tz)
                    if utc:
                        deadlines.append({'label': str(item.get('label') or TYPES_AID[kind]), 'utc': utc,
                                          'local': str(item.get('date'))[:16], 'tz': str(tz)})
                place = ', '.join(str(x) for x in (conf.get('city'), conf.get('country')) if x)
                edition = {'year': conf.get('year'), 'link': conf.get('link'), 'date': conf.get('date'),
                           'place': place or None, 'deadlines': deadlines}
                recs = out.setdefault(norm(conf.get('title')), [])
                rec = next((r for r in recs if r['full_name'] == conf.get('full_name')), None)
                if rec is None:
                    rec = {'source': 'aid', 'title': conf.get('title'), 'full_name': conf.get('full_name'), 'editions': []}
                    recs.append(rec)
                rec['editions'].append(edition)
    return out


def latest_year(rec):
    years = [e.get('year') or 0 for e in rec['editions'] if e['deadlines']]
    return max(years) if years else 0


def git_head(folder):
    try:
        return subprocess.run(['git', '-C', folder, 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
    except Exception:  # noqa: BLE001
        return None


def clone(url, dest):
    subprocess.run(['git', 'clone', '-q', '--depth', '1', url, dest], check=True)
    return dest


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--dados', default='capes_data.json', help='capes_data.json do site')
    ap.add_argument('--saida', default='prazos.json')
    ap.add_argument('--ccf', help='pasta com uma cópia de ccf-deadlines')
    ap.add_argument('--aid', help='pasta com uma cópia de huggingface/ai-deadlines')
    ap.add_argument('--baixar', action='store_true', help='baixa as duas bases agora (git clone)')
    ap.add_argument('--relatorio', help='grava um relatório em Markdown com o que casou e o que ficou de fora')
    ap.add_argument('--anos-atras', type=int, default=1, help='guarda edições a partir de (ano atual - N)')
    args = ap.parse_args()

    tmp = None
    if args.baixar:
        tmp = tempfile.mkdtemp(prefix='prazos-')
        args.ccf = clone(SOURCES['ccf'][1] + '.git', os.path.join(tmp, 'ccf'))
        args.aid = clone(SOURCES['aid'][1] + '.git', os.path.join(tmp, 'aid'))
    if not args.ccf or not args.aid:
        sys.exit('Informe --baixar ou as pastas --ccf e --aid.')

    with open(args.dados, encoding='utf-8') as fh:
        data = json.load(fh)
    ccf, aid = load_ccf(args.ccf), load_aid(args.aid)
    min_year = dt.date.today().year - args.anos_atras

    result, matched, rejected, missing = {}, [], [], []
    for conf in data.get('conferencias', []):
        sigla, name = conf.get('sigla') or '', conf.get('name') or ''
        if conf.get('workshop') or sigla in IGNORAR:
            continue
        target = ALIASES.get(sigla, sigla)
        keys = []
        for base in (target, sigla):
            for prefix in ('', 'ACM ', 'IEEE '):
                if norm(prefix + base) not in keys:
                    keys.append(norm(prefix + base))
        candidates = []
        for db in (ccf, aid):
            recs = next((db[k] for k in keys if k in db), [])
            if recs:  # entre homônimos, o de nome mais parecido
                candidates.append(max(recs, key=lambda r: similarity(name, r.get('full_name') or r['title'])))
        if not candidates:
            missing.append(conf)
            continue
        ok = []
        for rec in candidates:
            sim = similarity(name, rec.get('full_name') or rec['title'])
            if sigla in ALIASES or sim >= 0.25:
                ok.append((rec, sim))
            else:
                rejected.append((conf, rec, sim))
        if not ok:
            continue
        # Fica a fonte com a edição mais recente que tenha prazos; empate: ccf-deadlines.
        rec, sim = max(ok, key=lambda pair: (latest_year(pair[0]), pair[0]['source'] == 'ccf'))
        editions = [e for e in rec['editions'] if (e.get('year') or 0) >= min_year and e['deadlines']]
        if not editions:
            missing.append(conf)
            continue
        editions.sort(key=lambda e: e.get('year') or 0)
        result[sigla] = {'source': rec['source'], 'title': rec['title'], 'full_name': rec.get('full_name'),
                         'similarity': round(sim, 2), 'editions': editions}
        matched.append((conf, rec, sim))

    meta = {
        'generated': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%MZ'),
        'sources': [{'id': key, 'name': SOURCES[key][0], 'url': SOURCES[key][1], 'license': 'MIT',
                     'commit': git_head(args.ccf if key == 'ccf' else args.aid)} for key in ('ccf', 'aid')],
        'matched': len(result),
        'conferences': len(data.get('conferencias', [])),
        'note': 'Prazos de submissão de bases abertas; confirme sempre no site da conferência.',
    }
    with open(args.saida, 'w', encoding='utf-8') as fh:
        json.dump({'meta': meta, 'conferencias': result}, fh, ensure_ascii=False, separators=(',', ':'))
    print(f"{len(result)} de {len(data.get('conferencias', []))} conferências com prazos · "
          f'{len(rejected)} casamentos rejeitados pelo nome · {len(missing)} sem dados · gravado {args.saida}')

    if args.relatorio:
        order = ['A1', 'A2', 'A3', 'A4']
        lines = [f"# Prazos de conferências — {meta['generated'][:10]}", '',
                 f"{len(result)} de {meta['conferences']} conferências com prazos. Fontes: "
                 + '; '.join(f"{s['name']} ({s['url']}, commit {str(s['commit'])[:7]})" for s in meta['sources']) + '.', '',
                 '## Casamentos rejeitados pelo nome (conferir; se estiver certo, acrescentar em ALIASES)', '']
        lines += [f"- {c['sigla']} ({c['estrato']}): nossa base “{c['name']}” × {SOURCES[r['source']][0]} “{r.get('full_name') or r['title']}” (semelhança {s:.2f})"
                  for c, r, s in rejected] or ['- nenhum']
        lines += ['', '## Sem prazos nas fontes, por estrato', '']
        for est in order:
            items = sorted(c['sigla'] for c in missing if c.get('estrato') == est)
            lines.append(f"- **{est}** ({len(items)}): {', '.join(items) if items else '—'}")
        lines += ['', '## Casados com semelhança de nome baixa (< 0,4), para conferir', '']
        low = [(c, r, s) for c, r, s in matched if s < 0.4]
        lines += [f"- {c['sigla']}: “{c['name']}” × “{r.get('full_name') or r['title']}” ({s:.2f})" for c, r, s in low] or ['- nenhum']
        with open(args.relatorio, 'w', encoding='utf-8') as fh:
            fh.write('\n'.join(lines) + '\n')
        print(f'relatório: {args.relatorio}')

    if tmp:
        shutil.rmtree(tmp, ignore_errors=True)  # apaga as cópias baixadas


if __name__ == '__main__':
    main()
