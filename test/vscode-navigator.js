// Simula o host de extensões do VS Code: ler `navigator` lança erro.
// Uso: node -r ./test/vscode-navigator.js dist/smoke.js
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get() {
    throw new Error('PendingMigrationError: navigator is now a global in nodejs (simulado)');
  },
});
