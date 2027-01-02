// POST /api/nfse — NFS-e padrão nacional direto na Sefin Nacional.
//
// Ações: state | draft | discardDraft | emit | cancel | xml | certState |
// certInstall | certRemove (certificado só do Dono).
// Autenticação igual ao change-pin: JWT da equipe + papel/token_version
// atuais no banco. Técnico não acessa nota fiscal; dono/atendente sim.
// Certificado A1 instalado pelo formulário seguro do PDV e guardado
// criptografado (chave só em variável sensível do servidor), ou das
// variáveis NFSE_CERT_* como reserva. Nunca pelo chat. Produção só
// com NFSE_ALLOW_PRODUCTION=1 no servidor E liberação do Dono na tela.
// Idempotência: uma nota viva por OS+ambiente (índice único), número
// da DPS reservado antes do envio e reusado em retry — clique duplo
// ou timeout nunca emite duas notas.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { bearerToken, readJsonBody, send, type ApiRequest, type ApiResponse } from './_lib/http.js';
import { resolveBackend } from './_lib/backend.js';
import {
  asAuthLookup,
  getSupabaseDeps,
  SUPABASE_MISSING_ERROR,
  verifyStaffJwt,
  type SupabaseDeps,
} from './_lib/supabase.js';
import { dbErrorMessage } from './_lib/dbError.js';
import {
  buildCancelInf,
  buildInfDps,
  certificateFromEnv,
  certificateInstalled,
  dpsId,
  fiscalMissing,
  gunzipB64,
  gzipB64,
  nfseNumberFromXml,
  parseFiscalConfig,
  sefinErrorText,
  sefinRequest,
  signEnveloped,
  type FiscalServerConfig,
} from './_lib/nfse.js';
import {
  CERT_PASSWORD_AAD,
  CERT_PFX_AAD,
  certificateEncryptionReady,
  certificateFromStored,
  encryptSecret,
  publicCertificate,
  validateCertificate,
  type StoredCertificateRow,
} from './_lib/nfseCertificate.js';

type Row = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0);

function publicInvoice(row: Row): Row {
  return {
    id: str(row.id),
    orderId: str(row.order_id),
    environment: str(row.environment),
    status: str(row.status),
    takerName: str(row.taker_name),
    takerDoc: str(row.taker_doc),
    takerPhone: str(row.taker_phone),
    takerEmail: str(row.taker_email),
    takerAddress: str(row.taker_address),
    takerDistrict: str(row.taker_district),
    takerCep: str(row.taker_cep),
    takerCityCode: str(row.taker_city_code) || '5220454',
    issRetention: num(row.iss_retention) === 2 ? 2 : 1,
    competenceDate: str(row.competence_date).slice(0, 10),
    description: str(row.description),
    serviceAmount: num(row.service_amount),
    partsAmount: num(row.parts_amount),
    discount: num(row.discount),
    dpsSeries: row.dps_series == null ? null : num(row.dps_series),
    dpsNumber: row.dps_number == null ? null : num(row.dps_number),
    dpsId: str(row.dps_id),
    accessKey: str(row.access_key),
    nfseNumber: str(row.nfse_number),
    rejection: str(row.rejection),
    cancelReason: str(row.cancel_reason),
    hasXml: Boolean(str(row.nfse_xml) || str(row.dps_xml)),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    authorizedAt: str(row.authorized_at),
  };
}

function saoPauloNow(now = new Date()): { issuedAt: string; today: string } {
  const sp = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const iso = sp.toISOString().slice(0, 19);
  return { issuedAt: `${iso}-03:00`, today: iso.slice(0, 10) };
}

/** Data válida YYYY-MM-DD de verdade (sem 31/02). */
// Rota local (02/01/2027): a Sefin derruba o mTLS da Edge (reset em
// todas as variações). O servidor prepara a DPS assinada e entrega um
// token curto (5 min, HMAC) amarrado à nota; o programinha do PC da
// loja troca o token pelo material do certificado DIRETO com o
// servidor (nunca passa pelo navegador) e faz o mTLS em Node, como
// no caminho antigo que funcionava. Replay dentro da janela só
// consulta/reposta a MESMA DPS (idempotente na Sefin).
function localJobToken(env: Record<string, string | undefined>, invoiceId: string, environment: string): string | null {
  const secret = (env.NFSE_CERT_ENCRYPTION_KEY || '').trim();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({ i: invoiceId, e: environment, exp: Date.now() + 5 * 60_000 })).toString('base64url');
  const sig = createHmac('sha256', secret).update(`nfse-local.${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyLocalJobToken(env: Record<string, string | undefined>, token: string): { i: string; e: string } | null {
  const secret = (env.NFSE_CERT_ENCRYPTION_KEY || '').trim();
  const [payload, sig] = String(token || '').split('.');
  if (!secret || !payload || !sig) return null;
  const expected = createHmac('sha256', secret).update(`nfse-local.${payload}`).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { i?: string; e?: string; exp?: number };
    if (!data.i || !data.e || !data.exp || data.exp < Date.now()) return null;
    return { i: data.i, e: data.e };
  } catch { return null; }
}

function validDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

interface Draft {
  takerName: string;
  takerDoc: string;
  takerPhone: string;
  takerEmail: string;
  takerAddress: string;
  takerDistrict: string;
  takerCep: string;
  takerCityCode: string;
  issRetention: number;
  competenceDate: string;
  description: string;
  serviceAmount: number;
  partsAmount: number;
  discount: number;
}

function parseDraft(raw: unknown, strict = true): Draft | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const draft: Draft = {
    takerName: str(d.takerName).trim().slice(0, 150),
    takerDoc: str(d.takerDoc).trim().slice(0, 20),
    takerPhone: str(d.takerPhone).trim().slice(0, 20),
    takerEmail: str(d.takerEmail).trim().slice(0, 80),
    takerAddress: str(d.takerAddress).trim().slice(0, 255),
    takerDistrict: str(d.takerDistrict).trim().slice(0, 60),
    takerCep: str(d.takerCep).replace(/\D/g, '').slice(0, 8),
    takerCityCode: str(d.takerCityCode).replace(/\D/g, '').slice(0, 7) || '5220454',
    // Padrão SEM retenção (CPF e CNPJ); retido só explícito (2).
    issRetention: num(d.issRetention) === 2 ? 2 : 1,
    competenceDate: str(d.competenceDate).slice(0, 10),
    description: str(d.description).trim().slice(0, 2000),
    serviceAmount: Math.round(num(d.serviceAmount) * 100) / 100,
    partsAmount: Math.round(num(d.partsAmount) * 100) / 100,
    discount: Math.round(num(d.discount) * 100) / 100,
  };
  if (draft.discount < 0 || draft.partsAmount < 0 || draft.serviceAmount < 0) return null;
  // Competência = data da prestação/conclusão, nunca futura (E0015).
  // Rascunho automático antigo pode vir sem o campo: o servidor
  // completa pela data da OS antes de emitir.
  if (draft.competenceDate && (!validDay(draft.competenceDate)
    || draft.competenceDate > saoPauloNow().today)) return null;
  if (!strict) return draft; // rascunho automático pode nascer incompleto
  if (!draft.description || !(draft.serviceAmount > 0)) return null;
  if (draft.discount > draft.serviceAmount) return null;
  const doc = draft.takerDoc.replace(/\D/g, '');
  if (doc && doc.length !== 11 && doc.length !== 14) return null;
  if (doc && !draft.takerName) return null;
  if (!doc && draft.takerName) return null; // nacional não aceita só nome
  return draft;
}

export function createNfseHandler(
  deps: SupabaseDeps | null,
  env: Record<string, string | undefined> = process.env,
  sefin: typeof sefinRequest = sefinRequest,
) {
  return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
    if (req.method !== 'POST') return send(res, 405, { error: 'Método não permitido.' });
    if (!deps) return send(res, 503, { error: SUPABASE_MISSING_ERROR });
    // Ações da rota local: sem JWT da equipe, só o token curto do job
    // (quem chama é o programinha do PC da loja, direto no servidor).
    const earlyBody = readJsonBody(req);
    const earlyAction = str(earlyBody.action);
    if (earlyAction === 'localFetch' || earlyAction === 'localResult') {
      const job = verifyLocalJobToken(env, str(earlyBody.jobToken));
      if (!job) return send(res, 401, { error: 'Token da rota local inválido ou vencido. Toque em emitir de novo.' });
      try {
        const rows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(job.i)}`)) as Row[];
        const invoice = Array.isArray(rows) ? rows[0] : undefined;
        if (!invoice || str(invoice.environment) !== job.e) {
          return send(res, 404, { error: 'Nota do job local não encontrada.' });
        }
        if (earlyAction === 'localFetch') {
          const settingsRows = (await deps.rest('settings?id=eq.1&select=cnpj')) as Row[];
          const cnpjLocal = str(settingsRows?.[0]?.cnpj).replace(/\D/g, '');
          let certLocal = null as ReturnType<typeof certificateFromEnv>;
          try {
            const certRows = (await deps.rest('nfse_certificate?id=eq.1&select=*')) as Row[];
            certLocal = certificateFromStored(env, Array.isArray(certRows) ? (certRows[0] as StoredCertificateRow) : undefined, cnpjLocal);
          } catch { certLocal = null; }
          certLocal = certLocal || certificateFromEnv(env);
          if (!certLocal) return send(res, 400, { error: 'Certificado A1 não instalado no servidor.' });
          if (!str(invoice.dps_xml) || !str(invoice.dps_id)) {
            return send(res, 400, { error: 'DPS ainda não preparada pelo servidor.' });
          }
          return send(res, 200, {
            environment: job.e,
            dpsId: str(invoice.dps_id),
            jaEnviando: str(invoice.status) === 'enviando',
            dpsXmlGZipB64: gzipB64(str(invoice.dps_xml)),
            certChainPem: certLocal.chainPem || certLocal.certificatePem,
            privateKeyPem: certLocal.privateKeyPem,
          });
        }
        // localResult: o programinha devolve o que a Sefin respondeu.
        const result = (earlyBody.result || {}) as Row;
        const patch: Row = { updated_at: new Date().toISOString() };
        if (str(result.nfseXmlGZipB64)) {
          const xml = gunzipB64(str(result.nfseXmlGZipB64));
          Object.assign(patch, {
            status: 'autorizada', access_key: str(result.chaveAcesso),
            nfse_number: nfseNumberFromXml(xml), nfse_xml: xml,
            rejection: '', authorized_at: new Date().toISOString(),
          });
        } else if (num(result.status) >= 400 && num(result.status) < 500 && result.json) {
          const rej = sefinErrorText(result.json as Record<string, unknown>, num(result.status));
          const history = str(invoice.rejection);
          Object.assign(patch, {
            status: 'rejeitada',
            rejection: history ? `${history}\nNova tentativa rejeitada: ${rej}` : rej,
          });
        } else {
          Object.assign(patch, {
            status: 'enviando',
            rejection: `A Sefin não respondeu com certeza se a nota saiu. Não emita outra: toque em Consultar/reenviar mesma DPS que o PDV consulta/reusa a mesma DPS. (detalhe: rota local pelo PC da loja — ${str(result.error) || `Sefin respondeu ${num(result.status)}`}; consulta da DPS: ${str(result.consult) || 'sem resposta'})`,
          });
        }
        const doneRows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(job.i)}`, {
          method: 'PATCH', prefer: 'return=representation', body: patch,
        })) as Row[];
        return send(res, 200, { invoice: publicInvoice(doneRows[0]) });
      } catch (e) {
        return send(res, 500, { error: dbErrorMessage(e) });
      }
    }
    const token = bearerToken(req);
    const claims = token ? verifyStaffJwt(deps, token) : null;
    if (!claims) return send(res, 401, { error: 'Não autorizado.' });

    try {
      const caller = asAuthLookup(
        await deps.rpc('auth_lookup_user_by_id', { p_user_id: claims.appUserId }),
      );
      if (
        !caller ||
        caller.user.active === false ||
        caller.user.role !== claims.appRole ||
        caller.credential?.tokenVersion !== claims.tokenVersion ||
      !caller.credential?.hash || caller.credential?.mustChangePin
      ) {
        return send(res, 401, { error: 'Não autorizado.' });
      }
      if (caller.user.role === 'tecnico') {
        return send(res, 403, { error: 'Nota fiscal é do dono/atendente.' });
      }

      const body = readJsonBody(req);
      const action = str(body.action);
      const orderId = str(body.orderId);

      const settingsRows = (await deps.rest('settings?id=eq.1&select=cnpj,fiscal_config')) as Row[];
      const settings = Array.isArray(settingsRows) ? settingsRows[0] : undefined;
      const cnpj = str(settings?.cnpj).replace(/\D/g, '');
      const cfg: FiscalServerConfig = parseFiscalConfig(settings?.fiscal_config);
      const missing = fiscalMissing(cfg, cnpj);
      const productionAllowed = env.NFSE_ALLOW_PRODUCTION === '1';

      // Certificado instalado pelo PDV (criptografado no banco) tem
      // prioridade; variáveis do servidor são a reserva antiga.
      const loadCertRow = async (): Promise<StoredCertificateRow | undefined> => {
        try {
          const rows = (await deps.rest('nfse_certificate?id=eq.1&select=*')) as Row[];
          return Array.isArray(rows) ? (rows[0] as StoredCertificateRow) : undefined;
        } catch {
          return undefined; // tabela ainda não migrada: trata como sem certificado
        }
      };
      const certRow = await loadCertRow();
      const storedCert = certificateFromStored(env, certRow, cnpj);
      const certReady = Boolean(storedCert) || certificateInstalled(env);
      const loadCertificate = () => storedCert || certificateFromEnv(env);

      // --- Certificado A1: só o Dono instala, troca e remove. ---
      if (action === 'certState' || action === 'certInstall' || action === 'certRemove') {
        if (caller.user.role !== 'admin') {
          return send(res, 403, { error: 'Certificado da nota fiscal é só do Dono.' });
        }
        if (action === 'certState') {
          return send(res, 200, {
            certificate: publicCertificate(certRow),
            encryptionReady: certificateEncryptionReady(env),
            envCertificate: certificateInstalled(env),
          });
        }
        if (action === 'certRemove') {
          if (body.confirm !== true) {
            return send(res, 400, { error: 'Confirme a remoção do certificado.' });
          }
          await deps.rest('nfse_certificate?id=eq.1', { method: 'DELETE' });
          return send(res, 200, { certificate: null });
        }
        // certInstall
        if (!certificateEncryptionReady(env)) {
          return send(res, 503, {
            error: 'A chave de criptografia do servidor ainda não foi configurada, então não dá para guardar o certificado com segurança. Nada foi salvo. Avise o suporte para ligar a variável sensível do servidor e tente de novo — nunca mande o certificado ou a senha no chat.',
          });
        }
        if (cnpj.length !== 14) {
          return send(res, 400, { error: 'Preencha o CNPJ da loja em Dados da loja antes de instalar o certificado.' });
        }
        const existing = publicCertificate(certRow);
        if (existing && body.confirmReplace !== true) {
          return send(res, 409, {
            error: 'Já existe um certificado instalado. Confirme a troca para substituir.',
            needsConfirmReplace: true,
            certificate: existing,
          });
        }
        const pfxB64 = str(body.pfxBase64).replace(/\s/g, '');
        const password = str(body.password);
        if (!pfxB64 || pfxB64.length > 400_000) {
          return send(res, 400, { error: 'Envie o arquivo .pfx/.p12 do certificado A1.' });
        }
        let pfx: Buffer;
        try {
          pfx = Buffer.from(pfxB64, 'base64');
        } catch {
          return send(res, 400, { error: 'Arquivo de certificado inválido.' });
        }
        const relationship = ['responsavel_legal', 'procurador', 'mesma_raiz'].includes(str(body.relationship))
          ? str(body.relationship) as 'responsavel_legal' | 'procurador' | 'mesma_raiz'
          : 'proprio' as const;
        if (relationship !== 'proprio' && body.confirmRelationship !== true) {
          return send(res, 400, { error: 'Confirme o vínculo do certificado com a loja para instalar certificado de representante.' });
        }
        const validated = validateCertificate(pfx, password, cnpj, new Date(), relationship);
        if (!validated.ok) return send(res, 400, { error: validated.error });
        const pfxCipher = encryptSecret(env, CERT_PFX_AAD, pfx);
        const passwordCipher = encryptSecret(env, CERT_PASSWORD_AAD, Buffer.from(password, 'utf8'));
        if (!pfxCipher || !passwordCipher) {
          return send(res, 503, { error: 'Não consegui criptografar o certificado no servidor. Nada foi salvo.' });
        }
        const nowIso = new Date().toISOString();
        const row = {
          id: 1,
          pfx_ciphertext: pfxCipher,
          password_ciphertext: passwordCipher,
          subject: validated.info.subject.slice(0, 200),
          cnpj: validated.info.cnpj,
          holder_kind: validated.info.holderKind,
          relationship: validated.info.relationship,
          issuer: validated.info.issuer.slice(0, 200),
          valid_from: validated.info.validFrom,
          valid_to: validated.info.validTo,
          chain_count: validated.info.chainCount,
          chain_warning: validated.info.chainWarning,
          installed_by: claims.appUserId,
          installed_at: nowIso,
          updated_at: nowIso,
        };
        const saved = (await deps.rest('nfse_certificate?on_conflict=id', {
          method: 'POST',
          prefer: 'resolution=merge-duplicates,return=representation',
          body: row,
        })) as Row[];
        return send(res, 200, { certificate: publicCertificate(saved?.[0] || row) });
      }

      const listInvoices = async (oid: string): Promise<Row[]> => {
        const rows = (await deps.rest(
          `nfse_invoices?order_id=eq.${encodeURIComponent(oid)}&order=created_at.desc&select=*`,
        )) as Row[];
        return Array.isArray(rows) ? rows : [];
      };

      if (action === 'list') {
        const rows = (await deps.rest(
          'nfse_invoices?order=created_at.desc&limit=500&select=*',
        )) as Row[];
        return send(res, 200, {
          certificateInstalled: certReady,
          productionAllowed,
          missing: [
            ...missing,
            ...(certReady ? [] : ['certificado A1 instalado pelo Dono em Avisos → Dados da loja → Nota fiscal de serviço (nunca no chat)']),
            ...(cfg.environment === 'producao' && !productionAllowed
              ? ['trava de produção do servidor (NFSE_ALLOW_PRODUCTION) ainda desligada']
              : []),
          ],
          invoices: (Array.isArray(rows) ? rows : []).map(publicInvoice),
        });
      }

      if (action === 'xmls') {
        if (caller.user.role !== 'admin') {
          return send(res, 403, { error: 'Exportar os XMLs do mês é só do Dono.' });
        }
        const month = str(body.month);
        if (!/^\d{4}-\d{2}$/.test(month)) return send(res, 400, { error: 'Informe o mês (AAAA-MM).' });
        const rows = (await deps.rest(
          'nfse_invoices?status=in.(autorizada,cancelada)&order=created_at.desc&limit=500&select=*',
        )) as Row[];
        const files = (Array.isArray(rows) ? rows : [])
          .filter((r) => (str(r.authorized_at) || str(r.created_at)).slice(0, 7) === month)
          .filter((r) => str(r.nfse_xml))
          .map((r) => ({
            filename: `nfse-${str(r.environment)}-${str(r.nfse_number) || str(r.dps_number) || str(r.id)}.xml`,
            xml: str(r.nfse_xml),
          }));
        return send(res, 200, { files });
      }

      if (action === 'state') {
        if (!orderId) return send(res, 400, { error: 'Informe a OS.' });
        const invoices = await listInvoices(orderId);
        return send(res, 200, {
          certificateInstalled: certReady,
          productionAllowed,
          missing: [
            ...missing,
            ...(certReady ? [] : ['certificado A1 instalado pelo Dono em Avisos → Dados da loja → Nota fiscal de serviço (nunca no chat)']),
            ...(cfg.environment === 'producao' && !productionAllowed
              ? ['trava de produção do servidor (NFSE_ALLOW_PRODUCTION) ainda desligada']
              : []),
          ],
          invoices: invoices.map(publicInvoice),
        });
      }

      if (action === 'xml') {
        const invoiceId = str(body.invoiceId);
        const rows = (await deps.rest(
          `nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}&select=*`,
        )) as Row[];
        const row = Array.isArray(rows) ? rows[0] : undefined;
        if (!row) return send(res, 404, { error: 'Nota não encontrada.' });
        const xml = str(row.nfse_xml) || str(row.dps_xml);
        if (!xml) return send(res, 404, { error: 'XML ainda não existe para esta nota.' });
        return send(res, 200, {
          xml,
          filename: `nfse-${str(row.nfse_number) || str(row.dps_number) || 'os'}.xml`,
        });
      }

      if (action === 'syncCancellations') {
        if (caller.user.role !== 'admin') {
          return send(res, 403, { error: 'Conferir cancelamentos no sistema nacional é só do Dono.' });
        }
        const cert = loadCertificate();
        if (!cert) return send(res, 400, { error: 'Certificado A1 não instalado. O Dono instala em Dados da loja → Nota fiscal de serviço.' });
        const rows = (await deps.rest(
          'nfse_invoices?status=eq.autorizada&order=created_at.desc&limit=100&select=*',
        )) as Row[];
        const authorized = (Array.isArray(rows) ? rows : [])
          .filter((r) => str(r.access_key).length === 50);
        const updated: Row[] = [];
        let unchanged = 0;
        let failed = 0;
        for (const invoice of authorized) {
          const environment = str(invoice.environment) === 'producao' ? 'producao' : 'homologacao';
          let found: { xml: string; reason: string } | null = null;
          let queryFailed = false;
          // Cancelamento direto (101101) e por substituição
          // (105102), sempre sequência 1. GET sem tipo/sequência
          // responde 405 na Sefin; 404 é "sem evento".
          for (const tipo of ['101101', '105102']) {
            const result = await sefin(
              environment,
              'GET',
              `/nfse/${encodeURIComponent(str(invoice.access_key))}/eventos/${tipo}/1`,
              cert,
            );
            if (result.networkError || result.status >= 500) { queryFailed = true; continue; }
            if (result.status === 404) continue;
            if (result.status !== 200 || !result.json) { queryFailed = true; continue; }
            const eventos = Array.isArray(result.json.eventos) ? result.json.eventos : [result.json];
            for (const rawEvento of eventos) {
              if (!rawEvento || typeof rawEvento !== 'object') continue;
              const evento = rawEvento as Row;
              const b64 = str(evento.eventoXmlGZipB64) || str(evento.xmlEventoGZipB64)
                || str(evento.pedidoRegistroEventoXmlGZipB64);
              let xml = '';
              if (b64) {
                try { xml = gunzipB64(b64); } catch { xml = ''; }
              }
              const tipoEvento = str(evento.tipoEvento) || str(evento.tpEvento) || tipo;
              if (tipoEvento !== tipo && !xml.includes(`<e${tipo}>`)) continue;
              const motivo = (xml.match(/<xMotivo>([^<]*)<\/xMotivo>/)?.[1] || '').trim();
              found = {
                xml: xml || str(invoice.event_xml),
                reason: motivo || (tipo === '105102'
                  ? 'Cancelada por substituição no sistema nacional.'
                  : 'Cancelada no sistema nacional (Portal Contribuinte).'),
              };
              break;
            }
            if (found) break;
          }
          if (!found) {
            if (queryFailed) failed += 1;
            else unchanged += 1;
            continue;
          }
          const doneRows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(str(invoice.id))}`, {
            method: 'PATCH',
            prefer: 'return=representation',
            body: {
              status: 'cancelada',
              cancel_reason: found.reason.slice(0, 255),
              event_xml: found.xml,
              rejection: '',
              updated_at: new Date().toISOString(),
            },
          })) as Row[];
          if (doneRows?.[0]) updated.push(publicInvoice(doneRows[0]));
        }
        return send(res, 200, {
          checked: authorized.length,
          updated,
          unchanged,
          failed,
        });
      }

      if (action === 'discardDraft') {
        // Descartar rascunho NÃO emitido (pedido do Dono 31/12/2026):
        // sai de "Aguardando confirmação" e a OS volta para "OS sem
        // nota". Nota enviada/autorizada/rejeitada/cancelada nunca
        // descarta por aqui. A linha fica como 'descartado' para o
        // rascunho automático não recriar sozinho; gerar de novo é
        // manual, em linha nova.
        if (body.confirm !== true) {
          return send(res, 400, { error: 'Confirme o descarte do rascunho.' });
        }
        const invoiceId = str(body.invoiceId);
        if (!invoiceId) return send(res, 400, { error: 'Informe o rascunho.' });
        const rows = (await deps.rest(
          `nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}&select=*`,
        )) as Row[];
        const invoice = Array.isArray(rows) ? rows[0] : undefined;
        if (!invoice) return send(res, 404, { error: 'Rascunho não encontrado.' });
        if (str(invoice.status) !== 'rascunho'
          || str(invoice.access_key) || str(invoice.nfse_number)) {
          return send(res, 400, {
            error: 'Só rascunho não emitido pode ser descartado. Nota enviada, autorizada, rejeitada ou cancelada não descarta.',
          });
        }
        // Troca atômica: se outro aparelho emitir no meio, o filtro
        // por status não casa e nada é descartado.
        const done = (await deps.rest(
          `nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}&status=eq.rascunho`,
          {
            method: 'PATCH',
            prefer: 'return=representation',
            body: { status: 'descartado', updated_at: new Date().toISOString() },
          },
        )) as Row[];
        if (!Array.isArray(done) || !done[0]) {
          return send(res, 409, { error: 'Este rascunho mudou agora (pode ter sido emitido em outro aparelho). Atualize a lista e confira.' });
        }
        return send(res, 200, { invoice: publicInvoice(done[0]) });
      }

      if (action === 'draft' || action === 'emit') {
        if (!orderId) return send(res, 400, { error: 'Informe a OS.' });
        const draft = parseDraft(body.draft, action === 'emit');
        if (!draft) {
          return send(res, 400, {
            error: 'Confira a prévia: descrição e valor do serviço são obrigatórios, desconto não pode passar do serviço e CPF/CNPJ precisa ser válido ou ficar em branco.',
          });
        }
        const orderRows = (await deps.rest(
          `orders?id=eq.${encodeURIComponent(orderId)}&select=id,number,created_at,status_changed_at,delivered_at`,
        )) as Row[];
        if (!Array.isArray(orderRows) || !orderRows[0]) {
          return send(res, 404, { error: 'OS não encontrada.' });
        }
        // Sem competência na prévia (rascunho antigo/automático):
        // vale a saída/entrega da OS, depois a data do status e a
        // entrada — nunca simplesmente o dia de lançar a nota.
        if (!draft.competenceDate) {
          const ordem = orderRows[0];
          const dia = [ordem.delivered_at, ordem.status_changed_at, ordem.created_at]
            .map((v) => str(v).slice(0, 10)).find((v) => validDay(v)) || '';
          draft.competenceDate = dia && dia <= saoPauloNow().today ? dia : saoPauloNow().today;
        }

        // Rascunho idempotente: reusa a nota viva da OS neste ambiente,
        // INCLUSIVE a rejeitada. Reemitir rejeitada na mesma linha é o
        // que faz ela sair de "Rejeitadas" ao autorizar; criar outra
        // linha deixava a rejeitada antiga para sempre na aba.
        const envRows = (await listInvoices(orderId))
          .filter((r) => str(r.environment) === cfg.environment);
        const existing = envRows.find((r) => str(r.status) === 'autorizada')
          || envRows.find((r) => str(r.status) === 'enviando')
          || envRows.find((r) => str(r.status) === 'rejeitada')
          || envRows.find((r) => str(r.status) === 'rascunho');
        let invoice: Row;
        if (existing && !['rascunho', 'rejeitada'].includes(str(existing.status))) {
          invoice = existing; // enviando/autorizada: não edita nem duplica
        } else if (existing) {
          const previousRejection = str(existing.rejection);
          const rows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(str(existing.id))}`, {
            method: 'PATCH',
            prefer: 'return=representation',
            body: {
              status: 'rascunho',
              // Histórico da tentativa: motivo anterior continua
              // visível até autorizar (aí rejection limpa) ou rejeitar
              // de novo (aí o novo motivo entra no histórico).
              rejection: previousRejection
                ? (previousRejection.startsWith('Tentativa anterior rejeitada:')
                  ? previousRejection
                  : `Tentativa anterior rejeitada: ${previousRejection}`)
                : '',
              taker_name: draft.takerName,
              taker_doc: draft.takerDoc,
              taker_phone: draft.takerPhone,
              taker_email: draft.takerEmail,
              taker_address: draft.takerAddress,
              taker_district: draft.takerDistrict,
              taker_cep: draft.takerCep,
              taker_city_code: draft.takerCityCode,
              iss_retention: draft.issRetention,
              competence_date: draft.competenceDate,
              description: draft.description,
              service_amount: draft.serviceAmount,
              parts_amount: draft.partsAmount,
              discount: draft.discount,
              dps_series: cfg.series,
              updated_at: new Date().toISOString(),
            },
          })) as Row[];
          invoice = rows[0];
        } else {
          try {
            const rows = (await deps.rest('nfse_invoices', {
              method: 'POST',
              prefer: 'return=representation',
              body: {
                id: randomUUID(),
                order_id: orderId,
                environment: cfg.environment,
                status: 'rascunho',
                idempotency_key: `${orderId}:${cfg.environment}:${randomUUID()}`,
                taker_name: draft.takerName,
                taker_doc: draft.takerDoc,
                taker_phone: draft.takerPhone,
                taker_email: draft.takerEmail,
                taker_address: draft.takerAddress,
                taker_district: draft.takerDistrict,
                taker_cep: draft.takerCep,
                taker_city_code: draft.takerCityCode,
                iss_retention: draft.issRetention,
                competence_date: draft.competenceDate,
                description: draft.description,
                service_amount: draft.serviceAmount,
                parts_amount: draft.partsAmount,
                discount: draft.discount,
                dps_series: cfg.series,
                created_by: claims.appUserId,
              },
            })) as Row[];
            invoice = rows[0];
          } catch {
            // Corrida de clique duplo: o índice único barrou o segundo;
            // devolve a nota que já existe.
            const againRows = (await listInvoices(orderId))
              .filter((r) => str(r.environment) === cfg.environment);
            const again = againRows.find((r) => str(r.status) === 'autorizada')
              || againRows.find((r) => str(r.status) === 'enviando')
              || againRows.find((r) => str(r.status) === 'rejeitada')
              || againRows.find((r) => str(r.status) === 'rascunho');
            if (!again) throw new Error('draft race');
            invoice = again;
          }
        }

        // Padrão sem retenção; retido só explícito na prévia. A
        // conferência vale para o rascunho que vai ser gravado:
        // nota já "enviando" consulta/reusa a DPS guardada (com a
        // retenção dela), sem a tela barrar com E0237 de um campo
        // que nem vai ser usado (02/01/2027).
        const editavel = !existing || ['rascunho', 'rejeitada'].includes(str(existing.status));
        if (editavel && draft.issRetention === 2
          && ![11, 14].includes(draft.takerDoc.replace(/\D/g, '').length)) {
          return send(res, 400, {
            error: 'Retenção do ISS pelo tomador exige cliente identificado com CPF/CNPJ e endereço completo.',
          });
        }
        // E0237: retenção pelo tomador exige endereço nacional
        // completo do cliente na DPS. Barra antes de enviar, com
        // o rascunho guardado para completar o endereço.
        if (action === 'emit' && editavel && draft.issRetention === 2
          && !(draft.takerAddress && draft.takerDistrict
            && draft.takerCep.replace(/\D/g, '').length === 8
            && draft.takerCityCode.replace(/\D/g, '').length === 7)) {
          return send(res, 400, {
            error: 'Nota com retenção do ISS exige o endereço completo do cliente (rua e número, bairro e CEP) — o sistema nacional rejeita sem ele (E0237). O rascunho ficou guardado: complete o endereço e emita de novo.',
          });
        }
        if (action === 'draft') return send(res, 200, { invoice: publicInvoice(invoice) });
        if (str(invoice.status) === 'autorizada') {
          return send(res, 200, { invoice: publicInvoice(invoice) });
        }

        // Emissão: fail closed em qualquer falta.
        if (missing.length) {
          return send(res, 400, { error: `Falta configurar: ${missing.join('; ')}.` });
        }
        if (cfg.environment === 'producao' && !productionAllowed) {
          return send(res, 400, {
            error: 'Produção ainda travada no servidor. Emita em homologação primeiro; a liberação de produção é um passo separado do Dono.',
          });
        }
        const cert = loadCertificate();
        if (!cert) {
          return send(res, 400, {
            error: 'Certificado A1 não instalado (ou vencido/inválido). O Dono instala em Avisos → Dados da loja → Nota fiscal de serviço, pelo formulário seguro — nunca mande certificado ou senha no chat. O rascunho ficou guardado.',
          });
        }

        const jaEnviando = str(invoice.status) === 'enviando' && num(invoice.dps_number) > 0;
        const begun = (await deps.rpc('nfse_begin_send', {
          p_invoice_id: str(invoice.id),
          p_first_number: cfg.firstDpsNumber,
        })) as Row;
        invoice = begun;
        if (str(invoice.status) === 'autorizada') {
          return send(res, 200, { invoice: publicInvoice(invoice) });
        }
        const series = num(invoice.dps_series) || cfg.series;
        const number = num(invoice.dps_number);
        const id = dpsId(cnpj, series, number);
        const { issuedAt, today } = saoPauloNow();
        const competence = validDay(str(invoice.competence_date).slice(0, 10))
          ? str(invoice.competence_date).slice(0, 10) : draft.competenceDate || today;
        const inf = buildInfDps({
          environment: cfg.environment,
          cnpj,
          series,
          number,
          issuedAt,
          competence,
          config: cfg,
          takerName: str(invoice.taker_name),
          takerDoc: str(invoice.taker_doc),
          takerPhone: str(invoice.taker_phone),
          takerEmail: str(invoice.taker_email),
          takerAddress: str(invoice.taker_address),
          takerDistrict: str(invoice.taker_district),
          takerCep: str(invoice.taker_cep),
          takerCityCode: str(invoice.taker_city_code),
          issRetention: num(invoice.iss_retention),
          description: str(invoice.description),
          serviceAmount: num(invoice.service_amount),
          discount: num(invoice.discount),
        });
        const finishEarly = async (patch: Row): Promise<Row> => {
          const rows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(str(invoice.id))}`, {
            method: 'PATCH',
            prefer: 'return=representation',
            body: { ...patch, updated_at: new Date().toISOString() },
          })) as Row[];
          return rows[0];
        };
        // Nota presa em "enviando": consulta a mesma DPS ANTES de
        // reenviar. Se a Sefin já autorizou, fecha sem novo POST;
        // se não achou, reusa o mesmo número no reenvio abaixo.
        if (jaEnviando && body.viaLocal !== true) {
          const consult = await sefin(
            cfg.environment, 'GET', `/dps/${id.replace(/^DPS/, '')}`, cert,
          );
          const key = str(consult.json?.chaveAcesso);
          if (key) {
            const byKey = await sefin(cfg.environment, 'GET', `/nfse/${key}`, cert);
            if (byKey.json?.nfseXmlGZipB64) {
              const xml = gunzipB64(str(byKey.json.nfseXmlGZipB64));
              const done = await finishEarly({
                status: 'autorizada',
                access_key: key,
                nfse_number: nfseNumberFromXml(xml),
                nfse_xml: xml,
                rejection: '',
                authorized_at: new Date().toISOString(),
              });
              return send(res, 200, { invoice: publicInvoice(done) });
            }
          }
        }
        const signedXml = signEnveloped('DPS', inf, cert);
        // Grava DPS/Id ANTES do POST: timeout consulta a mesma DPS.
        await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(str(invoice.id))}`, {
          method: 'PATCH',
          body: { dps_id: id, dps_xml: signedXml, updated_at: new Date().toISOString() },
        });

        // Rota local: DPS assinada guardada, quem fala com a Sefin é
        // o programinha do PC da loja (token curto, sem certificado
        // passar pelo navegador).
        if (body.viaLocal === true) {
          const jobToken = localJobToken(env, str(invoice.id), cfg.environment);
          if (!jobToken) {
            return send(res, 500, { error: 'Rota local indisponível no servidor (chave de criptografia ausente).' });
          }
          const heldLocal = await finishEarly({ status: 'enviando' });
          return send(res, 200, {
            invoice: publicInvoice(heldLocal),
            localJob: { token: jobToken, environment: cfg.environment, dpsId: id },
          });
        }
        const result = await sefin(cfg.environment, 'POST', '/nfse', cert, {
          dpsXmlGZipB64: gzipB64(signedXml),
        });

        const finish = async (patch: Row): Promise<Row> => {
          const rows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(str(invoice.id))}`, {
            method: 'PATCH',
            prefer: 'return=representation',
            body: { ...patch, updated_at: new Date().toISOString() },
          })) as Row[];
          return rows[0];
        };

        if (!result.networkError && result.json?.nfseXmlGZipB64) {
          const xml = gunzipB64(str(result.json.nfseXmlGZipB64));
          const done = await finish({
            status: 'autorizada',
            access_key: str(result.json.chaveAcesso),
            nfse_number: nfseNumberFromXml(xml),
            nfse_xml: xml,
            rejection: '',
            authorized_at: new Date().toISOString(),
          });
          return send(res, 200, { invoice: publicInvoice(done) });
        }

        if (result.networkError || result.status >= 500 || !result.json) {
          // Resultado indefinido: pergunta pela mesma DPS antes de
          // qualquer nova tentativa (nunca gera número novo).
          const consult = await sefin(
            cfg.environment, 'GET', `/dps/${id.replace(/^DPS/, '')}`, cert,
          );
          const key = str(consult.json?.chaveAcesso);
          if (key) {
            const byKey = await sefin(cfg.environment, 'GET', `/nfse/${key}`, cert);
            if (byKey.json?.nfseXmlGZipB64) {
              const xml = gunzipB64(str(byKey.json.nfseXmlGZipB64));
              const done = await finish({
                status: 'autorizada',
                access_key: key,
                nfse_number: nfseNumberFromXml(xml),
                nfse_xml: xml,
                rejection: '',
                authorized_at: new Date().toISOString(),
              });
              return send(res, 200, { invoice: publicInvoice(done) });
            }
          }
          const held = await finish({
            status: 'enviando',
            rejection: `A Sefin não respondeu com certeza se a nota saiu. Não emita outra: toque em Consultar/reenviar mesma DPS que o PDV consulta/reusa a mesma DPS. (detalhe: ${result.networkError ? `sem resposta da Sefin${result.error ? ` — ${result.error}` : ''}` : `Sefin respondeu ${result.status}`}; consulta da DPS: ${consult.networkError ? 'sem resposta' : consult.status})`,
          });
          return send(res, 200, { invoice: publicInvoice(held) });
        }

        const newRejection = sefinErrorText(result.json, result.status);
        const history = str(invoice.rejection);
        const rejected = await finish({
          status: 'rejeitada',
          rejection: history
            ? `${history}\nNova tentativa rejeitada: ${newRejection}`
            : newRejection,
        });
        return send(res, 200, { invoice: publicInvoice(rejected) });
      }

      if (action === 'cancel') {
        if (caller.user.role !== 'admin') {
          return send(res, 403, { error: 'Cancelar nota fiscal é só do Dono.' });
        }
        const invoiceId = str(body.invoiceId);
        const reasonCode = num(body.reasonCode);
        const reason = str(body.reason).trim();
        if (![1, 2, 9].includes(reasonCode) || reason.length < 15 || reason.length > 255) {
          return send(res, 400, {
            error: 'Cancelamento precisa de motivo (erro na emissão, serviço não prestado ou outros) e justificativa de 15 a 255 caracteres.',
          });
        }
        const rows = (await deps.rest(
          `nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}&select=*`,
        )) as Row[];
        const invoice = Array.isArray(rows) ? rows[0] : undefined;
        if (!invoice) return send(res, 404, { error: 'Nota não encontrada.' });
        if (str(invoice.status) === 'cancelada') {
          return send(res, 200, { invoice: publicInvoice(invoice) });
        }
        if (str(invoice.status) !== 'autorizada' || !str(invoice.access_key)) {
          return send(res, 400, { error: 'Só nota autorizada pode ser cancelada.' });
        }
        const authorizedAt = Date.parse(str(invoice.authorized_at));
        if (Number.isFinite(authorizedAt) && Date.now() - authorizedAt > 30 * 24 * 60 * 60 * 1000) {
          return send(res, 400, {
            error: 'Passaram 30 dias da emissão: em Senador Canedo o cancelamento direto pelo canal nacional não vale mais. É processo administrativo na SEFAZ do município, com os documentos do motivo.',
          });
        }
        const cert = loadCertificate();
        if (!cert) return send(res, 400, { error: 'Certificado A1 não instalado. O Dono instala em Dados da loja → Nota fiscal de serviço.' });
        const environment = str(invoice.environment) === 'producao' ? 'producao' : 'homologacao';
        if (environment === 'producao' && !productionAllowed) {
          return send(res, 400, { error: 'Produção travada no servidor.' });
        }
        const { issuedAt } = saoPauloNow();
        const inf = buildCancelInf({
          environment,
          cnpj,
          accessKey: str(invoice.access_key),
          reasonCode,
          reason,
          eventAt: issuedAt,
        });
        const signedXml = signEnveloped('pedRegEvento', inf, cert);
        const result = await sefin(
          environment,
          'POST',
          `/nfse/${encodeURIComponent(str(invoice.access_key))}/eventos`,
          cert,
          { pedidoRegistroEventoXmlGZipB64: gzipB64(signedXml) },
        );
        if (!result.networkError && (result.status === 200 || result.status === 201)) {
          const eventXml = result.json?.eventoXmlGZipB64
            ? gunzipB64(str(result.json.eventoXmlGZipB64))
            : signedXml;
          const doneRows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}`, {
            method: 'PATCH',
            prefer: 'return=representation',
            body: {
              status: 'cancelada',
              cancel_reason: reason,
              event_xml: eventXml,
              rejection: '',
              updated_at: new Date().toISOString(),
            },
          })) as Row[];
          return send(res, 200, { invoice: publicInvoice(doneRows[0]) });
        }
        const heldRows = (await deps.rest(`nfse_invoices?id=eq.${encodeURIComponent(invoiceId)}`, {
          method: 'PATCH',
          prefer: 'return=representation',
          body: {
            rejection: result.networkError
              ? 'A Sefin não respondeu ao cancelamento. A nota segue autorizada aqui; confira no Portal Nacional antes de tentar de novo (prazo direto em Senador Canedo é de 30 dias).'
              : `Cancelamento recusado: ${sefinErrorText(result.json, result.status)}`,
            updated_at: new Date().toISOString(),
          },
        })) as Row[];
        return send(res, 200, { invoice: publicInvoice(heldRows[0]) });
      }

      return send(res, 400, { error: 'Ação desconhecida.' });
    } catch (err) {
      return send(res, 503, { error: dbErrorMessage(err) });
    }
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!resolveBackend(req, res)) return;
  return createNfseHandler(getSupabaseDeps())(req, res);
}
