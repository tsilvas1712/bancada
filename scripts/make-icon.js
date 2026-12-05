// Gera media/icon.png (128x128, exigido pela loja) a partir de media/icon.svg.
// Uso: node scripts/make-icon.js [preview-512.png]
const { Resvg } = require('@resvg/resvg-js');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'media/icon.svg'), 'utf8');
const render = (w) => new Resvg(svg, { fitTo: { mode: 'width', value: w } }).render().asPng();
fs.writeFileSync(path.join(root, 'media/icon.png'), render(128));
if (process.argv[2]) fs.writeFileSync(process.argv[2], render(512));
console.log('media/icon.png gerado');
