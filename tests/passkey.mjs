import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
buildSync({ entryPoints: ['api/passkey.ts', 'api/_lib/supabase.ts', 'api/login.ts', 'api/_lib/crypto.ts'], bundle: true, format: 'esm', platform: 'node', outdir: tmpdir(), outExtension: { '.js': '.mjs' } });
const api = await import(join(tmpdir(), 'passkey.mjs') + '?v=' + Date.now());
const sb = await import(join(tmpdir(), '_lib/supabase.mjs') + '?v=' + Date.now());
assert.equal(api.rpIdFromHost('kactus-pdv.cj22233333.workers.dev:443'), 'kactus-pdv.cj22233333.workers.dev');

const creds = [];
const forgotten = [];
let approval = null;
const challenges = [];
const deps = {
  jwtSecret: 'segredo-de-teste',
  async rpc(name, args) {
    if (name === 'auth_lookup_user_by_id') return { user: { id: 'u-admin', authUuid: 'uuid-1', name: 'Dono', role: 'admin', active: true }, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } };
    if (name === 'auth_record_login_success' || name === 'auth_create_trusted_device') return name === 'auth_create_trusted_device' ? true : { tokenVersion: 1 };
    if (name === 'consume_rate_limit' || name === 'auth_begin_login_attempt') return true;
    if (name === 'auth_revoke_trusted_devices' || name === 'auth_revoke_refresh_token' || name === 'auth_revoke_refresh_tokens') { forgotten.push(name); return true; }
    if (name === 'auth_create_passkey_approval') { approval = { id: '123e4567-e89b-12d3-a456-426614174099', user: args.p_user_id, hash: args.p_secret_hash, status: 'pending' }; return approval.id; }
    if (name === 'auth_passkey_approval_status') return approval && args.p_id === approval.id && args.p_user_id === approval.user ? approval.status : null;
    if (name === 'auth_consume_passkey_approval') { if (approval?.status === 'approved') { approval.status = 'consumed'; return true; } return false; }
    if (name === 'auth_approve_passkey_approval') { if (approval?.status === 'pending' && args.p_secret_hash === approval.hash) { approval.status = 'approved'; return true; } return false; }
    return null;
  },
  async rest(path, init = {}) {
    if (path.startsWith('passkey_credentials?select')) return creds.filter((c) => !c.revoked_at);
    if (path === 'passkey_credentials' && init.method === 'POST') { creds.push(init.body); return null; }
    if (path.startsWith('passkey_credentials?credential_id') && init.method === 'PATCH') {
      const c = creds.find((x) => path.includes(encodeURIComponent(x.credential_id)));
      if (c) Object.assign(c, init.body);
      return null;
    }
    if (path === 'passkey_challenges' && init.method === 'POST') { const row = { id: '123e4567-e89b-12d3-a456-42661417400' + challenges.length, ...init.body }; challenges.push(row); return [row]; }
    if (path.startsWith('passkey_challenges?select')) return challenges.filter((c) => !c.consumed_at).slice(-1).reverse();
    if (path.startsWith('passkey_challenges?id') && init.method === 'PATCH') return null;
    return null;
  },
};
function fakeRes() { return { code: 0, body: null, headers: {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; }, setHeader(k, v) { this.headers[k] = v; } }; }
const handler = api.createPasskeyHandler(deps);
const req = (body, headers = {}) => ({ method: 'POST', headers: { host: 'kactus-pdv.cj22233333.workers.dev', ...headers }, body });

// Sem chave cadastrada: login Face ID explica e PIN segue reserva.
let res = fakeRes(); await handler(req({ action: 'loginOptions' }), res);
assert.equal(res.code, 404); assert.match(res.body.error, /PIN/);
// Listar sem login: 401.
res = fakeRes(); await handler(req({ action: 'list' }), res);
assert.equal(res.code, 401);
// Dono logado gera opções de cadastro com UV obrigatório e desafio guardado.
const { token } = sb.signStaffJwt(deps, { id: 'u-admin', authUuid: 'uuid-1', role: 'admin' }, 1);
res = fakeRes(); await handler(req({ action: 'registerOptions' }, { authorization: `Bearer ${token}` }), res);
assert.equal(res.code, 200);
assert.equal(res.body.options.rp.id, 'kactus-pdv.cj22233333.workers.dev');
assert.equal(res.body.options.authenticatorSelection.userVerification, 'required');
assert.equal(challenges.length, 1); assert.equal(challenges[0].purpose, 'register');
// Revogar marca revoked_at.
creds.push({ credential_id: 'cred-1', user_id: 'u-admin', public_key: 'x', counter: 0, transports: [], name: 'iPhone', created_at: new Date().toISOString(), last_used_at: null, revoked_at: null });
res = fakeRes(); await handler(req({ action: 'revoke', credentialId: 'cred-1' }, { authorization: `Bearer ${token}` }), res);
assert.equal(res.code, 200); assert.ok(creds[0].revoked_at);
// Login com chave revogada/desconhecida não entra.
res = fakeRes(); await handler(req({ action: 'loginVerify', response: { id: 'cred-1' } }), res);
assert.equal(res.code, 401);

const mig = readFileSync('supabase/migrations/20261231000018_passkey_dono.sql', 'utf8');
assert.match(mig, /passkey_credentials/); assert.match(mig, /revoke all/); assert.match(mig, /service_role/);
const app = readFileSync('src/App.tsx', 'utf8');
assert.doesNotMatch(app, /Entrar como Dono com Face ID/, 'sem botão de Face ID na tela de acesso');
assert.match(app, /requiresPasskey/, 'Face ID só em segundo plano após o PIN');
const notif = readFileSync('src/components/Notifications.tsx', 'utf8');
assert.match(notif, /PasskeyOwner/);
// Tentativas recentes recolhidas: mostra 3 e botão para ver tudo/menos.
const passkeyOwner = readFileSync('src/components/PasskeyOwner.tsx', 'utf8');
assert.match(passkeyOwner, /attempts\.slice\(0, 3\)/, 'histórico recolhido mostra só 3');
assert.match(passkeyOwner, /Ver tudo/, 'botão para abrir o histórico todo');
assert.match(passkeyOwner, /Mostrar menos/, 'botão para recolher de novo');
assert.doesNotMatch(passkeyOwner, /pin_aparelho_conhecido/, 'tela não lista aparelho conhecido');
const passkeyApiSrc = readFileSync('api/passkey.ts', 'utf8');
assert.match(passkeyApiSrc, /kind=neq\.pin_aparelho_conhecido/, 'leitura do histórico filtra conhecido antigo');
const cert = readFileSync('src/components/NfseCertificate.tsx', 'utf8');
assert.match(cert, /confirmOwnerPasskey/);
// Trava PIN+Face ID: Dono com chave cadastrada, PIN certo em aparelho
// novo NÃO recebe token; aparelho conhecido (cookie válido) entra.
const loginApi = await import(join(tmpdir(), 'login.mjs') + '?v=' + Date.now());
const cryptoLib = await import(join(tmpdir(), '_lib/crypto.mjs') + '?v=' + Date.now());
const pinHash = cryptoLib.hashPin('7391');
let knownOwner = null;
let trustedOwner = null;
const attempts = [];
let loginCreds = [{ credential_id: 'cred-1', revoked_at: null }];
const pinCertoRpcs = [];
const loginDeps = {
  jwtSecret: 'segredo-de-teste',
  async rpc(name) {
    if (name === 'auth_reset_login_attempts' || name === 'refund_rate_limit') { pinCertoRpcs.push(name); return null; }
    if (name === 'auth_lookup_user') return { user: { id: 'u-admin', authUuid: 'uuid-1', name: 'Dono', role: 'admin' }, credential: { salt: pinHash.salt, hash: pinHash.hash, tokenVersion: 1, mustChangePin: false } };
    if (name === 'auth_refresh_token_owner') return knownOwner;
    if (name === 'auth_rotate_trusted_device') return trustedOwner;
    if (name === 'auth_record_login_success') return { tokenVersion: 1 };
    if (name === 'consume_rate_limit' || name === 'auth_begin_login_attempt') return true;
    return null;
  },
  async rest(path, init = {}) {
    if (path.startsWith('passkey_credentials?select')) return loginCreds;
    if (path === 'passkey_login_attempts') { attempts.push(init.body.kind); return null; }
    return null;
  },
};
const login = loginApi.createSupabaseLoginHandler(loginDeps);
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }), res);
assert.equal(res.body.requiresPasskey, true, 'PIN sozinho em aparelho novo não abre');
assert.equal(res.body.token, undefined);
knownOwner = 'u-admin';
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }, { cookie: 'pdv_refresh=abc' }), res);
assert.ok(res.body.token, 'aparelho conhecido entra');
// Aparelho confiável (pdv_trusted) entra direto mesmo sem sessão —
// sobrevive a Sair/trocar de usuário — e renova o cookie (rotação).
knownOwner = null; trustedOwner = 'u-admin';
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }, { cookie: 'pdv_trusted=abc' }), res);
assert.ok(res.body.token, 'aparelho confiável entra sem Face ID de novo');
const setCookies = [].concat(res.headers['Set-Cookie'] || []).join('\n');
assert.match(setCookies, /pdv_trusted=.+HttpOnly/, 'renova o aparelho confiável');
assert.match(setCookies, /pdv_refresh=.+HttpOnly/, 'sessão também emitida');
// Cookie confiável inválido/expirado volta a pedir Face ID.
trustedOwner = null;
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }, { cookie: 'pdv_trusted=velho' }), res);
assert.equal(res.body.requiresPasskey, true, 'confiável inválido pede Face ID');
// Histórico visível é só acesso estranho: aparelho conhecido entra
// e NÃO aparece; aparelho desconhecido aparece.
assert.deepEqual(attempts, ['pin_ok_aguardando_faceid', 'pin_ok_aguardando_faceid'], 'conhecido não polui o histórico');
// Revogar a última chave NÃO libera PIN em aparelho novo; aparelho
// conhecido entra para recadastrar.
loginCreds = [{ credential_id: 'cred-1', revoked_at: new Date().toISOString() }];
trustedOwner = null; knownOwner = null;
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }), res);
assert.equal(res.code, 403, 'revogada: PIN sozinho em aparelho novo bloqueado');
assert.equal(res.body.requiresPasskeyEnrollment, true);
assert.equal(res.body.token, undefined);
knownOwner = 'u-admin';
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }, { cookie: 'pdv_refresh=abc' }), res);
assert.ok(res.body.token, 'aparelho conhecido entra para recadastrar');
loginCreds = [{ credential_id: 'cred-1', revoked_at: null }]; knownOwner = null;
// PIN errado aparece no histórico; desconhecido sem chave ativa
// também; conhecido (acima) não.
res = fakeRes(); await login(req({ username: 'dono', pin: '0000' }), res);
assert.equal(res.code, 401, 'PIN errado recusado');
assert.deepEqual(attempts, ['pin_ok_aguardando_faceid', 'pin_ok_aguardando_faceid', 'pin_ok_sem_chave_ativa', 'pin_errado'], 'só acesso estranho no histórico');
// PIN certo (mesmo aguardando Face ID) não conta como falha:
// zera a trava e devolve o crédito do rate limit a cada acerto.
assert.equal(pinCertoRpcs.filter((n) => n === 'auth_reset_login_attempts').length, 6, 'PIN certo zera contador de falhas');
assert.equal(pinCertoRpcs.filter((n) => n === 'refund_rate_limit').length, 6, 'PIN certo devolve crédito do rate limit');
assert.match(app, /res\.status === 429/, 'tela mostra o limite de tentativas, não senha incorreta');
const mig4 = readFileSync('supabase/migrations/20261231000024_login_pin_certo_nao_trava.sql', 'utf8');
assert.match(mig4, /auth_reset_login_attempts/); assert.match(mig4, /refund_rate_limit/);
assert.match(mig4, /service_role/);
const mig2 = readFileSync('supabase/migrations/20261231000019_passkey_pin_seguro.sql', 'utf8');
assert.match(mig2, /passkey_login_attempts/); assert.match(mig2, /auth_refresh_token_owner/);

const mig3 = readFileSync('supabase/migrations/20261231000023_faceid_aparelho_confiavel.sql', 'utf8');
assert.match(mig3, /trusted_devices/); assert.match(mig3, /auth_rotate_trusted_device/);
assert.match(mig3, /auth_revoke_trusted_devices/); assert.match(mig3, /service_role/);
knownOwner = null; trustedOwner = null;
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }), res);
assert.ok(res.body.pendingToken, 'PIN certo emite token pendente curto');
assert.equal(sb.verifyStaffJwt(deps, res.body.pendingToken), null, 'token pendente nao e sessao');
assert.equal(sb.verifyPasskeyPending(deps, res.body.pendingToken)?.appUserId, 'u-admin');
// QR de aprovacao: cria, poll pendente, aprova (segredo certo), poll emite sessao 1x.
res = fakeRes(); await handler(req({ action: 'approvalCreate', pendingToken: 'lixo' }), res);
assert.equal(res.code, 401, 'sem PIN conferido nao gera QR');
const pendingToken = sb.signPasskeyPending(deps, 'u-admin', 1);
res = fakeRes(); await handler(req({ action: 'approvalCreate', pendingToken }), res);
assert.equal(res.code, 200); assert.ok(res.body.approvalId && res.body.secret);
const approvalId = res.body.approvalId;
res = fakeRes(); await handler(req({ action: 'approvalPoll', pendingToken, approvalId }), res);
assert.equal(res.body.status, 'pending'); assert.equal(res.body.token, undefined);
// segredo errado nao aprova
assert.equal(await deps.rpc('auth_approve_passkey_approval', { p_id: approvalId, p_secret_hash: sb.sha256Hex('errado'), p_user_id: 'u-admin' }), false);
assert.equal(await deps.rpc('auth_approve_passkey_approval', { p_id: approvalId, p_secret_hash: approval.hash, p_user_id: 'u-admin' }), true);
res = fakeRes(); await handler(req({ action: 'approvalPoll', pendingToken, approvalId }), res);
assert.ok(res.body.token, 'aprovado emite sessao no PC');
const approvalCookies = [].concat(res.headers['Set-Cookie'] || []).join('\n');
assert.match(approvalCookies, /pdv_trusted=/, 'PC vira aparelho confiavel');
res = fakeRes(); await handler(req({ action: 'approvalPoll', pendingToken, approvalId }), res);
assert.equal(res.code, 410, 'QR e uso unico');
const mig5 = readFileSync('supabase/migrations/20261231000025_passkey_aprovacao_qr.sql', 'utf8');
assert.match(mig5, /passkey_approvals/); assert.match(mig5, /auth_consume_passkey_approval/); assert.match(mig5, /service_role/);
assert.match(app, /approvalQr/, 'tela mostra QR de aprovacao');
assert.match(app, /aprovar/, 'iPhone abre tela de confirmacao');

// ---- Domínio novo (cópia Cloudflare): chave é por domínio ----
// Host do teste entra na lista; host desconhecido cai no atual
// (verificação falha fechada, nunca abre).
const TEST_HOST = 'kactus-pdv-teste.cj22233333.workers.dev';
assert.deepEqual(
  api.originFromReq({ headers: { 'x-forwarded-host': TEST_HOST } }),
  { rpID: TEST_HOST, origin: `https://${TEST_HOST}` },
);
// Gateway da Edge Function sobrescreve x-forwarded-host: o cabeçalho
// próprio do Worker manda.
assert.equal(
  api.originFromReq({ headers: { 'x-pdv-origin-host': TEST_HOST, 'x-forwarded-host': 'akoyflkpeyxwryyskouz.supabase.co' } }).rpID,
  TEST_HOST,
);
assert.deepEqual(
  api.originFromReq({ headers: { host: 'exemplo-invasor.com' } }),
  { rpID: 'kactus-pdv.cj22233333.workers.dev', origin: 'https://kactus-pdv.cj22233333.workers.dev' },
);
// Domínio definitivo futuro entra por variável do servidor.
assert.equal(
  api.originFromReq({ headers: { host: 'pdv.exemplo.com.br' } }, { PASSKEY_EXTRA_RP_IDS: 'pdv.exemplo.com.br' }).rpID,
  'pdv.exemplo.com.br',
);
const reqHost = (host, body, headers = {}) => ({ method: 'POST', headers: { host, ...headers }, body });
// Chave do endereço antigo excluído (Vercel) não é oferecida em
// produção nem aprova QR; chave do teste só no teste.
creds.push({ credential_id: 'cred-antiga', user_id: 'u-admin', public_key: 'x', counter: 0, transports: [], name: 'iPhone', rp_id: 'kactus-pdv.vercel.app', created_at: new Date().toISOString(), last_used_at: null, revoked_at: null });
creds.push({ credential_id: 'cred-teste', user_id: 'u-admin', public_key: 'x', counter: 0, transports: [], name: 'iPhone teste', rp_id: TEST_HOST, created_at: new Date().toISOString(), last_used_at: null, revoked_at: null });
res = fakeRes(); await handler(reqHost('kactus-pdv.cj22233333.workers.dev', { action: 'loginOptions' }), res);
assert.equal(res.code, 404, 'produção sem chave ativa própria não oferece a do endereço morto');
res = fakeRes(); await handler(reqHost(TEST_HOST, { action: 'loginOptions' }), res);
assert.equal(res.code, 200);
assert.equal(res.body.options.rpId, TEST_HOST);
assert.deepEqual(res.body.options.allowCredentials.map((c) => c.id), ['cred-teste'], 'teste não oferece chave de outro domínio');
// Cadastro no domínio novo: rp.id novo e exclude só das chaves dele.
res = fakeRes(); await handler(reqHost(TEST_HOST, { action: 'registerOptions' }, { authorization: `Bearer ${token}` }), res);
assert.equal(res.code, 200);
assert.equal(res.body.options.rp.id, TEST_HOST);
assert.deepEqual(res.body.options.excludeCredentials.map((c) => c.id), ['cred-teste']);
// Sem chave neste domínio e só com chave do endereço morto: QR
// NÃO aponta para a Vercel excluída (404 no iPhone em 02/01/2027).
creds.find((c) => c.credential_id === 'cred-teste').revoked_at = new Date().toISOString();
res = fakeRes(); await handler(reqHost(TEST_HOST, { action: 'approvalCreate', pendingToken: sb.signPasskeyPending(deps, 'u-admin', 1) }), res);
assert.equal(res.code, 200);
assert.equal(res.body.approveOrigin, null, 'QR nunca aponta para o endereço excluído');
const migRp = readFileSync('supabase/migrations/20270101000001_passkey_rp_id.sql', 'utf8');
assert.match(migRp, /add column if not exists rp_id/);
assert.match(migRp, /kactus-pdv\.vercel\.app/);
const frontPasskey = readFileSync('src/passkey.ts', 'utf8');
assert.match(frontPasskey, /approveOrigin/, 'tela usa a origem de aprovação do servidor');
assert.match(frontPasskey, /kactus-pdv-teste\.cj22233333\.workers\.dev/, 'origem do teste é conhecida na tela');
assert.doesNotMatch(frontPasskey, /vercel\.app/, 'tela não aceita origem do endereço excluído');
const migRpProd = readFileSync('supabase/migrations/20270102000008_passkey_rp_producao.sql', 'utf8');
assert.match(migRpProd, /set default 'kactus-pdv\.cj22233333\.workers\.dev'/, 'padrão da coluna é produção');
// Esquecer este aparelho: apaga lembrança+sessão deste aparelho,
// limpa os cookies e NÃO revoga a chave (próxima entrada PIN+Face ID).
creds.find((c) => c.credential_id === 'cred-antiga').revoked_at = null;
res = fakeRes();
await handler(req({ action: 'forgetDevice' }, { authorization: `Bearer ${token}`, cookie: 'pdv_trusted=abc; pdv_refresh=def' }), res);
assert.equal(res.code, 200);
assert.deepEqual(forgotten.slice(-2), ['auth_revoke_trusted_devices', 'auth_revoke_refresh_token']);
const forgetCookies = [].concat(res.headers['Set-Cookie'] || []).join('\n');
assert.match(forgetCookies, /pdv_trusted=;.*Max-Age=0/, 'limpa cookie do aparelho confiável');
assert.match(forgetCookies, /pdv_refresh=;.*Max-Age=0/, 'limpa cookie da sessão');
assert.equal(creds.find((c) => c.credential_id === 'cred-antiga').revoked_at, null, 'chave continua cadastrada');
assert.match(passkeyOwner, /Esquecer este aparelho/, 'botão de esquecer aparelho na tela');
assert.match(passkeyOwner, /não revogue a chave/, 'tela explica a diferença para revogar');
// Encerrar sessões: TODOS os aparelhos, inclusive este. Servidor
// revoga refresh+confiáveis, sobe token_version (JWT vigente morre)
// e limpa os cookies deste aparelho; a tela sai na hora e a volta
// é PIN + Face ID.
res = fakeRes();
await handler(req({ action: 'revokeSessions' }, { authorization: `Bearer ${token}`, cookie: 'pdv_trusted=abc; pdv_refresh=def' }), res);
assert.equal(res.code, 200);
assert.equal(forgotten.at(-1), 'auth_revoke_refresh_tokens');
const revokeCookies = [].concat(res.headers['Set-Cookie'] || []).join('\n');
assert.match(revokeCookies, /pdv_trusted=;.*Max-Age=0/, 'encerrar limpa cookie do aparelho confiável');
assert.match(revokeCookies, /pdv_refresh=;.*Max-Age=0/, 'encerrar limpa cookie da sessão');
assert.match(passkeyOwner, /inclusive este/, 'confirmação avisa que este aparelho também sai');
assert.match(passkeyOwner, /PIN \+ Face ID de novo/, 'confirmação avisa Face ID na volta');
assert.match(passkeyOwner, /onSessionsRevoked/, 'tela sai da sessão ao concluir');
assert.match(app, /onOwnerSessionsRevoked=\{logout\}/, 'App liga encerrar sessões ao Sair');
const migRevoke = readFileSync('supabase/migrations/20270101000003_encerrar_sessoes_dono.sql', 'utf8');
assert.match(migRevoke, /token_version = token_version \+ 1/, 'JWT vigente morre na hora');
assert.match(migRevoke, /trusted_devices/, 'aparelhos confiáveis apagados');
assert.match(migRevoke, /refresh_tokens/, 'sessões de renovação revogadas');
assert.match(migRevoke, /service_role/);
// Login com PIN certo e só chave ativa do endereço morto: não gera
// QR para o 404; cai no recadastro em aparelho conhecido.
loginCreds = [{ credential_id: 'cred-antiga', revoked_at: null, rp_id: 'kactus-pdv.vercel.app' }];
knownOwner = null; trustedOwner = null;
res = fakeRes(); await login(req({ username: 'dono', pin: '7391' }), res);
assert.equal(res.code, 403, 'só chave do endereço morto não abre QR');
assert.equal(res.body.requiresPasskeyEnrollment, true);
assert.equal(res.body.pendingToken, undefined);
console.log('passkey: ok');
