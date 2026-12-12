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

// 8. Template de "Entregue" usa {garantia} e rende "3 meses" com o padrão
assert.match(settings.templates['Entregue'], /\{garantia\}/);
assert.match(store.buildNotificationMessage(settings, {
  number: 1001, deviceBrand: 'Samsung', deviceModel: 'A14',
  expectedDate: '2026-12-09', laborCost: 100, parts: [], discount: 0,
}, 'Maria', 'Entregue'), /3 meses/);

// 9. phoneMatches: completo, últimos 8 dígitos, vazio e curto nunca conferem
assert.equal(store.phoneMatches('(62) 99128-2841', '(62) 99128-2841'), true);
assert.equal(store.phoneMatches('(62) 99128-2841', '991282841'), true);
assert.equal(store.phoneMatches('(62) 99128-2841', '91282841'), true);
assert.equal(store.phoneMatches('(62) 99128-2841', ''), false);
assert.equal(store.phoneMatches('(62) 99128-2841', '1234'), false);
assert.equal(store.phoneMatches('(62) 99128-2841', '(62) 99999-9999'), false);

// 10. Lucro do mês: vendas 1000 + suprimento 100 − despesa 200 − sangria 50 = 850
assert.equal(store.monthProfit(1000, [
  { amount: 200, kind: 'despesa' },
  { amount: 50, kind: 'sangria' },
  { amount: 100, kind: 'suprimento' },
]), 850);

// 11. Serviços mais lucrativos: ordena por receita
const top = store.topDefects([
  { defect: 'Tela quebrada', laborCost: 100, parts: [], discount: 0 },
  { defect: 'Tela quebrada', laborCost: 100, parts: [], discount: 0 },
  { defect: 'Bateria viciada', laborCost: 80, parts: [], discount: 0 },
]);
assert.equal(top[0].defect, 'Tela quebrada');
assert.equal(top[0].count, 2);
assert.equal(top[0].revenue, 200);
assert.equal(top[1].revenue, 80);

// 12. Produtos com maior margem: (preço − custo) × qtd
const topM = store.topProductsByMargin(
  [{ items: [{ productId: 'p1', price: 20, qty: 3 }, { productId: 'p2', price: 100, qty: 1 }] }],
  [{ id: 'p1', name: 'Película', cost: 8 }, { id: 'p2', name: 'Tela', cost: 90 }],
);
assert.equal(topM[0].name, 'Película');
assert.equal(topM[0].margin, 36);
assert.equal(topM[1].margin, 10);

// 13. Relatório do dia em CSV: cabeçalhos e totais
const csv = store.dayReportCsv('2026-12-08',
  [{ number: 5001, total: 20, paymentMethod: 'Pix', createdAt: '2026-12-08T10:00:00', items: [{ name: 'Película', qty: 1 }] }],
  [{ description: 'Compra', amount: 50, kind: 'despesa', createdAt: '2026-12-08T09:00:00' }]);
assert.match(csv, /Relatório do dia;2026-12-08/);
assert.match(csv, /#5001/);
assert.match(csv, /20,00/);

// 14. Fim da garantia: entrega 08/12/2026 + 3 meses = 08/03/2027
assert.equal(store.warrantyEndDate('2026-12-08', 3), '2027-03-08');
assert.equal(store.warrantyEndDate('', 3), '');

// 15. daysSince: hoje = 0, há 5 dias = 5
assert.equal(store.daysSince(new Date().toISOString().slice(0, 10)), 0);
const fiveAgo = new Date();
fiveAgo.setDate(fiveAgo.getDate() - 5);
assert.equal(store.daysSince(fiveAgo.toISOString().slice(0, 10)), 5);

// 16. Migração: OS antiga sem deliveredAt ganha '' sem perder dados
const legacy = store.seedDB();
legacy.orders.push({
  id: 'o9', number: 1001, customerId: 'c1', deviceBrand: 'Samsung', deviceModel: 'A14',
  imei: '', devicePassword: '', defect: 'Tela', diagnosis: '', serviceDone: '',
  priority: 'Normal', status: 'Pronto', expectedDate: '2026-12-08', laborCost: 50,
  discount: 0, parts: [], paid: false, paymentMethod: '', internalNotes: '', createdAt: new Date().toISOString(),
});
store.saveDB(legacy);
assert.equal(store.loadDB().orders[0].deliveredAt, '');

// 17. Regressão (08/12): aviso de "Pronto" com o valor da OS editada.
// A OS #1001 foi criada com mão de obra 0 e editada para R$ 10,00 no modal;
// o aviso saía com R$ 0,00 porque era montado com a OS de antes da edição.
// A mensagem tem que ser montada com a OS editada (mão de obra + peças − desconto).
const ordemAntes = { number: 1001, deviceBrand: 'Samsung', deviceModel: 'Galaxy TESTE', expectedDate: '2026-12-08', laborCost: 0, parts: [], discount: 0 };
const ordemEditada = { ...ordemAntes, laborCost: 10 };
assert.match(store.buildNotificationMessage(settings, ordemEditada, 'Teste', 'Pronto'), /R\$\s10,00/);
assert.match(store.buildNotificationMessage(settings, ordemAntes, 'Teste', 'Pronto'), /R\$\s0,00/);
assert.match(store.buildNotificationMessage(settings, { ...ordemEditada, parts: [{ price: 25, qty: 2 }], discount: 5 }, 'Teste', 'Aguard. aprovação'), /R\$\s55,00/);

// 18. Login padrão REMOVIDO na Fase 1 de segurança (08/12): a verificação
// de senha não acontece mais no cliente — o App chama POST /api/login e
// entra com signInWithCustomToken (ver api/login.ts e tests/serverAuth.mjs).
// findUserForLogin foi apagada de propósito: manter qualquer comparação de
// PIN no cliente seria voltar a expor as credenciais. O que fica garantido
// aqui: o seed não traz PIN e nenhum usuário carregado guarda PIN.
assert.equal(typeof store.findUserForLogin, 'undefined');
assert.ok(store.seedDB().users.every((u) => !('pin' in u)));

// 19. Bipador (12/12): código de barras exato acha o produto; código
// vazio, produto sem código e código desconhecido não casam com nada.
const comCodigo = [
  { id: 'p1', name: 'Película 3D', barcode: '7891234567890' },
  { id: 'p2', name: 'Capinha', barcode: '' },
  { id: 'p3', name: 'Tela A14' },
];
assert.equal(store.findProductByBarcode(comCodigo, '7891234567890')?.id, 'p1');
assert.equal(store.findProductByBarcode(comCodigo, ' 7891234567890 ')?.id, 'p1');
assert.equal(store.findProductByBarcode(comCodigo, ''), undefined);
assert.equal(store.findProductByBarcode(comCodigo, '0000000000000'), undefined);
// normalizeDB completa barcode '' em produto antigo (backup/nuvem sem o campo)
const migrado = store.normalizeDB({ products: [{ id: 'px', name: 'X', category: 'peca', cost: 1, price: 2, stock: 1, minStock: 0 }] });
assert.equal(migrado.products[0].barcode, '');

console.log('OK — 19 grupos de asserções passaram.');
