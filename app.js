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
  { label: 'AI', areas: ['Machine Learning & AI'] },
  { label: 'NLP', areas: ['Language & NLP'] },
  { label: 'Vision', areas: ['Computer Vision & Image Processing'] },
  { label: 'Graphics', areas: ['Graphics & Geometry', 'Visualization', 'HCI, VR & Games'] },
  { label: 'Applications', areas: ['Applied Computing', 'Health & Biomedical Computing', 'Geosciences, Oil & Gas',
    'Production & Operations', 'Engineering', 'Signal & Audio', 'Design'] },
];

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
  for (const m of String(text ?? '').matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g)) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    out.push(new Date(year, Number(m[2]) - 1, Number(m[1])));
  }
  return out;
}

function deadlineState(row) {
  if (row.prazo) return row.prazo.next ? 'open' : 'closed';
  const text = [row.submission, row.event_date].filter(Boolean).join(' ');
  if (!text) return '';
  const dates = parseDates(text);
  if (dates.length && dates.every((d) => d < today)) return 'past';
  return 'check';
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
const fmtDay = (date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtDateTime = (date) => date.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });

function normalizeRows(rows, kind) {
  return (rows ?? []).map((row, index) => {
    const out = {
      ...row,
      _id: index,
      _kind: kind,
      areas: Array.isArray(row.areas) ? row.areas : [],
      estrato: row.estrato || 'NC',
    };
    out.areas_str = out.areas.join(', ');
    out.level = levelOf(out, kind);
    out.change = changeOf(out);
    out.metric = kind === 'journal'
      ? Math.max(Number(row.percentile ?? -1), Number(row.percentile_wos ?? -1))
      : Number(row.h5 ?? -1);
    const issns = Array.isArray(row.issns) ? row.issns : [];
    out.search = [row.name, row.sigla, row.issn, ...issns, ...issns.map((i) => String(i).replace('-', '')),
      out.areas_str, row.partner_journal].filter(Boolean).join(' ').toLowerCase();
    if (kind === 'conference') {
      out.prazo = prazoOf(row.sigla);
      out.deadline = deadlineState(out);
      out.deadline_ts = out.prazo?.next ? out.prazo.next.date.getTime() : null;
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
  };
}

function matchesDeadline(row, filter) {
  if (!filter) return true;
  if (filter === 'none') return !row.deadline_ts;
  if (!row.deadline_ts) return false;
  if (filter === 'open') return true;
  return daysUntil(new Date(row.deadline_ts)) <= Number(filter);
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

  return view.rows.filter((row) => (terms.length === 0 || terms.some((term) => row.search.includes(term)))
    && (state.areas.length === 0 || row.areas.some((area) => state.areas.includes(area)))
    && (state.estratos.length === 0 || state.estratos.includes(row.estrato))
    && matchesLevel(row, state.level)
    && (!state.change || row.change === state.change)
    && matchesDeadline(row, state.deadline))
    .sort((a, b) => {
      let cmp;
      if (key === 'deadline') {
        // Soonest deadline first; venues without an upcoming deadline always go last.
        if (!a.deadline_ts || !b.deadline_ts) return (!a.deadline_ts - !b.deadline_ts) || (rank(a.estrato) - rank(b.estrato));
        cmp = a.deadline_ts - b.deadline_ts;
      } else if (key === 'estrato') cmp = (rank(a.estrato) - rank(b.estrato)) || (b.metric - a.metric);
      else if (key === 'name' || key === 'sigla') cmp = String(a[key] ?? '').localeCompare(String(b[key] ?? ''), 'en', { sensitivity: 'base' });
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
  if (row.level.workshop) return '<span class="lvl lvl-no" title="Workshops do not count for our group">workshop</span>';
  const out = [];
  if (row.level.phd) out.push('<span class="lvl lvl-yes" title="Counts for PhD students">PhD</span>');
  if (row.level.msc === 'yes') out.push('<span class="lvl lvl-yes" title="Counts for MSc students">MSc</span>');
  if (row.level.msc === 'case') out.push('<span class="lvl lvl-case" title="MSc: A3, case by case with your advisor">MSc?</span>');
  return out.length ? out.join(' ') : '<span class="lvl-none" title="Does not count under our group\'s rules">—</span>';
}

function tags(row) {
  const out = [];
  if (row.change === 'up') out.push(`<span class="tag tag-up" title="Moved up since the previous list (was ${escapeHtml(row.estrato_prev)})">↑ from ${escapeHtml(row.estrato_prev)}</span>`);
  if (row.change === 'down') out.push(`<span class="tag tag-down" title="Moved down since the previous list (was ${escapeHtml(row.estrato_prev)})">↓ from ${escapeHtml(row.estrato_prev)}</span>`);
  if (row.change === 'added') out.push('<span class="tag tag-added" title="Added to our list in Dec 2026 (not necessarily new at CAPES)">added</span>');
  if (row.status === 'não verificado') out.push('<span class="tag tag-warn" title="Not found in the current data: old value, check before relying on it">unverified</span>');
  if ((row.flags ?? []).length) out.push(`<span class="tag tag-warn" title="${escapeHtml(row.flags.join('\n'))}">check</span>`);
  if (row.estrato_sbc_max) out.push(`<span class="tag" title="SBC journal: may move up to ${escapeHtml(row.estrato_sbc_max)} (committee decision)">SBC ↑${escapeHtml(row.estrato_sbc_max)}</span>`);
  return out.join(' ');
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
  out.push(link(`https://duckduckgo.com/?q=${encodeURIComponent(`${kind === 'conference' ? `${row.sigla ?? ''} ` : ''}${name} official website`)}`, 'Find website'));
  return out.filter(Boolean).join(' · ');
}

function list(items) {
  const clean = (items ?? []).filter(Boolean);
  return clean.length ? `<ul>${clean.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
}

function detailHtml(row, kind) {
  const facts = [];
  if (row.estrato_prev) facts.push(`Previous list: ${row.estrato_prev}`);
  if (row.qualis_2021_2024) facts.push(`Official Qualis 2021–2024: ${row.qualis_2021_2024}`);
  if (kind === 'journal') {
    if (row.publisher) facts.push(`Publisher: ${row.publisher}`);
    if (row.category) facts.push(`Best Scopus category: ${row.category}`);
    if (row.estrato_sbc_max) facts.push(`SBC journal: may move up to ${row.estrato_sbc_max} (committee decision)`);
    if ((row.issns ?? []).length > 1) facts.push(`ISSNs: ${row.issns.join(', ')}`);
  } else {
    if (row.h5_source) facts.push(`h5 source: ${row.h5_source}`);
    if ((row.ces ?? []).length) facts.push(`SBC committees: ${row.ces.join(', ')}`);
    if (row.sbc_event) facts.push(`SBC event${row.editions ? `, ${row.editions} editions` : ''}`);
    if (row.partner_journal) facts.push(`Partner journal: ${row.partner_journal} (${row.partner_estrato ?? '—'})`);
    if (row.workshop) facts.push('Workshop: does not count for our group');
    if (!row.prazo && row.submission) facts.push(`Submission (previous list): ${row.submission}`);
    if (!row.prazo && row.event_date) facts.push(`Event (previous list): ${row.event_date}`);
  }

  let deadlines = '';
  if (kind === 'conference' && row.prazo?.edition) {
    const { edition } = row.prazo;
    const items = (edition.deadlines ?? []).map((d) => {
      const date = new Date(d.utc);
      const when = `${fmtDateTime(date)} (${d.local} ${d.tz})`;
      return `${d.label}${d.comment ? ` — ${d.comment}` : ''}: ${when}${date < today ? ' · passed' : ''}`;
    });
    const where = [edition.date, edition.place].filter(Boolean).join(' · ');
    deadlines = `<p class="detail-label">Submission deadlines, ${escapeHtml(edition.year ?? '')} edition</p>${list(items)}`
      + `${where ? `<p>Event: ${escapeHtml(where)}</p>` : ''}`
      + `<p>${link(edition.link, 'Conference website')} <span class="caption">· source: ${escapeHtml(sourceName(row.prazo.source))}; always confirm on the website</span></p>`;
  }

  let history = '';
  if (kind === 'journal' && Array.isArray(row.history) && row.history.length) {
    history = `<p class="detail-label">Scopus percentile by year</p><p class="history">${row.history.map(([year, pct, estrato, complete]) =>
      `<span>${escapeHtml(year)}: ${escapeHtml(pct)} → ${escapeHtml(estrato)}${complete ? '' : ' <em>(year in progress)</em>'}</span>`).join('')}</p>`;
  }

  return `
    <div class="detail">
      <div>
        <p class="detail-label">How the estrato was computed</p>
        ${list(row.notes) || '<p class="caption">No calculation notes.</p>'}
        ${history}
        ${deadlines}
      </div>
      <div>
        ${row.flags?.length ? `<p class="detail-label warn">Check before relying on it</p>${list(row.flags)}` : ''}
        ${facts.length ? `<p class="detail-label">Details</p>${list(facts)}` : ''}
        <p class="detail-label">Links</p><p>${venueLinks(row, kind)}</p>
      </div>
    </div>`;
}

function sourceName(id) {
  return (prazosMeta?.sources ?? []).find((s) => s.id === id)?.name ?? id;
}

function deadlineCell(row) {
  const p = row.prazo;
  if (p?.next) {
    const days = daysUntil(p.next.date);
    const soon = days <= 30 ? ' tag-soon' : '';
    const others = p.upcoming.slice(1, 3).map((d) => `<div class="sub">${escapeHtml(d.label)}: ${escapeHtml(fmtDay(d.date))}</div>`).join('');
    const event = [p.next.edition.date, p.next.edition.place].filter(Boolean).join(' · ');
    return `<div class="deadline"><div><strong title="${escapeHtml(fmtDateTime(p.next.date))}">${escapeHtml(fmtDay(p.next.date))}</strong>`
      + ` <span class="tag${soon}">${days <= 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}</span></div>`
      + `<div class="sub">${escapeHtml(p.next.label)}</div>${others}`
      + `${event ? `<div class="sub">Event: ${escapeHtml(event)}</div>` : ''}</div>`;
  }
  if (p?.last) {
    return `<div class="deadline"><div>Last: ${escapeHtml(fmtDay(p.last.date))}</div>`
      + '<span class="tag tag-warn" title="The last known deadline has passed and the next edition is not in the open databases yet">next edition not announced</span></div>';
  }
  const parts = [];
  if (row.submission) parts.push(`<div>Sub.: ${escapeHtml(row.submission)}</div>`);
  if (row.event_date) parts.push(`<div>Event: ${escapeHtml(row.event_date)}</div>`);
  if (!parts.length) return '<span class="lvl-none">—</span>';
  const tag = row.deadline === 'past'
    ? '<span class="tag tag-warn" title="All dates found are in the past">past dates</span>'
    : '<span class="tag tag-warn" title="Not confirmed for the next edition">confirm</span>';
  return `<div class="deadline">${parts.join('')}${tag}</div>`;
}

function toggleCell(row) {
  const open = views[row._kind].open.has(row._id);
  return `<button type="button" class="row-toggle" aria-expanded="${open}" data-id="${row._id}" aria-label="Show how the estrato of ${escapeHtml(row.name)} was computed"><span aria-hidden="true">${open ? '▾' : '▸'}</span></button>`;
}

// ---------- tables ----------

function renderJournals() {
  const view = views.journal;
  const filtered = filteredRows('journal');
  byId('journal-caption').textContent = `${filtered.length} of ${view.rows.length} journals`;
  byId('journal-body').innerHTML = filtered.length ? filtered.map((row) => {
    const open = view.open.has(row._id);
    return `
    <tr class="row${open ? ' open' : ''}" data-id="${row._id}">
      <td data-label="Journal" class="name-cell"><div class="name-wrap">${toggleCell(row)}<span>${escapeHtml(row.name)} ${tags(row)}</span></div></td>
      <td data-label="ISSN">${escapeHtml(row.issn)}</td>
      <td data-label="Scopus %">${num(row.percentile)}</td>
      <td data-label="WoS %">${num(row.percentile_wos)}</td>
      <td data-label="Estrato">${badge(row.estrato)}</td>
      <td data-label="Counts for">${levelBadges(row)}</td>
      <td data-label="Areas">${escapeHtml(row.areas_str)}</td>
    </tr>${open ? `<tr class="detail-row"><td colspan="7">${detailHtml(row, 'journal')}</td></tr>` : ''}`;
  }).join('') : '<tr><td class="empty" colspan="7">No journals match these filters.</td></tr>';
  updateSortButtons('journal');
}

function renderConferences() {
  const view = views.conference;
  const filtered = filteredRows('conference');
  byId('conference-caption').textContent = `${filtered.length} of ${view.rows.length} conferences`;
  byId('conference-body').innerHTML = filtered.length ? filtered.map((row) => {
    const open = view.open.has(row._id);
    return `
    <tr class="row${open ? ' open' : ''}" data-id="${row._id}">
      <td data-label="Acronym" class="name-cell"><div class="name-wrap">${toggleCell(row)}<strong>${escapeHtml(row.sigla)}</strong></div></td>
      <td data-label="Conference">${escapeHtml(row.name)} ${tags(row)}${row.partner_journal ? `<div class="sub">via journal: ${escapeHtml(row.partner_journal)} (${escapeHtml(row.partner_estrato ?? '—')})</div>` : ''}</td>
      <td data-label="h5">${num(row.h5)}</td>
      <td data-label="CE-SBC">${escapeHtml(row.ce_sbc ?? '')}</td>
      <td data-label="Estrato">${badge(row.estrato)}</td>
      <td data-label="Counts for">${levelBadges(row)}</td>
      <td data-label="Areas">${escapeHtml(row.areas_str)}</td>
      <td data-label="Next deadline">${deadlineCell(row)}</td>
    </tr>${open ? `<tr class="detail-row"><td colspan="8">${detailHtml(row, 'conference')}</td></tr>` : ''}`;
  }).join('') : '<tr><td class="empty" colspan="8">No conferences match these filters.</td></tr>';
  updateSortButtons('conference');
}

const render = (kind) => (kind === 'journal' ? renderJournals() : renderConferences());

function updateSortButtons(kind) {
  const { key, dir } = views[kind].sort;
  document.querySelectorAll(`.sort[data-view="${kind}"]`).forEach((button) => {
    const active = button.dataset.key === key;
    // Text columns and estrato (A1 first) go up with dir 1; numeric columns show the highest first with dir 1.
    const numeric = !['name', 'sigla', 'estrato', 'deadline'].includes(button.dataset.key);
    const ascending = numeric ? dir === -1 : dir === 1;
    button.closest('th').setAttribute('aria-sort', active ? (ascending ? 'ascending' : 'descending') : 'none');
    button.dataset.dir = active ? (ascending ? '▲' : '▼') : '';
  });
}

// ---------- multi-select ----------

function createMultiSelect({ rootId, options, selected, placeholder, emptyMessage = 'No options found.', onChange }) {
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
      <span class="multi-select-tag-label">${escapeHtml(value)}</span>
      <span role="button" tabindex="0" class="multi-select-tag-remove" data-remove-value="${escapeHtml(value)}" aria-label="Remove ${escapeHtml(value)}">×</span>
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
          `<span class="multi-select-summary" title="${escapeHtml(selectedValues.join(', '))}">+${hiddenCount}</span>`,
        );
      }

      bindTagRemoval();
    });
  };

  const renderOptions = () => {
    const query = searchInput ? searchInput.value.trim().toLowerCase() : '';
    const filteredOptions = options.filter((option) => option.toLowerCase().includes(query));

    if (filteredOptions.length === 0) {
      optionsContainer.innerHTML = `<div class="multi-select-empty">${escapeHtml(emptyMessage)}</div>`;
      return;
    }

    optionsContainer.innerHTML = filteredOptions.map((option) => `
      <label class="multi-select-option">
        <input type="checkbox" value="${escapeHtml(option)}" ${selected.has(option) ? 'checked' : ''} />
        <span>${escapeHtml(option)}</span>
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
  container.innerHTML = '<span class="caption">Area shortcuts:</span> ' + AREA_PRESETS.map((preset, index) => {
    const present = preset.areas.filter((area) => areas.includes(area));
    const active = present.length > 0 && present.every((area) => view.areas.has(area));
    return `<button type="button" class="chip${active ? ' active' : ''}" aria-pressed="${active}" data-preset="${index}" title="${escapeHtml(present.join(', '))}">${escapeHtml(preset.label)}</button>`;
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
  const yes = (value) => (value ? 'yes' : '');
  const msc = (row) => ({ yes: 'yes', case: 'case by case', no: '' }[row.level.msc]);
  const columns = kind === 'journal'
    ? [['Journal', (r) => r.name], ['ISSN', (r) => r.issn], ['All ISSNs', (r) => r.issns], ['Scopus percentile', (r) => r.percentile],
      ['WoS percentile', (r) => r.percentile_wos], ['Estrato', (r) => r.estrato], ['Counts for PhD', (r) => yes(r.level.phd)],
      ['Counts for MSc', msc], ['Change', (r) => r.change], ['Previous estrato', (r) => r.estrato_prev], ['Areas', (r) => r.areas],
      ['Publisher', (r) => r.publisher], ['How it was computed', (r) => r.notes], ['Scopus', (r) => r.scopus_url]]
    : [['Acronym', (r) => r.sigla], ['Conference', (r) => r.name], ['h5', (r) => r.h5], ['CE-SBC', (r) => r.ce_sbc],
      ['Estrato', (r) => r.estrato], ['Partner journal', (r) => r.partner_journal], ['Counts for PhD', (r) => yes(r.level.phd)],
      ['Counts for MSc', msc], ['Workshop', (r) => yes(r.workshop)], ['Change', (r) => r.change], ['Previous estrato', (r) => r.estrato_prev],
      ['Areas', (r) => r.areas],
      ['Next deadline (UTC)', (r) => r.prazo?.next?.utc ?? ''], ['Deadline type', (r) => r.prazo?.next?.label ?? ''],
      ['Last deadline (UTC)', (r) => (r.prazo?.next ? '' : r.prazo?.last?.utc ?? '')],
      ['Event', (r) => r.prazo?.edition?.date ?? r.event_date], ['Place', (r) => r.prazo?.edition?.place ?? ''],
      ['Conference website', (r) => r.prazo?.edition?.link ?? ''], ['Submission (previous list)', (r) => (r.prazo ? '' : r.submission)],
      ['How it was computed', (r) => r.notes], ['Google Scholar', (r) => r.scholar_url]];
  const lines = [columns.map(([title]) => csvValue(title)).join(','), ...rows.map((row) => columns.map(([, get]) => csvValue(get(row))).join(','))];
  const blob = new Blob([`﻿${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `capes-${kind === 'journal' ? 'journals' : 'conferences'}-${new Date().toISOString().slice(0, 10)}.csv`;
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
    button.textContent = 'Link copied ✓';
  } catch {
    window.prompt('Copy this link:', window.location.href);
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
    hovertemplate: '%{y}: %{x} entries<extra></extra>' }], chartLayout(title, 300), { responsive: true, displayModeBar: false });
}

function plotAreas(elementId, rows, title) {
  const entries = areaData(rows);
  Plotly.newPlot(elementId, [{ x: entries.map(([, count]) => count), y: entries.map(([area]) => area), type: 'bar', orientation: 'h',
    marker: { color: '#D6A93E' }, text: entries.map(([, count]) => count), textposition: 'outside', cliponaxis: false,
    hovertemplate: '%{y}: %{x}<extra></extra>' }], chartLayout(title, 420), { responsive: true, displayModeBar: false });
}

async function renderCharts() {
  if (chartsState !== 'idle' || !views.journal.rows.length) return;
  chartsState = 'loading';
  const status = byId('chart-status');
  status.textContent = 'Loading charts…';
  try {
    await loadPlotly();
    plotDistribution('journal-distribution', views.journal.rows, 'Journals by estrato');
    plotDistribution('conference-distribution', views.conference.rows, 'Conferences by estrato');
    plotAreas('journal-areas', views.journal.rows, 'Journals per area');
    plotAreas('conference-areas', views.conference.rows, 'Conferences per area');
    status.textContent = '';
    chartsState = 'done';
  } catch (error) {
    status.textContent = 'The charts could not be loaded (no connection to cdn.plot.ly). The tables still work.';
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
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function renderMeta() {
  if (!meta.generated) return;
  const generated = new Date(`${meta.generated}T12:00:00`);
  const nextYear = generated.getMonth() < 7 ? generated.getFullYear() : generated.getFullYear() + 1; // update every August
  const verified = String(meta.verified ?? '').slice(0, 10);
  const stale = today > new Date(nextYear, 8, 30);
  byId('data-meta').innerHTML = `<strong>Data updated ${escapeHtml(formatDate(meta.generated))}</strong>`
    + `${verified ? ` · indicators checked against Scopus and Google Scholar Metrics on ${escapeHtml(formatDate(verified))}` : ''}`
    + ` · <strong>next update: August ${nextYear}</strong>`
    + `${stale ? ' · <span class="tag tag-warn">this list is past its yearly update</span>' : ''}`
    + '. Unofficial estimate: the final classification is the CAPES committee\'s.';
  const note = byId('deadline-note');
  if (note && prazosMeta) {
    const names = (prazosMeta.sources ?? []).map((s) => `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.name)}</a>`).join(' and ');
    note.innerHTML = `Deadlines for ${prazosMeta.matched} conferences come from the open databases ${names}, updated ${escapeHtml(formatDate(String(prazosMeta.generated).slice(0, 10)))}. `
      + 'Times are shown in your time zone. Always confirm on the conference website before planning a submission.';
  }
}

// ---------- setup ----------

function setupView(kind) {
  const view = views[kind];
  view.controls.search = byId(`${kind}-search`);
  view.controls.level = byId(`${kind}-level`);
  view.controls.change = byId(`${kind}-change`);
  view.controls.deadline = byId(`${kind}-deadline`); // conferences only
  view.controls.areaSelect = createMultiSelect({
    rootId: `${kind}-area-filter`, options: areas, selected: view.areas, placeholder: 'All areas', onChange: () => onFiltersChanged(kind),
  });
  view.controls.estratoSelect = createMultiSelect({
    rootId: `${kind}-estrato-filter`,
    options: ESTRATO_ORDER.filter((estrato) => view.rows.some((row) => row.estrato === estrato)),
    selected: view.estratos,
    placeholder: 'All estratos',
    emptyMessage: 'No estratos found.',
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
    views.journal.rows = normalizeRows(raw.revistas, 'journal');
    views.conference.rows = normalizeRows(raw.conferencias, 'conference');
    const all = [...views.journal.rows, ...views.conference.rows];

    renderMeta();
    byId('journal-count').textContent = views.journal.rows.length;
    byId('conference-count').textContent = views.conference.rows.length;
    byId('a1-count').textContent = all.filter((row) => row.estrato === 'A1').length;
    byId('phd-count').textContent = all.filter((row) => row.level.phd).length;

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
    status.innerHTML = '<strong>The list could not be loaded.</strong> Check your internet connection and reload the page. '
      + 'If it keeps failing, <a href="https://github.com/yiselisr-crypto/Plataforma-capes/issues" target="_blank" rel="noopener noreferrer">report it here ↗</a>.';
    console.error('CAPES data loading failed:', error);
  }
}

document.addEventListener('DOMContentLoaded', init);
