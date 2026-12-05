// Empacota a extensão em dist/extension.js e copia o WASM do sql.js.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

// Dependências opcionais do driver do MongoDB / pg que não usamos.
const external = [
  'vscode',
  'pg-native',
  'kerberos',
  '@mongodb-js/zstd',
  '@aws-sdk/credential-providers',
  'gcp-metadata',
  'snappy',
  'socks',
  'aws4',
  'mongodb-client-encryption',
];

function copyWasm() {
  fs.mkdirSync('dist', { recursive: true });
  const src = path.join(__dirname, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  fs.copyFileSync(src, path.join(__dirname, 'dist', 'sql-wasm.wasm'));
}

// O host de extensões do VS Code lança PendingMigrationError quando uma extensão lê
// `navigator`. bson (MongoDB), pg e sql.js consultam `navigator` para detectar
// navegador/React Native/Cloudflare. Dentro do nosso bundle, `navigator` é sempre undefined.
const noNavigator = {
  name: 'no-navigator',
  setup(build) {
    build.onLoad({ filter: /node_modules[\\/](bson|pg|sql\.js)[\\/].*\.c?js$/ }, async (args) => {
      const src = await fs.promises.readFile(args.path, 'utf8');
      return {
        contents: src.replace(/const\s*\{\s*navigator\s*\}\s*=\s*globalThis\s*;/g, 'const navigator = undefined;'),
        loader: 'js',
      };
    });
  },
};

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: !production,
  minify: production,
  external,
  logLevel: 'info',
  banner: { js: 'var navigator = undefined;' },
  define: { 'globalThis.navigator': 'undefined' },
  plugins: [noNavigator],
};

async function main() {
  copyWasm();
  const builds = [
    { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js' },
    // Bundle de teste dos drivers, roda fora do VS Code com `node dist/smoke.js`.
    { ...common, entryPoints: ['test/smoke.ts'], outfile: 'dist/smoke.js', sourcemap: false, minify: false },
  ];
  if (watch) {
    for (const b of builds) (await esbuild.context(b)).watch();
  } else {
    await Promise.all(builds.map((b) => esbuild.build(b)));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
