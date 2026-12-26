// Testes da busca de garantia do balcão (telefone ou nº da OS).
// A lógica vive em store.ts (warrantyEndDate/warrantyStatus/searchWarranty)
// para ser testada aqui sem navegador e sem tocar nos dados reais da loja.
// Roda com: node tests/warrantySearch.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

mkdirSync(tmpdir(), { recursive: true });
const out = join(tmpdir(), 'kactus-warranty-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

let n = 0;
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };
const eq = assert.equal;

// ---- Conta de 3 meses a partir da entrega ----

t('entrega + 3 meses, virada de ano', () => {
  eq(store.warrantyEndDate('2026-12-08', 3), '2027-03-08');
  eq(store.warrantyEndDate('2026-12-31', 3), '2027-03-31');
  eq(store.warrantyEndDate('2026-10-15', 3), '2027-01-15');
});

t('fim de mês não estoura para o mês seguinte', () => {
  eq(store.warrantyEndDate('2027-01-31', 3), '2027-04-30');
  eq(store.warrantyEndDate('2026-08-31', 3), '2026-11-30');
});

t('fevereiro: último dia, ano comum e bissexto', () => {
  eq(store.warrantyEndDate('2026-11-30', 3), '2027-02-28');
  eq(store.warrantyEndDate('2026-11-29', 3), '2027-02-28');
  eq(store.warrantyEndDate('2023-11-29', 3), '2024-02-29');
  eq(store.warrantyEndDate('2023-11-30', 3), '2024-02-29');
});

t('sem data de entrega não calcula prazo', () => {
  eq(store.warrantyEndDate('', 3), '');
  const s = store.warrantyStatus('', 3, '2026-12-25');
  eq(s.state, 'sem-data');
  eq(s.endDate, '');
  eq(s.daysRemaining, null);
});

t('situação: válida com dias restantes, vence hoje, vencida', () => {
  const valida = store.warrantyStatus('2026-12-08', 3, '2026-12-25');
  eq(valida.state, 'valida');
  eq(valida.endDate, '2027-03-08');
  eq(valida.daysRemaining, 73);
  const hoje = store.warrantyStatus('2026-09-25', 3, '2026-12-25');
  eq(hoje.state, 'valida');
  eq(hoje.daysRemaining, 0);
  const vencida = store.warrantyStatus('2026-09-20', 3, '2026-12-25');
  eq(vencida.state, 'vencida');
  eq(vencida.endDate, '2026-12-20');
  eq(vencida.daysRemaining, -5);
});

// ---- Busca por telefone ou nº da OS (dados fictícios) ----

const customers = [
  { id: 'c1', name: 'Maria Silva', phone: '(62) 99999-1234' },
  { id: 'c2', name: 'João Santos', phone: '62988887777' },
];
const orders = [
  { id: 'o1', number: 1005, customerId: 'c1', deliveredAt: '2026-12-08' },
  { id: 'o2', number: 1009, customerId: 'c1', deliveredAt: '2026-09-20' },
  { id: 'o3', number: 1012, customerId: 'c1', deliveredAt: '' },
  { id: 'o4', number: 1015, customerId: 'c2', deliveredAt: '2026-12-20' },
];
const HOJE = '2026-12-25';

t('telefone formatado lista todas as OS do cliente', () => {
  const r = store.searchWarranty(orders, customers, '(62) 99999-1234', 3, HOJE);
  eq(r.length, 3);
  eq(r[0].order.number, 1005); // entrega mais recente primeiro
  eq(r[0].customerName, 'Maria Silva');
  eq(r[0].status.state, 'valida');
  eq(r[0].status.endDate, '2027-03-08');
  eq(r[1].order.number, 1009);
  eq(r[1].status.state, 'vencida');
  eq(r[2].order.number, 1012);
  eq(r[2].status.state, 'sem-data');
});

t('telefone sem formatação e sem DDD também acha', () => {
  eq(store.searchWarranty(orders, customers, '62999991234', 3, HOJE).length, 3);
  eq(store.searchWarranty(orders, customers, '99999-1234', 3, HOJE).length, 3);
  eq(store.searchWarranty(orders, customers, '999991234', 3, HOJE).length, 3);
  eq(store.searchWarranty(orders, customers, '(62) 98888-7777', 3, HOJE).length, 1);
});

t('número da OS, com ou sem #', () => {
  const r = store.searchWarranty(orders, customers, '1009', 3, HOJE);
  eq(r.length, 1);
  eq(r[0].order.number, 1009);
  eq(r[0].status.state, 'vencida');
  eq(store.searchWarranty(orders, customers, '#1015', 3, HOJE)[0].customerName, 'João Santos');
});

t('sem correspondência devolve lista vazia', () => {
  eq(store.searchWarranty(orders, customers, '(62) 97777-0000', 3, HOJE).length, 0);
  eq(store.searchWarranty(orders, customers, '9999', 3, HOJE).length, 0);
  eq(store.searchWarranty(orders, customers, '', 3, HOJE).length, 0);
  eq(store.searchWarranty(orders, customers, '1234', 3, HOJE).length, 0);
});

console.log(`\nwarrantySearch: ${n} testes ok`);
