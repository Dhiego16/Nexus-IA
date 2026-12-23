// WhatsApp automático pelo PC da loja (pedido do Dhiego em 23/12/2026,
// servidor local, sem Oracle e sem mensalidade).
// Roda com: node tests/whatsappLocal.mjs
import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-whatsapp-local-test.mjs');
buildSync({ entryPoints: ['src/whatsappLocal.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const wa = await import(out + '?v=' + Date.now());

// Só aviso pendente com telefone entra no envio automático.
assert.equal(wa.deveEnviarAutomatico({ status: 'pendente', phone: '62999990000' }), true);
assert.equal(wa.deveEnviarAutomatico({ status: 'pendente', phone: '' }), false, 'aviso interno sem telefone não envia');
assert.equal(wa.deveEnviarAutomatico({ status: 'enviado', phone: '62999990000' }), false);
assert.equal(wa.deveEnviarAutomatico({ status: 'descartado', phone: '62999990000' }), false);
assert.equal(wa.deveEnviarAutomatico({ status: 'pendente', phone: '62999990000', sentVia: 'automatico' }), false, 'não duplica');

// Configuração desligada por padrão e endereço local.
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const cfg = wa.loadWhatsappConfig();
assert.equal(cfg.ativo, false, 'automático nasce desligado');
assert.equal(cfg.endereco, 'http://127.0.0.1:3333');

// A chave fica só neste aparelho: nada de chave no código nem na nuvem.
const fonte = readFileSync('src/whatsappLocal.ts', 'utf8');
assert.match(fonte, /localStorage/);
assert.doesNotMatch(fonte, /firestore|cloud/i);

// App tenta enviar e só marca enviado com confirmação do gateway.
const app = readFileSync('src/App.tsx', 'utf8');
assert.match(app, /gatewayStatus\(cfg\)/);
assert.match(app, /x\.sentVia = 'automatico'/);
assert.match(app, /if \(!cfg\.ativo \|\| !cfg\.chave/);

// Botão manual continua como reserva.
const notif = readFileSync('src/components/Notifications.tsx', 'utf8');
assert.match(notif, /Enviar no WhatsApp/);
assert.match(notif, /Enviar teste para mim/);
assert.match(notif, /Enviar avisos automaticamente neste PC/);

console.log('whatsappLocal: ok');
