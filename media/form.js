// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  // @ts-ignore
  const init = window.__INIT__;
  const conn = init.data.conn;
  let password = init.data.password || '';
  let clearPassword = false;
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  const URL_TYPES = ['mongodb', 'redis', 'postgres'];
  const COLORS = [
    ['', 'Padrão do tipo'], ['charts.red', 'Vermelho (produção)'], ['charts.orange', 'Laranja'], ['charts.yellow', 'Amarelo'],
    ['charts.green', 'Verde'], ['charts.blue', 'Azul'], ['charts.purple', 'Roxo'],
  ];

  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'checked' || k === 'value') n[k] = v;
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) if (c !== null && c !== undefined) n.append(c instanceof Node ? c : String(c));
    return n;
  }

  function input(field, attrs = {}) {
    return el('input', {
      type: 'text',
      value: conn[field] ?? '',
      oninput: (e) => { conn[field] = e.target.value; },
      ...attrs,
    });
  }

  function row(label, control, hint) {
    const r = el('div', { class: 'row' }, el('label', null, label), control);
    if (hint) r.append(el('div', { class: 'hint' }, hint));
    return r;
  }

  function dbLabel() {
    switch (conn.type) {
      case 'redis': return ['DB (número)', 'Padrão: 0'];
      case 'mongodb': return ['Banco padrão', 'Usado pelo console quando nenhum for escolhido'];
      case 'postgres': return ['Banco', 'Padrão: postgres'];
      default: return ['Banco padrão', 'Opcional: a árvore mostra todos os bancos'];
    }
  }

  function render() {
    app.textContent = '';
    app.append(el('h2', null, init.isEdit ? 'Editar conexão' : 'Nova conexão'));

    const types = el('div', { class: 'types' });
    for (const t of init.types) {
      types.append(el('button', {
        class: t.type === conn.type ? 'active' : '',
        onclick: () => {
          const prevDefault = init.types.find((x) => x.type === conn.type)?.port;
          conn.type = t.type;
          if (!conn.port || conn.port === prevDefault) conn.port = t.port;
          render();
        },
      }, t.label));
    }
    app.append(types);

    app.append(row('Nome', input('name', { placeholder: 'ex.: Local, Staging, Produção' })));

    if (conn.type === 'sqlite') {
      const fileInput = input('file', { placeholder: 'database/database.sqlite' });
      fileInput.id = 'file';
      app.append(row('Arquivo', el('div', { class: 'file-row' }, fileInput, el('button', { onclick: () => vscode.postMessage({ type: 'browse', conn }) }, 'Procurar…')),
        'Caminho relativo à pasta do projeto ou absoluto. Se não existir, será criado.'));
    } else {
      const hp = el('div', { class: 'row inline' },
        el('label', null, 'Host'),
        input('host', { placeholder: 'localhost' }),
        el('label', { class: 'right' }, 'Porta'),
        el('input', { type: 'number', value: conn.port ?? '', oninput: (e) => { conn.port = e.target.value ? Number(e.target.value) : undefined; } }));
      app.append(hp);
      app.append(row('Usuário', input('user', { placeholder: conn.type === 'redis' ? '(opcional, ACL)' : '' })));
      const pw = el('input', {
        type: 'password',
        value: password,
        placeholder: init.data.hasSavedPassword ? '•••••• (salva — deixe vazio para manter)' : '',
        oninput: (e) => { password = e.target.value; },
      });
      app.append(row('Senha', pw));
      const saveBox = el('label', { class: 'check' },
        el('input', { type: 'checkbox', checked: conn.savePassword !== false, onchange: (e) => { conn.savePassword = e.target.checked; } }),
        'Salvar senha no cofre do sistema (nunca vai para o database.json)');
      app.append(row('', saveBox));
      if (init.data.hasSavedPassword) {
        app.append(row('', el('label', { class: 'check' },
          el('input', { type: 'checkbox', checked: clearPassword, onchange: (e) => { clearPassword = e.target.checked; } }),
          'Apagar a senha salva')));
      }
      const [lbl, hint] = dbLabel();
      app.append(row(lbl, input('database'), hint));
      if (URL_TYPES.includes(conn.type)) {
        const ph = conn.type === 'mongodb' ? 'mongodb+srv://usuario:<password>@cluster.mongodb.net/app'
          : conn.type === 'redis' ? 'redis://:<password>@localhost:6379/0 ou rediss://…'
          : 'postgres://usuario:<password>@host:5432/banco';
        app.append(row('String de conexão', input('url', { placeholder: ph }),
          'Opcional. Se preenchida, substitui host/porta/usuário. Use <password> no lugar da senha.'));
      }
      app.append(row('', el('label', { class: 'check' },
        el('input', { type: 'checkbox', checked: !!conn.ssl, onchange: (e) => { conn.ssl = e.target.checked; } }),
        'Usar SSL/TLS')));
    }

    app.append(el('div', { class: 'section' }, 'Onde salvar'));
    const scope = el('select', { onchange: (e) => { conn.scope = e.target.value; if (conn.scope === 'project' && !conn.folder && init.folders.length) conn.folder = init.folders[0].uri; render(); } },
      el('option', { value: 'project', disabled: !init.folders.length }, 'Neste projeto (.vscode/database.json)'),
      el('option', { value: 'global' }, 'Global (todos os projetos)'));
    scope.value = conn.scope;
    app.append(row('Escopo', scope, conn.scope === 'project'
      ? 'O arquivo pode ir para o git: o time recebe as conexões e cada um digita a própria senha.'
      : 'Fica só no seu VS Code.'));
    if (conn.scope === 'project' && init.folders.length > 1) {
      const folder = el('select', { onchange: (e) => { conn.folder = e.target.value; } },
        ...init.folders.map((f) => el('option', { value: f.uri }, f.name)));
      folder.value = conn.folder || init.folders[0].uri;
      app.append(row('Pasta', folder));
    }
    app.append(row('Grupo', input('group', { placeholder: 'opcional, ex.: Produção' })));
    const color = el('select', { onchange: (e) => { conn.color = e.target.value || undefined; } },
      ...COLORS.map(([v, l]) => el('option', { value: v }, l)));
    color.value = conn.color || '';
    app.append(row('Cor', color));

    const status = el('span', { class: 'status', id: 'status' });
    app.append(el('div', { class: 'actions' },
      el('button', { onclick: () => { status.className = 'status'; status.textContent = 'Testando…'; vscode.postMessage({ type: 'test', conn, password, clearPassword }); } }, 'Testar conexão'),
      el('button', { class: 'primary', onclick: () => vscode.postMessage({ type: 'save', conn, password, clearPassword }) }, 'Salvar'),
      status));
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'testResult') {
      const s = /** @type {HTMLElement} */ (document.getElementById('status'));
      s.className = 'status ' + (m.ok ? 'ok' : 'err');
      s.textContent = m.message;
    }
    if (m.type === 'file') {
      conn.file = m.file;
      const f = /** @type {HTMLInputElement} */ (document.getElementById('file'));
      if (f) f.value = m.file;
    }
  });

  render();
})();
