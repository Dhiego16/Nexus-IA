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
