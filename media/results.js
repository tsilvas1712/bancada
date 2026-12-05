// @ts-check
// Grade de resultados: abas por instrução, ordenação, filtro, paginação, cópia e exportação.
(function () {
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** @type {{connection:string, results:any[], running?:boolean} | null} */
  let payload = null;
  let pageSize = 100;
  let active = 0;
  /** estado por aba */
  let tabs = [];

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'results') {
      payload = m.payload;
      pageSize = m.pageSize || 100;
      active = 0;
      // abre na primeira aba com erro, senão na última com linhas
      const errIdx = payload.results.findIndex((r) => r.error);
      if (errIdx >= 0) active = errIdx;
      else {
        for (let i = payload.results.length - 1; i >= 0; i--) {
          if (payload.results[i].columns.length) { active = i; break; }
        }
      }
      tabs = payload.results.map(() => ({ page: 0, sortCol: -1, sortDir: 1, filter: '', sel: null }));
      render();
    }
  });

  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) if (c !== null && c !== undefined) n.append(c instanceof Node ? c : String(c));
    return n;
  }

  function cellText(v) {
    return v === null || v === undefined ? 'NULL' : String(v);
  }

  /** Linhas visíveis da aba (filtradas e ordenadas), com o índice original. */
  function viewRows(res, st) {
    let rows = res.rows.map((r, i) => ({ r, i }));
    if (st.filter) {
      const f = st.filter.toLowerCase();
      rows = rows.filter(({ r }) => r.some((v) => cellText(v).toLowerCase().includes(f)));
    }
    if (st.sortCol >= 0) {
      const c = st.sortCol;
      rows.sort((a, b) => {
        const x = a.r[c], y = b.r[c];
        if (x === y) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        const nx = Number(x), ny = Number(y);
        const cmp = !isNaN(nx) && !isNaN(ny) && x !== '' && y !== '' ? nx - ny : String(x).localeCompare(String(y), undefined, { numeric: true });
        return cmp * st.sortDir;
      });
    }
    return rows;
  }

  function render() {
    app.textContent = '';
    if (!payload) return;
    if (payload.running) {
      app.append(el('div', { class: 'running' }, `Executando em ${payload.connection}…`));
      return;
    }
    const results = payload.results;
    if (!results.length) {
      app.append(el('div', { class: 'empty' }, 'Nada para executar.'));
      return;
    }
    if (results.length > 1) {
      const bar = el('div', { class: 'tabs' });
      results.forEach((r, i) => {
        bar.append(el('div', {
          class: 'tab' + (i === active ? ' active' : '') + (r.error ? ' error' : ''),
          title: r.title,
          onclick: () => { active = i; render(); },
        }, `${i + 1}. ${r.title}`));
      });
      app.append(bar);
    }
    const res = results[active];
    const st = tabs[active];

    if (res.error) {
      app.append(toolbar(res, st, null));
      app.append(el('div', { class: 'message error' }, res.error));
      return;
    }
    if (!res.columns.length) {
      app.append(toolbar(res, st, null));
      app.append(el('div', { class: 'message' }, res.message || 'OK'));
      return;
    }

    const rows = viewRows(res, st);
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    st.page = Math.min(st.page, pages - 1);
    app.append(toolbar(res, st, { rows, pages }));

    const table = el('table');
    const head = el('tr', null, el('th', { class: 'rownum' }, '#'));
    res.columns.forEach((c, ci) => {
      head.append(el('th', {
        title: 'Clique para ordenar',
        onclick: () => {
          if (st.sortCol === ci) st.sortDir = -st.sortDir; else { st.sortCol = ci; st.sortDir = 1; }
          render();
        },
      }, c, st.sortCol === ci ? el('span', { class: 'arrow' }, st.sortDir > 0 ? '▲' : '▼') : null));
    });
    table.append(el('thead', null, head));
    const body = el('tbody');
    const start = st.page * pageSize;
    rows.slice(start, start + pageSize).forEach(({ r, i }, k) => {
      const tr = el('tr', null, el('td', { class: 'rownum' }, String(start + k + 1)));
      r.forEach((v, ci) => {
        const isSel = st.sel && st.sel.i === i && st.sel.c === ci;
        const cls = (v === null ? 'null' : typeof v === 'number' ? 'num' : '') + (isSel ? ' sel' : '');
        const text = cellText(v);
        tr.append(el('td', {
          class: cls,
          title: text.length > 60 ? text.slice(0, 2000) : undefined,
          onclick: () => { st.sel = { i, c: ci }; render(); },
          ondblclick: () => vscode.postMessage({ type: 'openValue', text: v === null ? 'NULL' : String(v) }),
        }, text.length > 300 ? text.slice(0, 300) + '…' : text));
      });
      body.append(tr);
    });
    table.append(body);
    app.append(el('div', { class: 'grid-wrap' }, table));
  }

  function toolbar(res, st, view) {
    const parts = [];
    const info = [];
    if (view) {
      info.push(`${view.rows.length}${view.rows.length !== res.rows.length ? ` de ${res.rows.length}` : ''} linha(s)${res.truncated ? ' (limitado)' : ''}`);
    } else if (res.affectedRows !== undefined && !res.message) {
      info.push(`${res.affectedRows} linha(s) afetada(s)`);
    }
    if (res.message && view) info.push(res.message);
    info.push(`${res.durationMs} ms`);
    info.push(payload.connection);
    parts.push(el('span', { class: 'info', title: res.title }, info.join(' · ')));

    if (view) {
      const input = el('input', { placeholder: 'Filtrar…', value: st.filter });
      input.addEventListener('input', () => {
        st.filter = input.value;
        st.page = 0;
        const pos = input.selectionStart;
        render();
        const again = /** @type {HTMLInputElement} */ (app.querySelector('.toolbar input'));
        if (again) { again.focus(); again.setSelectionRange(pos, pos); }
      });
      parts.push(input);
      parts.push(el('button', { disabled: st.page === 0, onclick: () => { st.page--; render(); } }, '‹'));
      parts.push(el('span', null, `${st.page + 1}/${view.pages}`));
      parts.push(el('button', { disabled: st.page >= view.pages - 1, onclick: () => { st.page++; render(); } }, '›'));
      parts.push(el('button', { title: 'Copiar como CSV', onclick: () => vscode.postMessage({ type: 'copy', text: toCsv(res, view.rows, '\t') }) }, 'Copiar'));
      parts.push(el('button', { onclick: () => vscode.postMessage({ type: 'save', format: 'csv', name: res.title, text: toCsv(res, view.rows, ',') }) }, 'CSV'));
      parts.push(el('button', { onclick: () => vscode.postMessage({ type: 'save', format: 'json', name: res.title, text: toJson(res, view.rows) }) }, 'JSON'));
    }
    return el('div', { class: 'toolbar' }, ...parts);
  }

  function csvField(v, sep) {
    if (v === null) return '';
    const s = String(v);
    return s.includes(sep) || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCsv(res, rows, sep) {
    const lines = [res.columns.map((c) => csvField(c, sep)).join(sep)];
    for (const { r } of rows) lines.push(r.map((v) => csvField(v, sep)).join(sep));
    return lines.join('\n');
  }
  function toJson(res, rows) {
    return JSON.stringify(rows.map(({ r }) => Object.fromEntries(res.columns.map((c, i) => [c, r[i]]))), null, 2);
  }

  // Ctrl+C copia a célula selecionada
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'c' && payload && tabs[active] && tabs[active].sel) {
      const target = /** @type {HTMLElement} */ (e.target);
      if (target && target.tagName === 'INPUT') return;
      const { i, c } = tabs[active].sel;
      const v = payload.results[active].rows[i][c];
      vscode.postMessage({ type: 'copy', text: v === null ? '' : String(v) });
      e.preventDefault();
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
