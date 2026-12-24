'use strict';

// Escala do ciclo 2025-2028 (Documento de Área 02 — Computação). NC = não considerado / sem dado verificável.
const ESTRATO_ORDER = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'NC'];
const ESTRATO_COLORS = {
  A1: '#C8962B', A2: '#D6A93E', A3: '#E0BC5C', A4: '#E8CE86',
  A5: '#7E93A6', A6: '#8FA1B0', A7: '#A3B1BC', A8: '#B9C3CB', NC: '#5B6470',
};

// Regras do grupo (não são regras da CAPES). Só artigos completos; workshops não contam.
// Doutorado: periódicos A1/A2 e conferências A1. Mestrado: periódicos A1/A2 e conferências A1/A2 (A3 caso a caso nos dois).
// Mesmos critérios da seção "Critérios do grupo" do LEIA-ME da Plataforma-capes.
const GROUP_RULES = {
  journal: { phd: ['A1', 'A2'], msc: ['A1', 'A2'], mscCase: ['A3'] },
  conference: { phd: ['A1'], msc: ['A1', 'A2'], mscCase: ['A3'] },
};

// Atalhos de área para os alunos do grupo. Cada atalho marca as áreas da base listadas aqui.
const AREA_PRESETS = [
  { label: 'IA', areas: ['Machine Learning & AI'] },
  { label: 'PLN', areas: ['Language & NLP'] },
  { label: 'Visão', areas: ['Computer Vision & Image Processing'] },
  { label: 'Computação gráfica', areas: ['Graphics & Geometry', 'Visualization', 'HCI, VR & Games'] },
  { label: 'Aplicações', areas: ['Applied Computing', 'Health & Biomedical Computing', 'Geosciences, Oil & Gas',
    'Production & Operations', 'Engineering', 'Signal & Audio', 'Design'] },
];

// Nomes das áreas em português, só para exibição. O JSON e o endereço (#) continuam com os nomes em inglês.
const AREA_LABELS = {
  'Applied Computing': 'Computação aplicada',
  'Computer Vision & Image Processing': 'Visão computacional e processamento de imagens',
  Design: 'Design',
  Engineering: 'Engenharia',
  'Geosciences, Oil & Gas': 'Geociências, óleo e gás',
  'Graphics & Geometry': 'Computação gráfica e geometria',
  'HCI, VR & Games': 'IHC, RV e jogos',
  'Health & Biomedical Computing': 'Saúde e computação biomédica',
  'Language & NLP': 'Linguagem e PLN',
  'Machine Learning & AI': 'Aprendizado de máquina e IA',
  'Production & Operations': 'Produção e operações',
  'Signal & Audio': 'Sinais e áudio',
  Systems: 'Sistemas',
  Visualization: 'Visualização',
};
const areaLabel = (area) => AREA_LABELS[area] ?? area;

const PLOTLY_URL = 'https://cdn.plot.ly/plotly-2.35.2.min.js';
const TAB_NAMES = { journals: 'journals-panel', conferences: 'conferences-panel', overview: 'overview-panel', flowcharts: 'flowcharts-panel' };

const views = {
  journal: { prefix: 'j', rows: [], areas: new Set(), estratos: new Set(), open: new Set(), sort: { key: 'estrato', dir: 1 }, controls: {} },
  conference: { prefix: 'c', rows: [], areas: new Set(), estratos: new Set(), open: new Set(), sort: { key: 'estrato', dir: 1 }, controls: {} },
};
let areas = [];
let meta = {};
let prazosMeta = null; // prazos.json: deadlines from open databases, refreshed separately from capes_data.json
let prazosBySigla = {};
let siglasExtra = { revistas: {}, conferencias: {} };
let temposMeta = null; // tempos_revistas.json: time to first decision of journals, kept apart from capes_data.json
let temposByIssn = {};
let aaMeta = null; // acesso_aberto.json: open access status and CAPES fee waivers, rebuilt twice a year by a GitHub Action
let aaByIssn = {};
let chartsState = 'idle';
let lastHash = '';

const byId = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
const rank = (estrato) => { const i = ESTRATO_ORDER.indexOf(estrato); return i === -1 ? 99 : i; };
const today = new Date();

// ---------- derived values (computed here, never stored in the JSON) ----------

function levelOf(row, kind) {
  if (kind === 'conference' && row.workshop) return { phd: false, msc: 'no', workshop: true };
  // sem_selo: revista fora dos critérios do grupo por práticas editoriais (definido em ajustes-manuais.csv)
  if (row.sem_selo) return { phd: false, msc: 'no', workshop: false, semSelo: true };
  const rules = GROUP_RULES[kind];
  let msc = 'no';
  if (rules.msc.includes(row.estrato)) msc = 'yes';
  else if (rules.mscCase.includes(row.estrato)) msc = 'case';
  return { phd: rules.phd.includes(row.estrato), msc, workshop: false };
}

function changeOf(row) {
  if (!row.estrato_prev) return row.status === 'novo' ? 'added' : '';
  const diff = rank(row.estrato_prev) - rank(row.estrato);
  if (diff > 0) return 'up';
  if (diff < 0) return 'down';
  return 'same';
}

function parseDates(text) {
  const out = [];
  const str = String(text ?? '');
  for (const m of str.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g)) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    out.push(new Date(year, Number(m[2]) - 1, Number(m[1])));
  }
  for (const m of str.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) out.push(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return out;
}

// Adds whole years until the date is in the future (a repeated yearly or biennial deadline).
function projectForward(date, period) {
  const out = new Date(date);
  while (out < today) out.setFullYear(out.getFullYear() + period);
  return out;
}

// A conference is taken as biennial when the old notes say so or its known editions are two years apart.
function periodOf(row) {
  if (/bienal|biennial/i.test(`${row.submission ?? ''} ${row.event_date ?? ''}`)) return 2;
  const years = (prazosBySigla[row.sigla]?.editions ?? []).map((e) => Number(e.year)).filter(Boolean).sort();
  const gaps = years.slice(1).map((y, i) => y - years[i]);
  return gaps.length && gaps.every((g) => g === 2) ? 2 : 1;
}

// Next deadline shown in the table: confirmed (next edition in the open databases) or estimated
// (last known deadline repeated one or two years later). Explanations go in the expanded row.
function deadlineInfo(row) {
  const p = row.prazo;
  if (p?.next) return { date: p.next.date, status: 'confirmado', basis: 'base' };
  const period = periodOf(row);
  if (p?.last) return { date: projectForward(p.last.date, period), status: 'estimado', basis: 'ultimo', period };
  const dates = parseDates(row.submission);
  if (dates.length) {
    const last = dates.sort((a, b) => a - b)[dates.length - 1];
    return { date: projectForward(last, period), status: 'estimado', basis: 'lista', period, from: last };
  }
  return null;
}

// Builds the next and the last submission deadline from prazos.json (dates are stored in UTC).
function prazoOf(sigla) {
  const rec = prazosBySigla[sigla];
  if (!rec) return null;
  const all = [];
  (rec.editions ?? []).forEach((edition) => (edition.deadlines ?? []).forEach((d) => {
    const date = new Date(d.utc);
    if (!Number.isNaN(date.getTime())) all.push({ ...d, date, edition });
  }));
  if (!all.length) return null;
  all.sort((a, b) => a.date - b.date);
  const upcoming = all.filter((d) => d.date >= today);
  const past = all.filter((d) => d.date < today);
  const next = upcoming[0] ?? null;
  return {
    source: rec.source,
    next,
    upcoming: next ? upcoming.filter((d) => d.edition === next.edition) : [],
    last: past[past.length - 1] ?? null,
    edition: next ? next.edition : (past[past.length - 1]?.edition ?? null),
  };
}

const DAY = 24 * 60 * 60 * 1000;
const daysUntil = (date) => Math.ceil((date - today) / DAY);
const fmtDay = (date) => date.toLocaleDateString('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtDateTime = (date) => date.toLocaleString('pt-BR', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });

// Deadline names come in English from the open databases.
function deadlineLabel(label) {
  return String(label ?? '')
    .replace(/abstract( submission| registration)?/i, 'Resumo')
    .replace(/paper submission deadline|paper submission|paper/i, 'Artigo')
    .replace(/direct submission/i, 'Submissão direta')
    .replace(/\(first cycle\)/i, '(1º ciclo)')
    .replace(/\(second cycle\)/i, '(2º ciclo)');
}

// Time to first decision of a journal, matched by any of its ISSNs.
function responseOf(row) {
  const issns = [row.issn, ...(Array.isArray(row.issns) ? row.issns : [])].filter(Boolean);
  for (const issn of issns) if (temposByIssn[issn]) return temposByIssn[issn];
  return null;
}

// Open access status and fee waiver of a journal, matched by any of its ISSNs.
function accessOf(row) {
  const issns = [row.issn, ...(Array.isArray(row.issns) ? row.issns : [])].filter(Boolean);
  for (const issn of issns) if (aaByIssn[issn]) return aaByIssn[issn];
  return null;
}

// ---------- siglas (acronyms) ----------

const SIGLA_CONNECTORS = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'da', 'das', 'de', 'del', 'des', 'do', 'dos', 'e', 'for', 'from',
  'in', 'into', 'its', 'of', 'on', 'the', 'to', 'via', 'with']);
const SIGLA_PUBLISHERS = new Set(['acm', 'apsipa', 'bmc', 'caai', 'ccf', 'eurasip', 'iacr', 'ieee', 'iet', 'informs', 'isprs', 'siam']);

const normSigla = (text) => String(text ?? '').normalize('NFD').replace(/[^a-z0-9]/gi, '').toLowerCase();

// Every acronym that can be read off a name: connectors in or out ("TOG", "TG"), publisher in or out ("IEEE TIP", "TIP"),
// each side of ":", "/" or " - " alone, and words in capitals whole or by their first letter ("BMCB", "BB").
function siglasFromName(name) {
  const clean = String(name ?? '').replace(/\([^)]*\)/g, ' ').replace(/&/g, ' and ').replace(/IEEE\/ACM/g, 'IEEE').replace(/['’]/g, '');
  const parts = clean.split(/:|\/|\s-\s/);
  const out = new Set();
  [clean, ...(parts.length > 1 ? parts : [])].forEach((part) => {
    const words = part.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const starts = [words];
    if (words.length > 1 && SIGLA_PUBLISHERS.has(words[0].toLowerCase())) starts.push(words.slice(1));
    starts.forEach((list) => {
      let found = [''];
      list.forEach((word, i) => {
        const options = [/^[IVX]{2,}$/.test(word) ? word : word[0]]; // "II" stays whole: TCAS-II is not TCAS-I
        if (SIGLA_CONNECTORS.has(word.toLowerCase()) && list.length > 1) options.push('');
        else if (word.length > 1 && (word === word.toUpperCase() || (i === 0 && SIGLA_PUBLISHERS.has(word.toLowerCase())))) options.push(word);
        found = found.flatMap((prefix) => options.map((option) => prefix + option)).slice(0, 512);
      });
      found.map(normSigla).filter((sigla) => sigla.length > 1).forEach((sigla) => out.add(sigla));
    });
  });
  return out;
}

// usual: siglas people really use (capes_data.json and siglas.json). all: the usual ones plus those read off the name.
function siglasOf(row, kind) {
  const extra = (kind === 'journal' ? siglasExtra.revistas?.[row.issn] : siglasExtra.conferencias?.[row.sigla]) ?? [];
  const usual = [row.sigla, ...extra].filter(Boolean);
  const all = kind === 'journal' ? siglasFromName(row.name) : new Set();
  usual.forEach((sigla) => {
    all.add(normSigla(sigla));
    String(sigla).split('/').forEach((piece) => all.add(normSigla(piece)));
    const bare = String(sigla).replace(/^(ACM|IEEE)[\s-]+/i, '');
    all.add(normSigla(bare));
    const publisher = String(row.name ?? '').match(/\b(ACM|IEEE|IET|SIAM)\b/);
    if (publisher) all.add(normSigla(`${publisher[1]} ${bare}`));
  });
  all.delete('');
  return { usual: usual.map(normSigla), all };
}

const isSigla = (row, term) => row.siglas.all.has(normSigla(term));

function matchesTerm(row, term) {
  if (row.search.includes(term) || isSigla(row, term)) return true;
  const sigla = normSigla(term);
  return sigla.length > 2 && row.siglas.usual.some((usual) => usual.startsWith(sigla)); // still typing
}

function normalizeRows(rows, kind) {
  return (rows ?? []).map((row, index) => {
    const out = {
      ...row,
      _id: index,
      _kind: kind,
      areas: Array.isArray(row.areas) ? row.areas : [],
      estrato: row.estrato || 'NC',
    };
    out.areas_str = out.areas.map(areaLabel).join(', ');
    out.level = levelOf(out, kind);
    out.change = changeOf(out);
    out.metric = kind === 'journal'
      ? Math.max(Number(row.percentile ?? -1), Number(row.percentile_wos ?? -1))
      : Number(row.h5 ?? -1);
    const issns = Array.isArray(row.issns) ? row.issns : [];
    out.search = [row.name, row.sigla, row.issn, ...issns, ...issns.map((i) => String(i).replace('-', '')),
      out.areas_str, out.areas.join(' '), row.partner_journal].filter(Boolean).join(' ').toLowerCase();
    out.siglas = siglasOf(row, kind);
    if (kind === 'conference') {
      out.prazo = prazoOf(row.sigla);
      out.deadlineInfo = deadlineInfo(out);
      out.deadline_ts = out.deadlineInfo ? out.deadlineInfo.date.getTime() : null;
    } else {
      out.tempo = responseOf(out);
      out.response = out.tempo && Number.isFinite(Number(out.tempo.days)) ? Number(out.tempo.days) : null;
      out.aa = accessOf(out);
    }
    return out;
  });
}

// ---------- filtering and sorting ----------

function filterState(kind) {
  const view = views[kind];
  return {
    q: view.controls.search.value,
    areas: [...view.areas],
    estratos: [...view.estratos],
    level: view.controls.level.value,
    change: view.controls.change.value,
    deadline: view.controls.deadline ? view.controls.deadline.value : '',
    response: view.controls.response ? view.controls.response.value : '',
    access: view.controls.access ? view.controls.access.value : '',
  };
}

function matchesDeadline(row, filter) {
  if (!filter) return true;
  if (filter === 'none') return !row.deadline_ts;
  if (!row.deadline_ts) return false;
  if (filter === 'open') return true;
  if (filter === 'confirmed') return row.deadlineInfo?.status === 'confirmado';
  return daysUntil(new Date(row.deadline_ts)) <= Number(filter);
}

function matchesResponse(row, filter) {
  if (!filter) return true;
  if (filter === 'none') return row.response == null;
  if (row.response == null) return false;
  if (filter === 'known') return true;
  return row.response <= Number(filter);
}

function matchesAccess(row, filter) {
  if (!filter) return true;
  const aa = row.aa;
  if (filter === 'check') return !aa || aa.oa === '?' || aa.isento === null;
  if (!aa) return false;
  if (filter === 'free') return (aa.oa === 'aberto' || aa.oa === 'hibrido') && (aa.isento === true || aa.taxa === 'sem taxa');
  if (filter === 'waiver') return aa.isento === true;
  if (filter === 'open') return aa.oa === 'aberto';
  if (filter === 'open-fee') return aa.oa === 'aberto' && aa.isento === false && aa.taxa !== 'sem taxa';
  if (filter === 'not-open') return aa.oa === 'hibrido' || aa.oa === 'nao';
  return true;
}

function matchesLevel(row, level) {
  if (!level) return true;
  if (level === 'phd') return row.level.phd;
  if (level === 'msc') return row.level.msc === 'yes';
  if (level === 'msc-case') return row.level.msc !== 'no';
  return true;
}

function filteredRows(kind) {
  const view = views[kind];
  const state = filterState(kind);
  const terms = state.q.toLowerCase().split(',').map((term) => term.trim()).filter(Boolean);
  const { key, dir } = view.sort;
  const bySigla = new Set(terms.length ? view.rows.filter((row) => terms.some((term) => isSigla(row, term))) : []);

  return view.rows.filter((row) => (terms.length === 0 || terms.some((term) => matchesTerm(row, term)))
    && (state.areas.length === 0 || row.areas.some((area) => state.areas.includes(area)))
    && (state.estratos.length === 0 || state.estratos.includes(row.estrato))
    && matchesLevel(row, state.level)
    && (!state.change || row.change === state.change)
    && matchesDeadline(row, state.deadline)
    && matchesResponse(row, state.response)
    && matchesAccess(row, state.access))
    .sort((a, b) => {
      // Whoever has the sigla that was typed comes first, whatever the sorting column.
      if (bySigla.has(a) !== bySigla.has(b)) return bySigla.has(a) ? -1 : 1;
      let cmp;
      if (key === 'deadline' || key === 'response') {
        // Soonest deadline / fastest answer first; venues without a value always go last.
        const field = key === 'deadline' ? 'deadline_ts' : 'response';
        if (a[field] == null || b[field] == null) return ((a[field] == null) - (b[field] == null)) || (rank(a.estrato) - rank(b.estrato));
        cmp = a[field] - b[field];
      } else if (key === 'estrato') cmp = (rank(a.estrato) - rank(b.estrato)) || (b.metric - a.metric);
      else if (key === 'name' || key === 'sigla') cmp = String(a[key] ?? '').localeCompare(String(b[key] ?? ''), 'pt', { sensitivity: 'base' });
      else cmp = Number(b[key] ?? -1) - Number(a[key] ?? -1); // numbers: highest first
      return cmp * dir || String(a.name).localeCompare(String(b.name));
    });
}

// ---------- small renderers ----------

function badge(estrato) {
  if (!estrato) return '';
  const color = ESTRATO_COLORS[estrato] ?? '#C9CDD2';
  return `<span class="badge" style="background:${color}">${escapeHtml(estrato)}</span>`;
}

function levelBadges(row) {
  if (row.level.workshop) return '<span class="lvl lvl-no" title="Workshops não contam para o nosso grupo">workshop</span>';
  if (row.level.semSelo) return '<span class="lvl lvl-no" title="Fora dos critérios do grupo por práticas editoriais: veja os alertas">fora do grupo</span>';
  const out = [];
  if (row.level.phd) out.push('<span class="lvl lvl-phd" title="Conta para doutorado">Doutorado</span>');
  if (row.level.msc === 'yes') out.push('<span class="lvl lvl-msc" title="Conta para mestrado">Mestrado</span>');
  if (row.level.msc === 'case') out.push('<span class="lvl lvl-msc-case" title="Mestrado: A3, caso a caso com o orientador">Mestrado?</span>');
  return out.length ? out.join(' ') : '<span class="lvl-none" title="Não conta pelas regras do nosso grupo">—</span>';
}

function tags(row) {
  const out = [];
  if (row.change === 'up') out.push(`<span class="tag tag-up" title="Subiu desde a lista anterior (era ${escapeHtml(row.estrato_prev)})">↑ de ${escapeHtml(row.estrato_prev)}</span>`);
  if (row.change === 'down') out.push(`<span class="tag tag-down" title="Caiu desde a lista anterior (era ${escapeHtml(row.estrato_prev)})">↓ de ${escapeHtml(row.estrato_prev)}</span>`);
  if (row.change === 'added') out.push('<span class="tag tag-added" title="Entrou na nossa lista em dez/2026 (não quer dizer que é novo na CAPES)">entrou</span>');
  if (row.status === 'não verificado') out.push('<span class="tag tag-warn" title="Não encontrado nos dados atuais: valor antigo, confira antes de usar">não verificado</span>');
  if ((row.flags ?? []).length) out.push(`<span class="tag tag-warn" title="${escapeHtml(row.flags.join('\n'))}">conferir</span>`);
  if (row.estrato_sbc_max) out.push(`<span class="tag" title="Periódico da SBC: pode subir até ${escapeHtml(row.estrato_sbc_max)} (decisão da comissão)">SBC ↑${escapeHtml(row.estrato_sbc_max)}</span>`);
  return out.join(' ');
}

function statusTag(status) {
  return status === 'confirmado'
    ? '<span class="tag tag-ok">confirmado</span>'
    : '<span class="tag tag-est">estimado</span>';
}

function num(value) {
  return value == null || value === '' ? '' : escapeHtml(value);
}

function link(url, label) {
  return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)} ↗</a>` : '';
}

function venueLinks(row, kind) {
  const name = row.name ?? '';
  const out = [];
  if (kind === 'journal') out.push(link(row.scopus_url, 'Scopus'));
  else out.push(link(row.scholar_url, 'Google Scholar Metrics'));
  out.push(link(`https://dblp.org/search/venue?q=${encodeURIComponent(kind === 'conference' && row.sigla ? row.sigla : name)}`, 'DBLP'));
  out.push(link(`https://www.google.com/search?q=${encodeURIComponent(`${kind === 'conference' ? `${row.sigla ?? ''} ` : ''}${name} official website`)}`, 'Buscar o site'));
  return out.filter(Boolean).join(' · ');
}

function list(items) {
  const clean = (items ?? []).filter(Boolean);
  return clean.length ? `<ul>${clean.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
}

function detailHtml(row, kind) {
  const facts = [];
  if (row.estrato_prev) facts.push(`Lista anterior: ${row.estrato_prev}`);
  if (row.qualis_2021_2024) facts.push(`Qualis oficial 2021–2024: ${row.qualis_2021_2024}`);
  if (kind === 'journal') {
    if (row.publisher) facts.push(`Editora: ${row.publisher}`);
    if (row.category) facts.push(`Melhor categoria no Scopus: ${row.category}`);
    if (row.estrato_sbc_max) facts.push(`Periódico da SBC: pode subir até ${row.estrato_sbc_max} (decisão da comissão)`);
    if ((row.issns ?? []).length > 1) facts.push(`ISSNs: ${row.issns.join(', ')}`);
  } else {
    if (row.h5_source) facts.push(`Fonte do h5: ${row.h5_source}`);
    if ((row.ces ?? []).length) facts.push(`Comissões da SBC: ${row.ces.join(', ')}`);
    if (row.sbc_event) facts.push(`Evento da SBC${row.editions ? `, ${row.editions} edições` : ''}`);
    if (row.partner_journal) facts.push(`Periódico parceiro: ${row.partner_journal} (${row.partner_estrato ?? '—'})`);
    if (row.workshop) facts.push('Workshop: não conta para o nosso grupo');
  }

  const extra = kind === 'conference' ? deadlineDetail(row) : `${accessDetail(row)}${responseDetail(row)}`;

  let history = '';
  if (kind === 'journal' && Array.isArray(row.history) && row.history.length) {
    history = `<p class="detail-label">Percentil no Scopus por ano</p><p class="history">${row.history.map(([year, pct, estrato, complete]) =>
      `<span>${escapeHtml(year)}: ${escapeHtml(pct)} → ${escapeHtml(estrato)}${complete ? '' : ' <em>(ano em andamento)</em>'}</span>`).join('')}</p>`;
  }

  return `
    <div class="detail">
      <div>
        <p class="detail-label">Como o estrato foi calculado</p>
        ${list(row.notes) || '<p class="caption">Sem notas de cálculo.</p>'}
        ${history}
        ${extra}
      </div>
      <div>
        ${row.flags?.length ? `<p class="detail-label warn">Confira antes de usar</p>${list(row.flags)}` : ''}
        ${facts.length ? `<p class="detail-label">Detalhes</p>${list(facts)}` : ''}
        <p class="detail-label">Links</p><p>${venueLinks(row, kind)}</p>
      </div>
    </div>`;
}

function sourceLink(id) {
  const source = (prazosMeta?.sources ?? []).find((s) => s.id === id);
  return source ? link(source.url, source.name) : escapeHtml(id ?? '');
}

const periodText = (period) => (period === 2 ? 'dois anos depois (evento bienal)' : 'um ano depois');

// Where the date in the "Próximo prazo" column came from. Shown only when the row is expanded.
function deadlineDetail(row) {
  const info = row.deadlineInfo;
  const p = row.prazo;
  let html = '<p class="detail-label">De onde vem o prazo</p>';
  if (!info) {
    html += '<p>Não há prazo nas bases abertas de prazos nem na lista anterior. Procure no site da conferência.</p>';
  } else if (info.basis === 'base') {
    html += `<p><strong>Confirmado.</strong> A próxima edição (${escapeHtml(p.next.edition.year ?? '')}) já está na base aberta ${sourceLink(p.source)}`
      + `${prazosMeta?.generated ? `, consultada em ${escapeHtml(formatDate(String(prazosMeta.generated).slice(0, 10)))}` : ''}. `
      + 'A data está no seu fuso horário. Confira sempre no site da conferência antes de planejar a submissão.</p>';
  } else if (info.basis === 'ultimo') {
    html += `<p><strong>Estimado.</strong> A próxima edição ainda não foi anunciada nas bases abertas. Repetimos o último prazo conhecido `
      + `(${escapeHtml(deadlineLabel(p.last.label))}, edição ${escapeHtml(p.last.edition.year ?? '')}: ${escapeHtml(fmtDay(p.last.date))}) ${periodText(info.period)}. `
      + `Fonte do último prazo: ${sourceLink(p.source)}. O prazo real pode mudar algumas semanas.</p>`;
  } else {
    html += `<p><strong>Estimado.</strong> A conferência não está nas bases abertas de prazos. Repetimos a data anotada na lista anterior `
      + `(“${escapeHtml(row.submission)}”) ${periodText(info.period)}. O prazo real pode mudar algumas semanas.</p>`;
  }
  if (!p && row.event_date) html += `<p class="caption">Evento (lista anterior): ${escapeHtml(row.event_date)}</p>`;

  if (p?.edition) {
    const { edition } = p;
    const items = (edition.deadlines ?? []).map((d) => {
      const date = new Date(d.utc);
      const when = `${fmtDateTime(date)} (${d.local} ${d.tz} no horário da conferência)`;
      return `${deadlineLabel(d.label)}${d.comment ? ` — ${d.comment}` : ''}: ${when}${date < today ? ' · já passou' : ''}`;
    });
    const where = [edition.date, edition.place].filter(Boolean).join(' · ');
    html += `<p class="detail-label">Prazos da edição ${escapeHtml(edition.year ?? '')}</p>${list(items)}`
      + `${where ? `<p>Evento: ${escapeHtml(where)}</p>` : ''}`
      + `<p>${link(edition.link, 'Site da conferência')}</p>`;
  }
  return html;
}

// Where the value in the "1ª resposta" column came from. Shown only when the row is expanded.
function responseDetail(row) {
  const t = row.tempo;
  let html = '<p class="detail-label">De onde vem o tempo de 1ª resposta</p>';
  if (!t) {
    return `${html}<p>A editora não informa esse tempo, ou ainda não o coletamos. Veja no site do periódico.</p>`;
  }
  const stat = t.stat ? ` (${escapeHtml(t.stat)})` : '';
  const head = t.status === 'confirmado'
    ? `<strong>Confirmado.</strong> Informado pela própria editora (${escapeHtml(t.source ?? '')})`
    : `<strong>Estimado.</strong> ${escapeHtml(t.source ?? 'Fonte externa')}`;
  html += `<p>${head}: <em>${escapeHtml(t.metric ?? '')}</em>${stat} = ${escapeHtml(t.days)} dias`
    + `${t.period ? `, período ${escapeHtml(t.period)}` : ''}`
    + `${t.retrieved ? `. Consultado em ${escapeHtml(formatDate(t.retrieved))}` : ''}.</p>`;
  if (t.note) html += `<p>${escapeHtml(t.note)}</p>`;
  html += '<p class="caption">A 1ª resposta inclui as rejeições sem revisão (desk reject), que costumam sair em poucos dias; '
    + 'para artigos que vão para revisão, a espera costuma ser maior. Cada editora mede de um jeito, então compare com cuidado.</p>';
  if (t.url) html += `<p>${link(t.url, 'Página com o dado')}</p>`;
  return html;
}

function deadlineCell(row) {
  const info = row.deadlineInfo;
  if (!info) return '<span class="lvl-none">—</span>';
  return `<div class="deadline"><strong>${escapeHtml(fmtDay(info.date))}</strong> ${statusTag(info.status)}</div>`;
}

function responseCell(row) {
  if (row.response == null) return '<span class="lvl-none">—</span>';
  return `<div class="deadline"><strong>${escapeHtml(Math.round(row.response))} dias</strong> ${statusTag(row.tempo.status)}</div>`;
}

const OA_LABEL = { aberto: 'Sim', hibrido: 'Híbrido', nao: 'Não' };

// "Acesso aberto" column: is the journal open access, and does a CAPES agreement waive the fee for PUC-Rio?
function accessCell(row) {
  const aa = row.aa;
  if (!aa || aa.oa === '?') return '<span class="lvl-none" title="Sem informação sobre acesso aberto">—</span>';
  const acordo = aa.acordo ? aaMeta?.acordos?.[aa.acordo] : null;
  let tag = '';
  if (aa.isento === true) tag = `<span class="tag tag-ok" title="Taxa de acesso aberto coberta pelo acordo ${escapeHtml(acordo?.nome ?? 'da CAPES')}">isento</span>`;
  else if (aa.isento === null) tag = '<span class="tag tag-warn" title="Não sabemos se o acordo da editora cobre este periódico: veja os detalhes">conferir</span>';
  else if (aa.oa === 'aberto' && aa.taxa === 'sem taxa') tag = '<span class="tag tag-ok" title="Periódico aberto que não cobra taxa de publicação">sem taxa</span>';
  else if (aa.oa === 'aberto') tag = '<span class="tag tag-est" title="Sem acordo de isenção: o periódico pode cobrar taxa de publicação (APC)">com taxa</span>';
  const titles = { aberto: 'Totalmente aberto: todo artigo sai em acesso aberto', hibrido: 'Híbrido: assinatura, com opção de acesso aberto', nao: 'Não é totalmente aberto' };
  return `<div class="deadline"><strong title="${titles[aa.oa] ?? ''}">${OA_LABEL[aa.oa] ?? '—'}</strong> ${tag}</div>`;
}

// Details of the open access column, shown when the row is expanded.
function accessDetail(row) {
  const aa = row.aa;
  let html = '<p class="detail-label">Acesso aberto e taxa de publicação</p>';
  if (!aa || aa.oa === '?') return `${html}<p>Ainda não temos essa informação. Veja no site do periódico.</p>`;
  const what = {
    aberto: 'Periódico totalmente aberto: todo artigo sai em acesso aberto.',
    hibrido: 'Periódico híbrido: o artigo sai por assinatura, sem custo, a menos que o autor escolha o acesso aberto.',
    nao: aa.isento === null
      ? 'Não é totalmente aberto. Publicar no modo tradicional não tem custo.'
      : 'Não é totalmente aberto. Publicar no modo tradicional não tem custo; se houver opção de acesso aberto, ela é paga pelo autor.',
  }[aa.oa];
  html += `<p>${escapeHtml(what)}</p>`;
  const acordo = aa.acordo ? aaMeta?.acordos?.[aa.acordo] : null;
  if (aa.isento === true && acordo) {
    html += `<p><strong>Isento pela CAPES.</strong> O acordo ${escapeHtml(acordo.nome)} cobre a taxa de acesso aberto `
      + `para autor correspondente da PUC-Rio (${escapeHtml(acordo.datas ?? '')}).</p>`;
    if (acordo.puc !== 'confirmada') html += '<p>A PUC-Rio participa do Portal de Periódicos da CAPES. Confirme o nome dela na lista de instituições do acordo antes de contar com a isenção.</p>';
    if (acordo.nota) html += `<p>${escapeHtml(acordo.nota)}</p>`;
    if ((aaMeta?.condicoes ?? []).length) html += `<p class="detail-label">Para ter a isenção</p>${list(aaMeta.condicoes)}`;
  } else if (aa.isento === null) {
    html += `<p><strong>A conferir.</strong> ${escapeHtml(aa.nota ?? 'A editora tem acordo com a CAPES, mas este periódico não aparece na lista que consultamos.')}</p>`;
  } else if (aa.oa === 'aberto') {
    html += aa.taxa === 'sem taxa'
      ? '<p><strong>Sem taxa de publicação.</strong></p>'
      : `<p><strong>Sem acordo de isenção.</strong> O periódico pode cobrar taxa de publicação (APC)${aa.taxa && aa.taxa !== 'cobra' ? `: ${escapeHtml(aa.taxa.replace(/^cobra /, ''))}` : ''}. Confira o valor no site do periódico.</p>`;
  }
  if (aa.nota && aa.isento !== null) html += `<p>${escapeHtml(aa.nota)}</p>`;
  const links = [acordo ? link(acordo.url, 'Página do acordo') : '', link(aa.fonte, 'Onde conferimos')].filter(Boolean).join(' · ');
  if (links) html += `<p>${links}</p>`;
  html += `<p class="caption">Fonte: ${escapeHtml(aa.fonte_oa ?? '—')}. Os acordos e as listas são revistos automaticamente duas vezes por ano`
    + `${aaMeta?.generated ? ` (última revisão em ${escapeHtml(formatDate(aaMeta.generated))})` : ''}. Antes de submeter, confira na página do acordo.</p>`;
  return html;
}

function toggleCell(row) {
  const open = views[row._kind].open.has(row._id);
  return `<button type="button" class="row-toggle" aria-expanded="${open}" data-id="${row._id}" aria-label="Mostrar detalhes de ${escapeHtml(row.name)}"><span aria-hidden="true">${open ? '▾' : '▸'}</span></button>`;
}

// ---------- tables ----------

function renderJournals() {
  const view = views.journal;
  const filtered = filteredRows('journal');
  byId('journal-caption').textContent = `${filtered.length} de ${view.rows.length} periódicos`;
  byId('journal-body').innerHTML = filtered.length ? filtered.map((row) => {
    const open = view.open.has(row._id);
    return `
    <tr class="row${open ? ' open' : ''}" data-id="${row._id}">
      <td data-label="Periódico" class="name-cell"><div class="name-wrap">${toggleCell(row)}<span>${escapeHtml(row.name)} ${tags(row)}</span></div></td>
      <td data-label="ISSN">${escapeHtml(row.issn)}</td>
      <td data-label="Scopus %">${num(row.percentile)}</td>
      <td data-label="WoS %">${num(row.percentile_wos)}</td>
      <td data-label="Estrato">${badge(row.estrato)}</td>
      <td data-label="Conta para" class="level-cell">${levelBadges(row)}</td>
      <td data-label="Áreas" class="areas-cell">${escapeHtml(row.areas_str)}</td>
      <td data-label="Acesso aberto" class="when-cell">${accessCell(row)}</td>
      <td data-label="1ª resposta" class="when-cell">${responseCell(row)}</td>
    </tr>${open ? `<tr class="detail-row"><td colspan="9">${detailHtml(row, 'journal')}</td></tr>` : ''}`;
  }).join('') : '<tr><td class="empty" colspan="9">Nenhum periódico com esses filtros.</td></tr>';
  updateSortButtons('journal');
}

function renderConferences() {
  const view = views.conference;
  const filtered = filteredRows('conference');
  byId('conference-caption').textContent = `${filtered.length} de ${view.rows.length} conferências`;
  byId('conference-body').innerHTML = filtered.length ? filtered.map((row) => {
    const open = view.open.has(row._id);
    return `
    <tr class="row${open ? ' open' : ''}" data-id="${row._id}">
      <td data-label="Sigla" class="name-cell"><div class="name-wrap">${toggleCell(row)}<strong>${escapeHtml(row.sigla)}</strong></div></td>
      <td data-label="Conferência" class="conf-cell">${escapeHtml(row.name)} ${tags(row)}${row.partner_journal ? `<div class="sub">via periódico: ${escapeHtml(row.partner_journal)} (${escapeHtml(row.partner_estrato ?? '—')})</div>` : ''}</td>
      <td data-label="h5">${num(row.h5)}</td>
      <td data-label="CE-SBC">${escapeHtml(row.ce_sbc ?? '')}</td>
      <td data-label="Estrato">${badge(row.estrato)}</td>
      <td data-label="Conta para" class="level-cell">${levelBadges(row)}</td>
      <td data-label="Áreas" class="areas-cell">${escapeHtml(row.areas_str)}</td>
      <td data-label="Próximo prazo" class="when-cell">${deadlineCell(row)}</td>
    </tr>${open ? `<tr class="detail-row"><td colspan="8">${detailHtml(row, 'conference')}</td></tr>` : ''}`;
  }).join('') : '<tr><td class="empty" colspan="8">Nenhuma conferência com esses filtros.</td></tr>';
  updateSortButtons('conference');
}

const render = (kind) => (kind === 'journal' ? renderJournals() : renderConferences());

function updateSortButtons(kind) {
  const { key, dir } = views[kind].sort;
  document.querySelectorAll(`.sort[data-view="${kind}"]`).forEach((button) => {
    const active = button.dataset.key === key;
    // Text columns, estrato (A1 first), deadline and response time go up with dir 1; numeric columns show the highest first with dir 1.
    const numeric = !['name', 'sigla', 'estrato', 'deadline', 'response'].includes(button.dataset.key);
    const ascending = numeric ? dir === -1 : dir === 1;
    button.closest('th').setAttribute('aria-sort', active ? (ascending ? 'ascending' : 'descending') : 'none');
    button.dataset.dir = active ? (ascending ? '▲' : '▼') : '';
  });
}

// ---------- multi-select ----------

function createMultiSelect({ rootId, options, selected, placeholder, emptyMessage = 'Nenhuma opção encontrada.', label = (v) => v, onChange }) {
  const root = byId(rootId);
  if (!root) throw new Error(`Multi-select "${rootId}" was not found.`);

  const trigger = root.querySelector('.multi-select-trigger');
  const valuesContainer = root.querySelector('.multi-select-values');
  const menu = root.querySelector('.multi-select-menu');
  const searchInput = root.querySelector('.multi-select-search');
  const optionsContainer = root.querySelector('.multi-select-options');
  let resizeFrame = null;

  const closeMenu = () => {
    root.classList.remove('open');
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  };

  // The remove "x" sits inside the trigger button, so it is a span with role=button (buttons cannot be nested).
  const tagHtml = (value) => `
    <span class="multi-select-tag">
      <span class="multi-select-tag-label">${escapeHtml(label(value))}</span>
      <span role="button" tabindex="0" class="multi-select-tag-remove" data-remove-value="${escapeHtml(value)}" aria-label="Remover ${escapeHtml(label(value))}">×</span>
    </span>
  `;

  const bindTagRemoval = () => {
    valuesContainer.querySelectorAll('[data-remove-value]').forEach((button) => {
      const remove = (event) => {
        event.stopPropagation();
        event.preventDefault();
        selected.delete(button.dataset.removeValue);
        refresh();
        onChange();
      };
      button.addEventListener('click', remove);
      button.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') remove(event); });
    });
  };

  const renderSelectedValues = () => {
    const selectedValues = [...selected];

    if (selectedValues.length === 0) {
      valuesContainer.innerHTML = `<span class="multi-select-placeholder">${escapeHtml(placeholder)}</span>`;
      return;
    }

    // Render every tag briefly so their real widths can be measured.
    valuesContainer.innerHTML = selectedValues.map(tagHtml).join('');

    requestAnimationFrame(() => {
      const tagEls = [...valuesContainer.querySelectorAll('.multi-select-tag')];
      const tagWidths = tagEls.map((tag) => tag.getBoundingClientRect().width);
      const availableWidth = valuesContainer.clientWidth;
      const gap = 6;

      const summaryProbe = document.createElement('span');
      summaryProbe.className = 'multi-select-summary multi-select-summary-probe';
      summaryProbe.textContent = `+${selectedValues.length}`;
      valuesContainer.appendChild(summaryProbe);
      const summaryWidth = summaryProbe.getBoundingClientRect().width;
      summaryProbe.remove();

      let visibleCount = selectedValues.length;

      for (let count = selectedValues.length; count >= 0; count -= 1) {
        const tagsWidth = tagWidths.slice(0, count).reduce((sum, width) => sum + width, 0);
        const tagsGaps = Math.max(0, count - 1) * gap;
        const hasHidden = count < selectedValues.length;
        const summarySpace = hasHidden ? summaryWidth + (count > 0 ? gap : 0) : 0;

        if (tagsWidth + tagsGaps + summarySpace <= availableWidth) {
          visibleCount = count;
          break;
        }
      }

      const hiddenCount = selectedValues.length - visibleCount;
      valuesContainer.innerHTML = selectedValues.slice(0, visibleCount).map(tagHtml).join('');

      if (hiddenCount > 0) {
        valuesContainer.insertAdjacentHTML(
          'beforeend',
          `<span class="multi-select-summary" title="${escapeHtml(selectedValues.map(label).join(', '))}">+${hiddenCount}</span>`,
        );
      }

      bindTagRemoval();
    });
  };

  const renderOptions = () => {
    const query = searchInput ? searchInput.value.trim().toLowerCase() : '';
    const filteredOptions = options.filter((option) => `${option} ${label(option)}`.toLowerCase().includes(query));

    if (filteredOptions.length === 0) {
      optionsContainer.innerHTML = `<div class="multi-select-empty">${escapeHtml(emptyMessage)}</div>`;
      return;
    }

    optionsContainer.innerHTML = filteredOptions.map((option) => `
      <label class="multi-select-option">
        <input type="checkbox" value="${escapeHtml(option)}" ${selected.has(option) ? 'checked' : ''} />
        <span>${escapeHtml(label(option))}</span>
      </label>
    `).join('');

    optionsContainer.querySelectorAll('input[type="checkbox"]').forEach((checkbox) => {
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(checkbox.value);
        else selected.delete(checkbox.value);
        renderSelectedValues();
        onChange();
      });
    });
  };

  function refresh() {
    renderSelectedValues();
    renderOptions();
  }

  const openMenu = () => {
    root.classList.add('open');
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    if (searchInput) {
      searchInput.value = '';
      searchInput.focus();
    }
    renderOptions();
  };

  trigger.addEventListener('click', () => {
    if (menu.hidden) openMenu();
    else closeMenu();
  });

  if (searchInput) searchInput.addEventListener('input', renderOptions);
  menu.addEventListener('click', (event) => event.stopPropagation());

  document.addEventListener('click', (event) => {
    if (!root.contains(event.target)) closeMenu();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !menu.hidden) { closeMenu(); trigger.focus(); }
  });

  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(renderSelectedValues);
    });
    observer.observe(valuesContainer);
  }

  refresh();
  return { refresh };
}

// ---------- area shortcuts ----------

function renderPresets(kind) {
  const view = views[kind];
  const container = byId(`${kind}-presets`);
  container.innerHTML = '<span class="caption">Atalhos de área:</span> ' + AREA_PRESETS.map((preset, index) => {
    const present = preset.areas.filter((area) => areas.includes(area));
    const active = present.length > 0 && present.every((area) => view.areas.has(area));
    return `<button type="button" class="chip${active ? ' active' : ''}" aria-pressed="${active}" data-preset="${index}" title="${escapeHtml(present.map(areaLabel).join(', '))}">${escapeHtml(preset.label)}</button>`;
  }).join('');
}

function togglePreset(kind, index) {
  const view = views[kind];
  const present = AREA_PRESETS[index].areas.filter((area) => areas.includes(area));
  const active = present.every((area) => view.areas.has(area));
  present.forEach((area) => (active ? view.areas.delete(area) : view.areas.add(area)));
  view.controls.areaSelect.refresh();
  onFiltersChanged(kind);
}

// ---------- URL (filters are kept in the address, so a filtered view can be shared) ----------

function activeTabName() {
  const panel = document.querySelector('.tab-panel.active');
  return Object.keys(TAB_NAMES).find((name) => TAB_NAMES[name] === panel?.id) ?? 'journals';
}

function buildHash() {
  const params = new URLSearchParams();
  const tab = activeTabName();
  if (tab !== 'journals') params.set('tab', tab);
  Object.entries(views).forEach(([kind, view]) => {
    const p = view.prefix;
    const state = filterState(kind);
    if (state.q) params.set(`${p}q`, state.q);
    if (state.areas.length) params.set(`${p}area`, state.areas.join('|'));
    if (state.estratos.length) params.set(`${p}estrato`, state.estratos.join('|'));
    if (state.level) params.set(`${p}level`, state.level);
    if (state.change) params.set(`${p}change`, state.change);
    if (state.deadline) params.set(`${p}deadline`, state.deadline);
    if (state.response) params.set(`${p}resp`, state.response);
    if (state.access) params.set(`${p}oa`, state.access);
    if (view.sort.key !== 'estrato' || view.sort.dir !== 1) params.set(`${p}sort`, `${view.sort.key}${view.sort.dir === 1 ? '' : '-desc'}`);
  });
  const text = params.toString();
  return text ? `#${text}` : '';
}

function writeHash() {
  const hash = buildHash();
  lastHash = hash;
  if (hash !== window.location.hash) {
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
  }
}

function readHash() {
  const raw = window.location.hash.slice(1);
  if (raw && !raw.includes('=')) return false; // in-page anchor, not filters
  const params = new URLSearchParams(raw);
  Object.entries(views).forEach(([kind, view]) => {
    const p = view.prefix;
    view.controls.search.value = params.get(`${p}q`) ?? '';
    view.areas.clear();
    (params.get(`${p}area`) ?? '').split('|').filter((area) => areas.includes(area)).forEach((area) => view.areas.add(area));
    view.estratos.clear();
    (params.get(`${p}estrato`) ?? '').split('|').filter((e) => ESTRATO_ORDER.includes(e)).forEach((e) => view.estratos.add(e));
    const setSelect = (select, value) => { select.value = [...select.options].some((o) => o.value === value) ? value : ''; };
    setSelect(view.controls.level, params.get(`${p}level`) ?? '');
    setSelect(view.controls.change, params.get(`${p}change`) ?? '');
    if (view.controls.deadline) setSelect(view.controls.deadline, params.get(`${p}deadline`) ?? '');
    if (view.controls.response) setSelect(view.controls.response, params.get(`${p}resp`) ?? '');
    if (view.controls.access) setSelect(view.controls.access, params.get(`${p}oa`) ?? '');
    const sort = params.get(`${p}sort`);
    if (sort) {
      const key = sort.replace(/-desc$/, '');
      view.sort = { key, dir: sort.endsWith('-desc') ? -1 : 1 };
    } else view.sort = { key: 'estrato', dir: 1 };
    view.controls.areaSelect.refresh();
    view.controls.estratoSelect.refresh();
    renderPresets(kind);
  });
  activateTab(TAB_NAMES[params.get('tab')] ?? TAB_NAMES.journals, false);
  return true;
}

function onFiltersChanged(kind) {
  renderPresets(kind);
  render(kind);
  writeHash();
}

// ---------- CSV ----------

function csvValue(value) {
  const text = Array.isArray(value) ? value.join('; ') : String(value ?? '');
  return /[",\n;]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function downloadCsv(kind) {
  const rows = filteredRows(kind);
  const yes = (value) => (value ? 'sim' : '');
  const msc = (row) => ({ yes: 'sim', case: 'caso a caso', no: '' }[row.level.msc]);
  const change = (row) => ({ up: 'subiu', down: 'caiu', added: 'entrou', same: 'igual' }[row.change] ?? '');
  const areasPt = (row) => row.areas.map(areaLabel);
  const columns = kind === 'journal'
    ? [['Periódico', (r) => r.name], ['ISSN', (r) => r.issn], ['Todos os ISSNs', (r) => r.issns], ['Percentil Scopus', (r) => r.percentile],
      ['Percentil WoS', (r) => r.percentile_wos], ['Estrato', (r) => r.estrato], ['Conta para doutorado', (r) => yes(r.level.phd)],
      ['Conta para mestrado', msc], ['Mudança', change], ['Estrato anterior', (r) => r.estrato_prev], ['Áreas', areasPt],
      ['Editora', (r) => r.publisher],
      ['Acesso aberto', (r) => ({ aberto: 'sim', hibrido: 'híbrido', nao: 'não' }[r.aa?.oa] ?? '')],
      ['Isenção de taxa (PUC-Rio)', (r) => (r.aa?.isento === true ? 'isento' : r.aa?.isento === null ? 'conferir' : (r.aa?.taxa === 'sem taxa' ? 'sem taxa' : ''))],
      ['Acordo', (r) => (r.aa?.acordo && r.aa.isento === true ? aaMeta?.acordos?.[r.aa.acordo]?.nome ?? r.aa.acordo : '')],
      ['1ª resposta (dias)', (r) => r.response ?? ''], ['1ª resposta: situação', (r) => r.tempo?.status ?? ''],
      ['1ª resposta: fonte', (r) => r.tempo?.url ?? ''], ['Como foi calculado', (r) => r.notes], ['Scopus', (r) => r.scopus_url]]
    : [['Sigla', (r) => r.sigla], ['Conferência', (r) => r.name], ['h5', (r) => r.h5], ['CE-SBC', (r) => r.ce_sbc],
      ['Estrato', (r) => r.estrato], ['Periódico parceiro', (r) => r.partner_journal], ['Conta para doutorado', (r) => yes(r.level.phd)],
      ['Conta para mestrado', msc], ['Workshop', (r) => yes(r.workshop)], ['Mudança', change], ['Estrato anterior', (r) => r.estrato_prev],
      ['Áreas', areasPt],
      ['Próximo prazo', (r) => (r.deadlineInfo ? r.deadlineInfo.date.toISOString().slice(0, 10) : '')],
      ['Prazo: situação', (r) => r.deadlineInfo?.status ?? ''],
      ['Evento', (r) => r.prazo?.edition?.date ?? r.event_date], ['Local', (r) => r.prazo?.edition?.place ?? ''],
      ['Site da conferência', (r) => r.prazo?.edition?.link ?? ''], ['Submissão (lista anterior)', (r) => (r.prazo ? '' : r.submission)],
      ['Como foi calculado', (r) => r.notes], ['Google Scholar', (r) => r.scholar_url]];
  const lines = [columns.map(([title]) => csvValue(title)).join(','), ...rows.map((row) => columns.map(([, get]) => csvValue(get(row))).join(','))];
  const blob = new Blob([`﻿${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `capes-${kind === 'journal' ? 'periodicos' : 'conferencias'}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyLink(button) {
  writeHash();
  const original = button.textContent;
  try {
    await navigator.clipboard.writeText(window.location.href);
    button.textContent = 'Link copiado ✓';
  } catch {
    window.prompt('Copie este link:', window.location.href);
  }
  setTimeout(() => { button.textContent = original; }, 1800);
}

function clearFilters(kind) {
  const view = views[kind];
  view.controls.search.value = '';
  view.areas.clear();
  view.estratos.clear();
  view.controls.level.value = '';
  view.controls.change.value = '';
  if (view.controls.deadline) view.controls.deadline.value = '';
  if (view.controls.response) view.controls.response.value = '';
  if (view.controls.access) view.controls.access.value = '';
  view.sort = { key: 'estrato', dir: 1 };
  view.controls.areaSelect.refresh();
  view.controls.estratoSelect.refresh();
  onFiltersChanged(kind);
}

// ---------- charts (Plotly is only downloaded when the Overview tab is opened) ----------

function loadPlotly() {
  if (typeof Plotly !== 'undefined') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = PLOTLY_URL;
    script.onload = resolve;
    script.onerror = () => { script.remove(); reject(new Error('Plotly failed to load')); };
    document.head.appendChild(script);
  });
}

function distributionData(rows) {
  const counts = Object.fromEntries(ESTRATO_ORDER.map((item) => [item, 0]));
  rows.forEach((row) => { if (row.estrato in counts) counts[row.estrato] += 1; });
  const categories = ESTRATO_ORDER.filter((item) => counts[item] > 0);
  return { categories, values: categories.map((item) => counts[item]) };
}

function areaData(rows) {
  const counts = {};
  rows.forEach((row) => row.areas.forEach((area) => { counts[area] = (counts[area] ?? 0) + 1; }));
  return Object.entries(counts).sort((a, b) => b[1] - a[1]);
}

function chartLayout(title, height) {
  return { title: { text: title, font: { family: 'Fraunces', size: 16, color: '#ECEEF1' } }, height,
    margin: { l: 70, r: 35, t: 50, b: 35 }, paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
    font: { family: 'Inter', color: '#9AA3AD' }, xaxis: { gridcolor: '#2C333D', zeroline: false },
    yaxis: { automargin: true, autorange: 'reversed' }, showlegend: false };
}

function plotDistribution(elementId, rows, title) {
  const { categories, values } = distributionData(rows);
  Plotly.newPlot(elementId, [{ x: values, y: categories, type: 'bar', orientation: 'h',
    marker: { color: categories.map((item) => ESTRATO_COLORS[item]) }, text: values, textposition: 'outside', cliponaxis: false,
    hovertemplate: '%{y}: %{x} veículos<extra></extra>' }], chartLayout(title, 300), { responsive: true, displayModeBar: false });
}

function plotAreas(elementId, rows, title) {
  const entries = areaData(rows);
  Plotly.newPlot(elementId, [{ x: entries.map(([, count]) => count), y: entries.map(([area]) => areaLabel(area)), type: 'bar', orientation: 'h',
    marker: { color: '#D6A93E' }, text: entries.map(([, count]) => count), textposition: 'outside', cliponaxis: false,
    hovertemplate: '%{y}: %{x}<extra></extra>' }], chartLayout(title, 420), { responsive: true, displayModeBar: false });
}

async function renderCharts() {
  if (chartsState !== 'idle' || !views.journal.rows.length) return;
  chartsState = 'loading';
  const status = byId('chart-status');
  status.textContent = 'Carregando gráficos…';
  try {
    await loadPlotly();
    plotDistribution('journal-distribution', views.journal.rows, 'Periódicos por estrato');
    plotDistribution('conference-distribution', views.conference.rows, 'Conferências por estrato');
    plotAreas('journal-areas', views.journal.rows, 'Periódicos por área');
    plotAreas('conference-areas', views.conference.rows, 'Conferências por área');
    status.textContent = '';
    chartsState = 'done';
  } catch (error) {
    status.textContent = 'Não foi possível carregar os gráficos (sem conexão com cdn.plot.ly). As tabelas continuam funcionando.';
    chartsState = 'idle';
    console.error(error);
  }
}

// ---------- tabs ----------

function activateTab(panelId, updateHash = true) {
  const button = document.querySelector(`.tab[data-tab="${panelId}"]`);
  if (!button) return;
  document.querySelectorAll('.tab').forEach((tab) => { tab.classList.remove('active'); tab.setAttribute('aria-selected', 'false'); });
  document.querySelectorAll('.tab-panel').forEach((panel) => { panel.classList.remove('active'); panel.hidden = true; });
  button.classList.add('active');
  button.setAttribute('aria-selected', 'true');
  const panel = byId(panelId);
  panel.classList.add('active');
  panel.hidden = false;
  if (panelId === 'overview-panel') renderCharts();
  if (updateHash && views.journal.controls.search) writeHash();
}

function setupTabs() {
  document.querySelectorAll('.tab').forEach((button) => button.addEventListener('click', () => activateTab(button.dataset.tab)));
  // The flowchart index scrolls inside the page instead of changing the address (which holds the filters).
  document.querySelectorAll('.guide-links a').forEach((a) => a.addEventListener('click', (event) => {
    event.preventDefault();
    document.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

// ---------- data notice ----------

function formatDate(iso) {
  const date = new Date(`${iso}T12:00:00`);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
}

function renderMeta() {
  if (!meta.generated) return;
  const generated = new Date(`${meta.generated}T12:00:00`);
  const nextYear = generated.getMonth() < 7 ? generated.getFullYear() : generated.getFullYear() + 1; // update every August
  const stale = today > new Date(nextYear, 8, 30);
  byId('data-meta').innerHTML = `Última atualização: ${escapeHtml(formatDate(meta.generated))}`
    + `${stale ? ' <span class="tag tag-warn">lista com a atualização anual atrasada</span>' : ''}`;
}

// ---------- setup ----------

function setupView(kind) {
  const view = views[kind];
  view.controls.search = byId(`${kind}-search`);
  view.controls.level = byId(`${kind}-level`);
  view.controls.change = byId(`${kind}-change`);
  view.controls.deadline = byId(`${kind}-deadline`); // conferences only
  view.controls.response = byId(`${kind}-response`); // journals only
  view.controls.access = byId(`${kind}-access`); // journals only
  view.controls.areaSelect = createMultiSelect({
    rootId: `${kind}-area-filter`, options: areas, selected: view.areas, placeholder: 'Todas as áreas', label: areaLabel, onChange: () => onFiltersChanged(kind),
  });
  view.controls.estratoSelect = createMultiSelect({
    rootId: `${kind}-estrato-filter`,
    options: ESTRATO_ORDER.filter((estrato) => view.rows.some((row) => row.estrato === estrato)),
    selected: view.estratos,
    placeholder: 'Todos os estratos',
    emptyMessage: 'Nenhum estrato encontrado.',
    onChange: () => onFiltersChanged(kind),
  });

  let typing = null;
  view.controls.search.addEventListener('input', () => {
    render(kind);
    clearTimeout(typing);
    typing = setTimeout(writeHash, 400);
  });
  view.controls.level.addEventListener('change', () => onFiltersChanged(kind));
  view.controls.change.addEventListener('change', () => onFiltersChanged(kind));
  if (view.controls.deadline) view.controls.deadline.addEventListener('change', () => onFiltersChanged(kind));
  if (view.controls.response) view.controls.response.addEventListener('change', () => onFiltersChanged(kind));
  if (view.controls.access) view.controls.access.addEventListener('change', () => onFiltersChanged(kind));
  byId(`${kind}-presets`).addEventListener('click', (event) => {
    const chip = event.target.closest('[data-preset]');
    if (chip) togglePreset(kind, Number(chip.dataset.preset));
  });
  renderPresets(kind);

  byId(`${kind}-body`).addEventListener('click', (event) => {
    if (event.target.closest('a')) return;
    if (event.target.closest('.detail-row')) return;
    const tr = event.target.closest('tr.row');
    if (!tr) return;
    if (!event.target.closest('.row-toggle') && window.getSelection()?.toString()) return; // let people select text
    const id = Number(tr.dataset.id);
    if (view.open.has(id)) view.open.delete(id); else view.open.add(id);
    render(kind);
    byId(`${kind}-body`).querySelector(`.row-toggle[data-id="${id}"]`)?.focus({ preventScroll: true });
  });
}

function setupActions() {
  document.querySelectorAll('.sort').forEach((button) => button.addEventListener('click', () => {
    const view = views[button.dataset.view];
    const key = button.dataset.key;
    view.sort = view.sort.key === key ? { key, dir: -view.sort.dir } : { key, dir: 1 };
    render(button.dataset.view);
    writeHash();
  }));
  document.querySelectorAll('[data-action]').forEach((button) => button.addEventListener('click', () => {
    const kind = button.dataset.view;
    if (button.dataset.action === 'csv') downloadCsv(kind);
    if (button.dataset.action === 'copy-link') copyLink(button);
    if (button.dataset.action === 'clear') clearFilters(kind);
  }));
  window.addEventListener('hashchange', () => {
    if (window.location.hash === lastHash) return;
    if (readHash()) { renderJournals(); renderConferences(); lastHash = window.location.hash; }
  });
}

async function init() {
  setupTabs();

  // Deadlines are optional: if prazos.json is missing, the old free-text deadlines are shown.
  const prazosPromise = fetch('./prazos.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const temposPromise = fetch('./tempos_revistas.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const siglasPromise = fetch('./siglas.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const aaPromise = fetch('./acesso_aberto.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  try {
    const response = await fetch('./capes_data.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const raw = await response.json();
    meta = raw.meta ?? {};
    areas = Array.isArray(raw.areas) ? raw.areas : [];
    const prazos = await prazosPromise;
    if (prazos?.conferencias) {
      prazosMeta = prazos.meta ?? {};
      prazosBySigla = prazos.conferencias;
    }
    const tempos = await temposPromise;
    if (tempos?.revistas) {
      temposMeta = tempos.meta ?? {};
      temposByIssn = tempos.revistas;
    }
    const aa = await aaPromise;
    if (aa?.revistas) {
      aaMeta = aa.meta ?? {};
      aaByIssn = aa.revistas;
    }
    siglasExtra = (await siglasPromise) ?? siglasExtra;
    views.journal.rows = normalizeRows(raw.revistas, 'journal');
    views.conference.rows = normalizeRows(raw.conferencias, 'conference');

    renderMeta();

    setupView('journal');
    setupView('conference');
    setupActions();
    readHash();
    lastHash = window.location.hash;

    renderJournals();
    renderConferences();
    byId('status').remove();
  } catch (error) {
    const status = byId('status');
    status.className = 'status error';
    status.setAttribute('role', 'alert');
    status.innerHTML = '<strong>Não foi possível carregar a lista.</strong> Confira sua conexão e recarregue a página. '
      + 'Se continuar falhando, <a href="https://github.com/yiselisr-crypto/Plataforma-capes/issues" target="_blank" rel="noopener noreferrer">avise aqui ↗</a>.';
    console.error('Falha ao carregar os dados da CAPES:', error);
  }
}

document.addEventListener('DOMContentLoaded', init);
