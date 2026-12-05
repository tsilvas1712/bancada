// Carrega dist/extension.js com um módulo 'vscode' falso para pegar erros de carregamento.
require('./vscode-navigator.js');
const Module = require('module');
const fake = new Proxy(function () {}, {
  get: (_t, p) => (p === 'then' ? undefined : fake),
  apply: () => fake,
  construct: () => fake,
});
const vscodeStub = Object.fromEntries(['window','commands','workspace','languages','env','Uri','ThemeColor','ThemeIcon','TreeItem','TreeItemCollapsibleState','EventEmitter','StatusBarAlignment','ProgressLocation','ViewColumn','Range','Position','Selection','CompletionItem','CompletionItemKind','MarkdownString','FileSystemError'].map((k) => [k, fake]));
const orig = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscodeStub : orig.call(this, req, ...rest); };
const ext = require('../dist/extension.js');
console.log('carregou ok; exports:', Object.keys(ext).join(', '));
