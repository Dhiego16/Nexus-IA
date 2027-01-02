// Auditoria app/API 30/12/2026 (Vision): PIN fraco/bootstrap/troca
// obrigatória, refresh na abertura, entrada offline com cache, logout
// limpando cache, rate limit persistente da
// IA, sem config da Vercel e caminho Firestore removido.
// Fakes em memória — sem rede, sem credencial, sem usuário real.
import { buildSync } from 'esbuild';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const bundleDir = join(process.cwd(), 'node_modules', '.cache', 'kactus-tests');
mkdirSync(bundleDir, { recursive: true });
function bundle(entry, outName) {
  const out = join(bundleDir, outName);
  buildSync({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out });
  return out;
}
const v = '?v=' + Date.now();
const loginMod = await import(bundle('api/login.ts', 'aud-login.mjs') + v);
const changePinMod = await import(bundle('api/change-pin.ts', 'aud-changepin.mjs') + v);
const refreshMod = await import(bundle('api/refresh.ts', 'aud-refresh.mjs') + v);
const aiMod = await import(bundle('api/compatibility-ai.ts', 'aud-ai.mjs') + v);
const cryptoMod = await import(bundle('api/_lib/crypto.ts', 'aud-crypto.mjs') + v);
const pinApi = await import(bundle('api/_lib/pinPolicy.ts', 'aud-pin-api.mjs') + v);
const pinSrc = await import(bundle('src/pinPolicy.ts', 'aud-pin-src.mjs') + v);
const sessionMod = await import(bundle('src/sessionLocal.ts', 'aud-session.mjs') + v);

let n = 0;
const t = async (name, fn) => { n += 1; await fn(); console.log(`ok ${n} — ${name}`); };
const fakeRes = () => ({
  code: null, body: null, headers: {},
  status(c) { this.code = c; return this; },
  json(b) { this.body = b; },
  setHeader(k, val) { this.headers[k] = val; },
});
const req = (body, headers = {}) => ({ method: 'POST', headers, body });

// Fake das RPCs: usuários simulados (seed com senha inicial antiga,
// usuário com senha própria forte, seed sem credencial).
function makeDeps() {
  const users = new Map([
    ['u-admin', { id: 'u-admin', authUuid: 'uuid-admin', name: 'Dono', role: 'admin', active: true }],
    ['u-caixa', { id: 'u-caixa', authUuid: 'uuid-caixa', name: 'Caixa', role: 'caixa', active: true }],
    ['u-tecnico', { id: 'u-tecnico', authUuid: 'uuid-tecnico', name: 'Tecnico', role: 'tecnico', active: true }],
  ]);
  const creds = new Map([
    ['u-admin', { ...cryptoMod.hashPin('481516'), failedAttempts: 0, lockedUntil: null, tokenVersion: 1, mustChangePin: false }],
    ['u-caixa', { ...cryptoMod.hashPin('1234'), failedAttempts: 0, lockedUntil: null, tokenVersion: 1, mustChangePin: false }],
    // u-tecnico sem credencial (bootstrap)
  ]);
  const refresh = new Map();
  const rateBuckets = new Map();
  const lookup = (u) => u ? {
    user: { ...u },
    credential: creds.has(u.id) ? {
      salt: creds.get(u.id).salt ?? null, hash: creds.get(u.id).hash ?? null,
      params: {}, failedAttempts: creds.get(u.id).failedAttempts,
      lockedUntil: creds.get(u.id).lockedUntil,
      tokenVersion: creds.get(u.id).tokenVersion,
      mustChangePin: creds.get(u.id).mustChangePin === true,
    } : null,
  } : null;
  // OS duplicadas: mesmo número, clientes diferentes (status).
  const orders = [
    { number: 1001, phone: '62911112222', deviceModel: 'Do outro cliente', createdAt: '2026-12-01' },
    { number: 1001, phone: '62988887777', deviceModel: 'Certa antiga', createdAt: '2026-12-02' },
    { number: 1001, phone: '(62) 98888-7777', deviceModel: 'Certa recente', createdAt: '2026-12-03' },
  ];
  const deps = {
    jwtSecret: 'segredo-de-teste',
    async rest() { return []; },
    async rpc(name, args) {
      switch (name) {
        case 'auth_lookup_user': {
          const u = [...users.values()].find(
            (x) => x.name.toLowerCase() === String(args.p_username).toLowerCase() && x.active);
          return lookup(u);
        }
        case 'auth_lookup_user_by_id': return lookup(users.get(args.p_user_id));
        case 'auth_begin_login_attempt': {
          const c = creds.get(args.p_user_id);
          if (!c?.hash) return false;
          if (c.lockedUntil && Date.parse(c.lockedUntil) > Date.now()) return false;
          c.failedAttempts = c.lockedUntil ? 1 : c.failedAttempts + 1;
          c.lockedUntil = c.failedAttempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
          return true;
        }
        case 'auth_record_login_failure': {
          const c = creds.get(args.p_user_id) ?? { failedAttempts: 0, tokenVersion: 1 };
          c.failedAttempts += 1; creds.set(args.p_user_id, c);
          return { failedAttempts: c.failedAttempts, lockedUntil: null };
        }
        case 'auth_record_login_success': {
          let c = creds.get(args.p_user_id);
          if (!c) { c = { failedAttempts: 0, tokenVersion: 1 }; creds.set(args.p_user_id, c); }
          if (args.p_salt) { c.salt = args.p_salt; c.hash = args.p_hash; }
          c.failedAttempts = 0; c.lockedUntil = null;
          if (typeof args.p_must_change_pin === 'boolean') c.mustChangePin = args.p_must_change_pin;
          return { tokenVersion: c.tokenVersion };
        }
        case 'auth_create_refresh_token':
          refresh.set(args.p_token_hash, { userId: args.p_user_id, familyId: args.p_family_id, used: false, revoked: false });
          return 'id';
        case 'auth_rotate_refresh_token': {
          const old = refresh.get(args.p_old_token_hash);
          if (!old || old.used || old.revoked) return { result: 'invalid' };
          old.used = true;
          refresh.set(args.p_new_token_hash, { userId: old.userId, familyId: old.familyId, used: false, revoked: false });
          const u = users.get(old.userId);
          return { result: 'ok', user: { ...u, tokenVersion: creds.get(u.id).tokenVersion, mustChangePin: creds.get(u.id).mustChangePin === true } };
        }
        case 'auth_set_pin': {
          let c = creds.get(args.p_user_id);
          if (!c) { c = { failedAttempts: 0, tokenVersion: 1 }; creds.set(args.p_user_id, c); }
          c.salt = args.p_salt; c.hash = args.p_hash;
          c.failedAttempts = 0; c.lockedUntil = null; c.tokenVersion += 1; c.mustChangePin = false;
          for (const r of refresh.values()) if (r.userId === args.p_user_id) r.revoked = true;
          return { tokenVersion: c.tokenVersion };
        }
        case 'consume_rate_limit': {
          const cur = (rateBuckets.get(args.p_key) ?? 0) + 1;
          rateBuckets.set(args.p_key, cur);
          return cur <= args.p_limit;
        }
        default: throw new Error('rpc desconhecida ' + name);
      }
    },
  };
  return { deps, creds, rateBuckets };
}

await t('política de PIN: fraca recusada, forte aceita (servidor = tela)', () => {
  const fracas = ['1234', '4321', '1111', '0000', '1212', '123123', '123456',
    '654321', '8901', '2580', 'qwerty', 'senha', '2026', 'abcd', '112233'];
  const fortes = ['481516', '902731', '135790', '739201', '864209', '507193'];
  for (const p of fracas) {
    assert.equal(pinApi.isWeakPin(p), true, p);
    assert.equal(pinSrc.isWeakPin(p), true, p);
    assert.ok(pinApi.newPinError(p), p);
  }
  for (const p of fortes) {
    assert.equal(pinApi.isWeakPin(p), false, p);
    assert.equal(pinApi.newPinError(p), null, p);
  }
  assert.match(pinApi.newPinError('12'), /pelo menos 6/);
  // Só números inteiros (02/01/2027): senha nova com letra é recusada.
  assert.match(pinApi.newPinError('kactus9'), /só pode ter números/);
  assert.match(pinApi.newPinError('x9k2m7'), /só pode ter números/);
});

await t('login com senha inicial antiga força troca; senha própria forte não', async () => {
  const { deps, creds } = makeDeps();
  const caixa = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Caixa', pin: '1234' }), caixa);
  assert.equal(caixa.code, 200);
  assert.equal(caixa.body.mustChangePin, true);
  assert.equal(creds.get('u-caixa').mustChangePin, true, 'marca gravada no banco');
  const dono = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Dono', pin: '481516' }), dono);
  assert.equal(dono.code, 200);
  assert.equal(dono.body.mustChangePin, false, 'quem tem senha própria entra normal');
});

await t('refresh na abertura devolve sessão e não burla a troca obrigatória', async () => {
  const { deps } = makeDeps();
  const login = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Caixa', pin: '1234' }), login);
  const cookie = login.headers['Set-Cookie'].split(';')[0];
  const r = fakeRes();
  await refreshMod.createRefreshHandler(deps)(req({ backend: 'supabase' }, { cookie }), r);
  assert.equal(r.code, 200);
  assert.equal(r.body.user.id, 'u-caixa');
  assert.equal(r.body.mustChangePin, true, 'refresh também obriga a trocar');
});

await t('bootstrap: sem BOOTSTRAP_PIN ninguém entra; com ele, entra e troca', async () => {
  const { deps } = makeDeps();
  const sem = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Tecnico', pin: '1234' }), sem);
  assert.equal(sem.code, 401, 'senha inicial conhecida não existe mais');
  const fraco = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, { BOOTSTRAP_PIN: '1234' })(
    req({ username: 'Tecnico', pin: '1234' }), fraco);
  assert.equal(fraco.code, 401, 'bootstrap fraco é ignorado');
  const com = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, { BOOTSTRAP_PIN: '739201' })(
    req({ username: 'Tecnico', pin: '739201' }), com);
  assert.equal(com.code, 200);
  assert.equal(com.body.mustChangePin, true, 'bootstrap obriga a definir senha própria');
});

await t('change-pin recusa senha fraca (própria e admin) e aceita forte', async () => {
  const { deps, creds } = makeDeps();
  const login = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Caixa', pin: '1234' }), login);
  const tok = login.body.token;
  for (const fraca of ['123456', '111111', '654321', '121212']) {
    const r = fakeRes();
    await changePinMod.createSupabaseChangePinHandler(deps)(
      req({ userId: 'u-caixa', currentPin: '1234', newPin: fraca }, { authorization: `Bearer ${tok}` }), r);
    assert.equal(r.code, 400, fraca);
    assert.match(r.body.error, /fácil de adivinhar/);
  }
  const ok = fakeRes();
  await changePinMod.createSupabaseChangePinHandler(deps)(
    req({ userId: 'u-caixa', currentPin: '1234', newPin: '902731' }, { authorization: `Bearer ${tok}` }), ok);
  assert.equal(ok.code, 200);
  assert.equal(creds.get('u-caixa').mustChangePin, false, 'troca limpa a marca');
  const relogin = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Caixa', pin: '902731' }), relogin);
  assert.equal(relogin.code, 200);
  assert.equal(relogin.body.mustChangePin, false);
});

await t('IA: limite persistente no banco (consume_rate_limit) segura a cota', async () => {
  const { deps, rateBuckets } = makeDeps();
  const login = fakeRes();
  await loginMod.createSupabaseLoginHandler(deps, {})(req({ username: 'Dono', pin: '481516' }), login);
  let chamadas = 0;
  const handler = aiMod.createSupabaseCompatibilityAiHandler(deps, async () => {
    chamadas += 1;
    return { ok: true, candidates: [] };
  });
  // Esgota o limite do usuário direto no "banco" (outra instância).
  rateBuckets.set('gemini-user:u-admin', 30);
  const r = fakeRes();
  await handler(req({ model: 'Galaxy A15' },
    { authorization: `Bearer ${login.body.token}`, 'x-forwarded-for': '8.8.8.8' }), r);
  assert.equal(r.code, 200);
  assert.equal(r.body.available, false);
  assert.equal(r.body.reason, 'limite', 'tela avisa o limite');
  assert.equal(chamadas, 0, 'IA não é chamada quando limitado');
});

await t('sessão local: marcador sem segredo, logout limpa só cache do PDV', () => {
  const store = new Map([
    ['kactus-pdv-db-v1', '{}'], ['kactus-pdv-outbox-v1:supabase', '{"v":1,"diffs":[{}]}'],
    ['kactus-pdv-sync-v1:supabase', '{}'], ['kactus-whatsapp-local', '{"chave":"fica"}'],
    ['kactus-imprimir-automatico', '1'], ['outro-site', 'fica'],
  ]);
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  sessionMod.saveSessionMarker({ id: 'u-caixa', name: 'Caixa', role: 'caixa' }, false, storage);
  const marker = sessionMod.loadSessionMarker(storage);
  assert.equal(marker.user.id, 'u-caixa');
  assert.deepEqual(Object.keys(marker).sort(), ['mustChangePin', 'savedAt', 'user'], 'marcador sem segredo');
  assert.equal(sessionMod.hasPendingOutbox(storage), true);
  sessionMod.clearPdvLocalCache(storage);
  assert.equal(store.has('kactus-pdv-db-v1'), false);
  assert.equal(store.has('kactus-pdv-outbox-v1:supabase'), false);
  assert.equal(store.has(sessionMod.SESSION_MARKER_KEY), false);
  assert.equal(store.get('kactus-whatsapp-local'), '{"chave":"fica"}', 'config do aparelho fica');
  assert.equal(store.get('outro-site'), 'fica', 'só dados do PDV saem');
});

await t('App: refresh na abertura, entrada offline e logout limpando cache', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  assert.match(app, /fetch\('\/api\/refresh'/, 'refresh na abertura');
  assert.match(app, /loadSessionMarker/, 'offline só para quem já logou no aparelho');
  assert.match(app, /setOfflineEntry\(true\)/);
  assert.match(app, /clearPdvLocalCache\(\)/);
  assert.match(app, /clearLocalSnapshot\(\)/);
  assert.match(app, /mustChangePin/, 'troca obrigatória na tela');
  assert.match(app, /Troque sua senha/);
});

await t('sem vercel.json: produção é Cloudflare, endereço antigo excluído', () => {
  assert.equal(existsSync('vercel.json'), false, 'config da Vercel removida');
});

await t('caminho Firestore removido do código e das dependências', () => {
  for (const f of ['src/cloudFirestore.ts', 'api/_lib/admin.ts', 'firestore.rules']) {
    assert.equal(existsSync(f), false, f);
  }
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.ok(!('firebase' in pkg.dependencies));
  assert.ok(!('firebase-admin' in pkg.dependencies));
  for (const f of ['api/login.ts', 'api/change-pin.ts',
    'api/compatibility-ai.ts', 'api/reset-data.ts', 'src/cloud.ts']) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /from 'firebase|getAdmin|cloudFirestore/, f);
  }
  assert.doesNotMatch(readFileSync('api/login.ts', 'utf8'), /SEED_PIN|pin === '1234'/,
    'sem senha inicial conhecida no código');
});

console.log(`auditoriaApp: ${n} testes ok`);
