// Testes da previsão de entrega com hora (09/12): a OS agora aceita data +
// hora ("2026-12-09T15:40", o que o input datetime-local devolve) e valores
// antigos só com data ("2026-12-08") continuam mostrando só a data.
// A lógica vive em funções puras em store.ts para poder ser testada aqui
// sem navegador.
// Roda com: node tests/expectedDate.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-expected-date-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

// localStorage falso (em memória)
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};

let n = 0;
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };

// ---- fmtExpectedDate ----

t('com hora mostra dia/mês às hora:minuto', () => {
  assert.equal(store.fmtExpectedDate('2026-12-09T15:40'), '09/12 às 15:40');
  assert.equal(store.fmtExpectedDate('2026-12-09T08:05'), '09/12 às 08:05');
});

t('valor antigo só-data mostra só a data, como antes', () => {
  assert.equal(store.fmtExpectedDate('2026-12-09'), '09/12/2026');
  assert.equal(store.fmtExpectedDate('2026-12-09'), store.fmtDate('2026-12-09'));
});

t('vazio mostra traço', () => {
  assert.equal(store.fmtExpectedDate(''), '—');
});

t('com segundos mostra só hora:minuto', () => {
  assert.equal(store.fmtExpectedDate('2026-12-09T15:40:00'), '09/12 às 15:40');
});

// ---- quickExpectedDate (botões rápidos) ----

const base = new Date(2026, 11, 9, 15, 0, 0); // 09/12/2026 15:00, horário local

t('+40 min a partir de uma hora fixa', () => {
  assert.equal(store.quickExpectedDate(40, base), '2026-12-09T15:40');
});

t('+1h e +2h a partir de uma hora fixa', () => {
  assert.equal(store.quickExpectedDate(60, base), '2026-12-09T16:00');
  assert.equal(store.quickExpectedDate(120, base), '2026-12-09T17:00');
});

t('+40 min atravessa a meia-noite para o dia seguinte', () => {
  const late = new Date(2026, 11, 9, 23, 50, 0);
  assert.equal(store.quickExpectedDate(40, late), '2026-12-10T00:30');
});

// ---- toDatetimeLocalValue / normalizeExpectedDate (ida e volta do input) ----

t('data só vira T00:00 só na tela do input', () => {
  assert.equal(store.toDatetimeLocalValue('2026-12-09'), '2026-12-09T00:00');
  assert.equal(store.toDatetimeLocalValue('2026-12-09T15:40'), '2026-12-09T15:40');
  assert.equal(store.toDatetimeLocalValue(''), '');
});

t('T00:00 ao guardar volta a ser só a data', () => {
  assert.equal(store.normalizeExpectedDate('2026-12-09T00:00'), '2026-12-09');
  assert.equal(store.normalizeExpectedDate('2026-12-09T15:40'), '2026-12-09T15:40');
  assert.equal(store.normalizeExpectedDate('2026-12-09'), '2026-12-09');
  assert.equal(store.normalizeExpectedDate(''), '');
});

// ---- {previsao} da mensagem de WhatsApp ----

const settings = store.defaultSettings();
const baseOrder = {
  number: 1001, deviceBrand: 'Samsung', deviceModel: 'A14',
  laborCost: 0, parts: [], discount: 0,
};

t('mensagem "Em reparo" traz a hora quando há hora', () => {
  const msg = store.buildNotificationMessage(
    settings, { ...baseOrder, expectedDate: '2026-12-09T15:40' }, 'Teste', 'Em reparo',
  );
  assert.match(msg, /09\/12 às 15:40/);
});

t('mensagem "Em reparo" com valor antigo traz só a data', () => {
  const msg = store.buildNotificationMessage(
    settings, { ...baseOrder, expectedDate: '2026-12-09' }, 'Teste', 'Em reparo',
  );
  assert.match(msg, /09\/12\/2026/);
  assert.doesNotMatch(msg, /às/);
});

// ---- daysSince / Dashboard com valor com hora ----

t('daysSince vale a data, não a hora (Dashboard igual para os dois formatos)', () => {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 15, 40);
  const yesterday = new Date(today.getTime() - 86400000);
  const threeDaysAgo = new Date(today.getTime() - 3 * 86400000);
  assert.equal(store.daysSince(store.quickExpectedDate(0, today)), 0);
  assert.equal(store.daysSince(store.quickExpectedDate(0, yesterday)), 1);
  assert.equal(store.daysSince(store.quickExpectedDate(0, threeDaysAgo)), 3);
  // E o valor antigo só-data continua igual:
  assert.equal(store.daysSince(store.quickExpectedDate(0, threeDaysAgo).slice(0, 10)), 3);
});

// ---- Padrão do formulário de nova OS ----

t('o padrão da OS nova continua sendo o dia atual, só data', () => {
  const d = store.todayISO();
  assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(d.length, 10);
});

// ---- Datas impressas com ano (OS A4/cupom) ----

t('data/hora impressa sai dd/mm/aaaa, hh:mm', () => {
  const iso = new Date(2026, 11, 25, 23, 41).toISOString();
  assert.match(store.fmtDateTimeFull(iso), /^\d{2}\/\d{2}\/2026, \d{2}:\d{2}$/);
});

t('previsão impressa sai com ano; tela continua compacta', () => {
  assert.equal(store.fmtExpectedDateFull('2026-12-28T15:40'), '28/12/2026 às 15:40');
  assert.equal(store.fmtExpectedDateFull('2026-12-28'), '28/12/2026');
  assert.equal(store.fmtExpectedDate('2026-12-28T15:40'), '28/12 às 15:40');
});

console.log(`OK — ${n} grupos de asserções passaram.`);
