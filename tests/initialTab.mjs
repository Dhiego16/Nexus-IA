// Tela inicial por função (pedido do Dhiego em 23/12/2026):
// atendente -> PDV, técnico -> Ordens de Serviço, dono -> Painel.
// Roda com: node tests/initialTab.mjs
import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-initial-tab-test.mjs');
buildSync({ entryPoints: ['src/initialTab.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const it = await import(out + '?v=' + Date.now());

assert.equal(it.initialTabForRole('caixa'), 'pos', 'atendente entra no PDV');
assert.equal(it.initialTabForRole('tecnico'), 'orders', 'técnico entra nas OS');
assert.equal(it.initialTabForRole('admin'), 'dashboard', 'dono continua no Painel');
assert.equal(it.initialTabForRole('desconhecido'), 'orders', 'função desconhecida cai nas OS');

// A entrada usa a regra (e só na entrada: nada força a aba depois).
const app = readFileSync('src/App.tsx', 'utf8');
assert.match(app, /setTab\(initialTabForRole\(data\.user\.role\)\)/);
assert.doesNotMatch(app, /role === 'admin' \? 'dashboard' : 'orders'/);

// As telas iniciais são visíveis para cada função no menu.
assert.match(app, /\{ id: 'pos', label: 'PDV — Caixa', roles: \['admin', 'caixa'\] \}/);
assert.match(app, /\{ id: 'orders', label: 'Ordens de serviço', roles: \['admin', 'caixa', 'tecnico'\] \}/);
assert.match(app, /\{ id: 'dashboard', label: 'Painel do dono', roles: \['admin'\] \}/);

console.log('initialTab: ok');
