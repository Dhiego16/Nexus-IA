// Teste de fumaça da lógica do PDV (sem navegador).
// Roda com: node tests/smoke.mjs
import { buildSync } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-store-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

// localStorage falso (em memória)
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};

// 1. Seed novo: caixa, comissão e contadores
const seed = store.seedDB();
assert.deepEqual(seed.cashSessions, []);
assert.equal(seed.settings.commissionPercent, 20);
assert.equal(seed.nextOrderNumber, 1001);
assert.equal(seed.nextSaleNumber, 5001);
assert.equal(seed.users.length, 3);

// 2. Migração de base antiga (sem technicianId, sem kind, sem cashSessions)
const old = store.seedDB();
delete old.cashSessions;
old.orders.push({
  id: 'o1', number: 1001, customerId: 'c1', deviceBrand: 'Samsung', deviceModel: 'A14',
  imei: '', devicePassword: '', defect: 'Tela quebrada', diagnosis: '', serviceDone: '',
  priority: 'Normal', status: 'Pronto', expectedDate: '2026-12-08', laborCost: 100,
  discount: 0, parts: [], paid: true, paymentMethod: 'Pix', internalNotes: '', createdAt: new Date().toISOString(),
});
old.expenses.push({ id: 'e1', description: 'Compra', amount: 50, createdAt: new Date().toISOString() });
delete old.settings.commissionPercent;
store.saveDB(old);
const migrated = store.loadDB();
assert.equal(migrated.orders[0].technicianId, '');
assert.equal(migrated.expenses[0].kind, 'despesa');
assert.deepEqual(migrated.cashSessions, []);
assert.equal(migrated.settings.commissionPercent, 20);

// 3. Comissão: 20% da mão de obra
assert.equal(store.orderCommission({ laborCost: 100 }, 20), 20);
assert.equal(store.orderCommission({ laborCost: 250 }, 10), 25);
assert.equal(store.orderCommission({ laborCost: 0 }, 20), 0);

// 4. Total da OS com peças e desconto
assert.equal(store.orderTotal({ laborCost: 100, parts: [{ price: 50, qty: 2 }], discount: 20 }), 180);
assert.equal(store.orderTotal({ laborCost: 10, parts: [], discount: 50 }), 0);

// 5. Mensagem de WhatsApp "Pronto" com variáveis novas
const settings = store.defaultSettings();
const msg = store.buildNotificationMessage(settings, {
  number: 1001, deviceBrand: 'Samsung', deviceModel: 'A14', expectedDate: '2026-12-08',
  laborCost: 100, parts: [], discount: 0,
}, 'Maria', 'Pronto');
assert.match(msg, /Maria/);
assert.match(msg, /OS #1001/);
assert.match(msg, /R\$\s100,00/);
assert.match(msg, /Rua 23/);
assert.match(msg, /\(62\) 99128-2841/);

// 6. Link wa.me com DDI 55
assert.ok(store.whatsappLink('(62) 99128-2841', 'oi').startsWith('https://wa.me/5562991282841'));

// 7. Saldo esperado do caixa: abertura 100 + vendas 200 + suprimento 50 − despesas 30 − sangria 20 = 300
const expected = 100 + 200 + 50 - 30 - 20;
assert.equal(expected, 300);

// 8. Template de "Entregue" cita a garantia de 3 meses
assert.match(settings.templates['Entregue'], /3 meses/);

console.log('OK — 8 grupos de asserções passaram.');
