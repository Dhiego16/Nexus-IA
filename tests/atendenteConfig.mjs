// Configurações da atendente + deletes só do Dono (02/01/2027):
// atendente não vê avisos/mensagens automáticas nem Dados da loja nas
// Configurações (só troca a própria senha) e apagar registro inteiro
// é só do Dono no servidor (ideia 8 da análise de permissões).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = join(tmpdir(), 'kactus-role-access-atendente-test.mjs');
buildSync({ entryPoints: ['src/roleAccess.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const ra = await import(out + '?v=' + Date.now());

assert.equal(ra.settingsOnlyRole('caixa'), false, 'atendente vê avisos pendentes');
assert.equal(ra.attendantNoticesRole('caixa'), true);
assert.equal(ra.attendantNoticesRole('admin'), false, 'Dono sem lista/selinho de avisos');
assert.equal(ra.settingsOnlyRole('tecnico'), true);
assert.equal(ra.settingsOnlyRole('admin'), false, 'Dono mantém Avisos e configurações');
assert.equal(ra.tabLabelForRole('notices', 'Avisos e configurações', 'caixa'), 'Avisos');
assert.equal(ra.tabLabelForRole('notices', 'Avisos e configurações', 'admin'), 'Avisos e configurações');
assert.equal(ra.shortTabLabelForRole('notices', 'Avisos', 'caixa'), 'Avisos');

const app = fs.readFileSync('src/App.tsx', 'utf8');
assert.match(app, /attendantNoticesRole\(user\.role\) \? <AttendantNotices/, 'atendente vê avisos pendentes');
assert.match(app, /settingsOnlyRole\(user\.role\) \? <TechnicianSettings/, 'técnico só senha; Dono vê Notifications');
assert.match(app, /user\.role === 'caixa' && <StatusToasts/, 'toast de OS só da atendente');
assert.match(app, /id === 'notices' && attendantNoticesRole\(user\.role\)[\s\S]{0,120}status === 'pendente'/, 'selinho de pendentes só da atendente');
const att = fs.readFileSync('src/components/AttendantNotices.tsx', 'utf8');
assert.match(att, /\[\.\.\.db\.notifications\]/, 'lista completa: pendente, enviado e descartado');
assert.doesNotMatch(att, /\.filter\(\(n\) => n\.status === 'pendente'\)\s*\.sort/, 'sem filtrar só pendentes na lista');
assert.match(att, /pill amber[\s\S]*pill green[\s\S]*pill gray/, 'selo de estado igual era antes');
assert.match(att, /status === 'pendente'/, 'contagem de pendentes continua');
assert.doesNotMatch(att, /Descartar|Editar|update\(/, 'lista da atendente é somente leitura');
assert.match(att, /TechnicianSettings/, 'trocar a própria senha continua na tela');
// Fila offline da atendente não gera diff que o servidor barra:
// descartar/reescrever aviso só no aparelho do Dono.
assert.match(app, /const velhos = user\?\.role === 'admin' \? staleUnitvNoticeIds/);
assert.match(app, /refreshUnitvNoticeMessages\(atual\), \.\.\.refreshOrderNoticeMessages\(atual\)/);
assert.match(app, /if \(user\?\.role === 'admin'\) x\.message = reparo\.message/);

const settings = fs.readFileSync('src/components/TechnicianSettings.tsx', 'utf8');
assert.match(settings, /Trocar minha senha/);
assert.match(settings, /currentPin/, 'troca com a senha atual');
assert.doesNotMatch(settings, /Avisos de WhatsApp|Dados da loja|Mensagens automáticas|Equipe|Exportar backup/);

const stock = fs.readFileSync('src/components/Stock.tsx', 'utf8');
assert.match(stock, /user\.role === 'admin' && <button className="link-btn"/, 'excluir produto só Dono na tela');

const mig = fs.readFileSync('supabase/migrations/20270102000007_atendente_configuracoes_deletes.sql', 'utf8');
assert.match(mig, /private\.is_caixa\(\)/);
assert.match(mig, /settings_write_admin_only/, 'gravar settings/dados da loja/modelos só Dono');
assert.match(mig, /only_admin: settings/);
assert.match(mig, /notifications_edit_admin_only/, 'editar/descartar aviso só Dono');
assert.match(mig, /new\.message is distinct from old\.message/);
assert.match(mig, /new\.status = 'descartado'/);
assert.match(mig, /guard_delete_admin_only/, 'delete de registro inteiro só Dono');
assert.match(mig, /only_admin: excluir registro/);
for (const t of ['sales', 'expenses', 'cash_sessions', 'subscriptions', 'customers', 'products', 'device_sales', 'receivables', 'notifications']) {
  assert.ok(mig.includes(`'${t}'`), `delete fechado em ${t}`);
}
assert.match(mig, /create policy admin_delete/, 'RLS de delete só Dono');
// Item/foto em edição e compatibilidade não entram na trava.
assert.doesNotMatch(mig, /'order_photos','compatibilities'|'compatibilities','order_photos'/);
// Ideia 4: nota fiscal — atendente emite; cancelar/exportar só Dono.
const nfseApi = fs.readFileSync('api/nfse.ts', 'utf8');
assert.match(nfseApi, /Exportar os XMLs do mês é só do Dono/);
assert.match(nfseApi, /Cancelar nota fiscal é só do Dono/);
assert.match(nfseApi, /Certificado da nota fiscal é só do Dono/);
const nfseTab = fs.readFileSync('src/components/NfseTab.tsx', 'utf8');
assert.match(nfseTab, /user\.role === 'admin' && \(\s*<>\s*<button className="btn secondary" onClick=\{\(\) => baixar\(/, 'exportar lista/XMLs só Dono na tela');
const nfsePanel = fs.readFileSync('src/components/NfsePanel.tsx', 'utf8');
assert.match(nfsePanel, /invoice\?\.status === 'autorizada' && user\.role === 'admin'/, 'cancelar só Dono na tela');
assert.match(nfsePanel, /Emitir NFS-e/, 'atendente continua emitindo');
console.log('atendenteConfig ok');

// Dono sem lista de avisos pendentes nem descartar (02/01/2027):
// fica a configuração de mensagem automática + Mensagens UniTV, com
// sinal simples de aviso preso; a fila continua por baixo.
const notif = fs.readFileSync('src/components/Notifications.tsx', 'utf8');
assert.doesNotMatch(notif, /Descartar|ordenarAvisosPorData|Marcar como enviado|Editar texto/);
assert.doesNotMatch(notif, /tab === 'avisos'/);
assert.match(notif, /WhatsApp automático/);
assert.match(notif, /Mensagens UniTV/);
assert.doesNotMatch(notif, /aviso preso|avisos presos|aguardando envio/);
