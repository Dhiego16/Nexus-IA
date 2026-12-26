// Regra de impressão: OS sempre em A4 (assinaturas), venda na térmica.
// Roda com: node tests/printFormat.mjs
import { buildSync } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-print-format-test.mjs');
buildSync({ entryPoints: ['src/printFormat.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const pf = await import(out + '?v=' + Date.now());

// OS: qualquer formato pedido vira A4
for (const f of ['thermal-80', 'thermal-58', 'a4']) {
  assert.equal(pf.resolvePrintFormat({ order: {} }, f), 'a4', `OS com ${f}`);
}
assert.equal(pf.OS_PRINT_FORMAT, 'a4');

// Venda: térmica passa, A4 vira térmica 80mm
assert.equal(pf.resolvePrintFormat({ sale: {} }, 'thermal-80'), 'thermal-80');
assert.equal(pf.resolvePrintFormat({ sale: {} }, 'thermal-58'), 'thermal-58');
assert.equal(pf.resolvePrintFormat({ sale: {} }, 'a4'), 'thermal-80');
assert.deepEqual(pf.SALE_PRINT_FORMATS, ['thermal-80', 'thermal-58']);

console.log('printFormat: ok');

// Cupom térmico em tamanho de verdade (foto do Dhiego em 23/12/2026:
// saía miúdo). @page da térmica zera a margem — sem size, para não
// cuspir papel em branco — e o conteúdo usa a largura útil da bobina
// com fonte legível, nunca a largura cravada do papel.
import { readFileSync } from 'node:fs';
assert.equal(pf.PRINT_PAGE_CSS['thermal-80'], '@page { margin: 0; }');
assert.equal(pf.PRINT_PAGE_CSS['thermal-58'], '@page { margin: 0; }');
assert.equal(pf.PRINT_PAGE_CSS.a4, '@page { size: A4 portrait; margin: 10mm; }');
const css = readFileSync('src/index.css', 'utf8');
assert.match(css, /\.print-area\.thermal-80 \{ width: 72mm; font-size: 12pt;/);
assert.match(css, /\.print-area\.thermal-58 \{ width: 48mm; font-size: 10\.5pt;/);
assert.doesNotMatch(css, /\.print-area\.thermal-80 \{ width: 80mm/);
assert.doesNotMatch(css, /\.print-area\.thermal-58 \{ width: 58mm/);
assert.match(css, /\.print-area\.thermal-80 \.p-total \{ font-size: 15pt;/);
const printDoc = readFileSync('src/components/PrintDoc.tsx', 'utf8');
assert.match(printDoc, /PRINT_PAGE_CSS\[format\]/);
console.log('printFormat cupom térmico: ok');

// OS A4 carregada (muitos itens/cláusulas do termo) compacta para caber
// em 1 folha, sem encolher a OS comum.
assert.match(printDoc, /os-compact/);
assert.match(css, /\.os-form\.os-compact \{ font-size: 9pt; line-height: 1\.22; \}/);
assert.match(css, /\.os-form\.os-compact \.os-sig \{ margin-top: 22px; \}/);
console.log('printFormat OS A4 compacta: ok');
