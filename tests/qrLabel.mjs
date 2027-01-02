import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
const out = join(tmpdir(), 'kactus-qr-test.mjs');
buildSync({ entryPoints: ['src/qr.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const q = await import(out + '?v=' + Date.now());
let n = 0; const t = (name, fn) => { fn(); n += 1; console.log(`ok ${n} — ${name}`); };
t('URL do QR abre o PDV pedindo login e só então a OS', () => {
  assert.equal(q.orderQrUrl('https://kactus-pdv.cj22233333.workers.dev/', 'abc 123'), 'https://kactus-pdv.cj22233333.workers.dev/?os=abc%20123');
  const app = readFileSync('src/App.tsx', 'utf8');
  assert.match(app, /initialOrderId \? 'orders' : initialTabForRole\(u\.role\)/);
});
t('matriz QR válida com os três cantos de localização', () => {
  const m = q.qrModules('https://kactus-pdv.cj22233333.workers.dev/?os=exemplo');
  assert.ok(m.length >= 21 && m.length === m[0].length);
  assert.equal(m[0][0], true); assert.equal(m[0][m.length - 1], true); assert.equal(m[m.length - 1][0], true);
  assert.match(q.qrSvg('https://kactus-pdv.cj22233333.workers.dev/?os=exemplo'), /<svg/);
});
t('etiqueta com defeito e telefone, sem CPF/IMEI/senha, botão e reimpressão', () => {
  const doc = readFileSync('src/components/PrintDoc.tsx', 'utf8');
  const label = doc.slice(doc.indexOf('qrLabel && order'), doc.indexOf("format === 'a4' && deviceSale"));
  assert.match(label, /OS #\{order\.number\}/);
  assert.match(label, /Tel: \{formatLabelPhone\(customer\?\.phone\)\}/);
  assert.match(label, /Defeito:/);
  assert.match(label, /wrapLabelText\(order\.defect\)/);
  assert.match(label, /Chip: \{chipLabel\(order\.hasChip\)\}/);
  assert.doesNotMatch(label, /cpf|imei|devicePassword/i);
  const orders = readFileSync('src/components/Orders.tsx', 'utf8');
  assert.match(orders, /Etiqueta QR/);
  assert.match(orders, /kind="cupom"/);
});
const outLabel = join(tmpdir(), 'kactus-label-test.mjs');
buildSync({ entryPoints: ['src/labelText.ts'], bundle: true, format: 'esm', platform: 'node', outfile: outLabel });
const lt = await import(outLabel + '?v=' + Date.now());
t('telefone formatado, com 55, fixo, estranho e vazio', () => {
  assert.equal(lt.formatLabelPhone('62999998888'), '(62) 99999-8888');
  assert.equal(lt.formatLabelPhone('+55 62 99999-8888'), '(62) 99999-8888');
  assert.equal(lt.formatLabelPhone('6233334444'), '(62) 3333-4444');
  assert.equal(lt.formatLabelPhone('ramal 12'), 'ramal 12');
  assert.equal(lt.formatLabelPhone(''), 'Sem telefone');
  assert.equal(lt.formatLabelPhone(null), 'Sem telefone');
});
t('defeito quebra em linhas sem perder texto', () => {
  const defect = 'Tela quebrada e não carrega, conector frouxo, cliente pediu conferir também o alto-falante que está chiando muito';
  const lines = lt.wrapLabelText(defect);
  assert.ok(lines.length > 1 && lines.every((l) => l.length <= 32));
  assert.equal(lines.join(' '), defect);
  const long = lt.wrapLabelText('a'.repeat(70));
  assert.equal(long.join(''), 'a'.repeat(70));
  assert.deepEqual(lt.wrapLabelText('  '), []);
});
console.log(`${n} testes etiqueta QR ok`);
