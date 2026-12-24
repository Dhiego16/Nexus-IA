// Testes da fila única de popups do PDV (lógica pura, sem React).
// Roda com: node tests/popup.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-popup-test.mjs');
buildSync({ entryPoints: ['src/popupQueue.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const q = await import(out + '?v=' + Date.now());

// 1. Começa vazio
assert.equal(q.popupQueueLength(), 0);
assert.equal(q.currentPopup(), null);

// 2. alertPopup: vira o atual, resolve ao confirmar (OK)
let alertDone = false;
const a = q.alertPopup('Sem estoque de Tela.').then(() => { alertDone = true; });
assert.equal(q.popupQueueLength(), 1);
assert.equal(q.currentPopup().kind, 'alert');
assert.equal(q.currentPopup().message, 'Sem estoque de Tela.');
q.settlePopup(q.currentPopup().id, true);
await a;
assert.equal(alertDone, true);
assert.equal(q.popupQueueLength(), 0);
assert.equal(q.currentPopup(), null);

// 3. confirmPopup: resolve true ao Confirmar
const c1 = q.confirmPopup('Excluir Tela do estoque?');
assert.equal(q.currentPopup().kind, 'confirm');
q.settlePopup(q.currentPopup().id, true);
assert.equal(await c1, true);

// 4. confirmPopup: resolve false ao Cancelar
const c2 = q.confirmPopup('Excluir Tela do estoque?');
q.settlePopup(q.currentPopup().id, false);
assert.equal(await c2, false);

// 5. Fila: um só popup por vez, em ordem de chegada
const p1 = q.alertPopup('Primeiro');
const p2 = q.confirmPopup('Segundo');
const p3 = q.alertPopup('Terceiro');
assert.equal(q.popupQueueLength(), 3);
assert.equal(q.currentPopup().message, 'Primeiro');
q.settlePopup(q.currentPopup().id, true);
await p1;
assert.equal(q.currentPopup().message, 'Segundo');
q.settlePopup(q.currentPopup().id, false);
assert.equal(await p2, false);
assert.equal(q.currentPopup().message, 'Terceiro');
q.settlePopup(q.currentPopup().id, true);
await p3;
assert.equal(q.popupQueueLength(), 0);

// 6. Fechar id inexistente não quebra nem resolve nada
q.settlePopup(999999, true);
assert.equal(q.popupQueueLength(), 0);

// 7. Assinantes são avisados a cada mudança (abrir e fechar)
let calls = 0;
const unsub = q.subscribePopup(() => { calls += 1; });
const p4 = q.alertPopup('Aviso');
assert.equal(calls, 1);
q.settlePopup(q.currentPopup().id, true);
await p4;
assert.equal(calls, 2);
unsub();
const p5 = q.alertPopup('Sem assinante');
assert.equal(calls, 2);
q.settlePopup(q.currentPopup().id, true);
await p5;

// 8. confirmPopup com nome da ação no botão (ex.: "Limpar carrinho")
const c3 = q.confirmPopup('Limpar o carrinho?', 'Limpar carrinho');
assert.equal(q.currentPopup().confirmLabel, 'Limpar carrinho');
q.settlePopup(q.currentPopup().id, false);
assert.equal(await c3, false);
// Sem rótulo, o padrão continua "Confirmar"
const c4 = q.confirmPopup('Continuar?');
assert.equal(q.currentPopup().confirmLabel, 'Confirmar');
q.settlePopup(q.currentPopup().id, true);
assert.equal(await c4, true);

console.log('popup: 8 grupos OK');
