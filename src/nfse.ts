// NFS-e padrão nacional (31/12/2026).
//
// Este módulo é só a parte pura/compartilhada da tela: configuração
// fiscal (sem segredo), validação do que falta, separação peça x
// serviço da OS e o DANFSe imprimível. Certificado A1 e senha NUNCA
// passam por aqui: ficam só nas variáveis sensíveis do servidor
// (Vercel), lidas por api/nfse.ts.

import type { Customer, Product, ServiceOrder, Settings } from './types';
import { brl, formatCpfCnpj, isValidCpfCnpj } from './store';
import { getIdToken } from './cloud';
import { chamar, loadWhatsappConfig } from './whatsappLocal';
import { qrSvg } from './qr';

export type { FiscalConfig, NfseEnvironment, NfseRegime, NfseStatus } from './fiscalConfig';
export { defaultFiscalConfig, ibsCbsActive, IBSCBS_START, normalizeFiscalConfig, opSimpNac } from './fiscalConfig';
import { ibsCbsActive, normalizeFiscalConfig, type FiscalConfig, type NfseEnvironment, type NfseStatus } from './fiscalConfig';

/**
 * O que falta para emitir (sem contar o certificado, que só o servidor
 * sabe). Lista vazia = configuração fiscal completa.
 */
export function fiscalConfigMissing(settings: Settings): string[] {
  const cfg = normalizeFiscalConfig(settings.fiscal);
  const missing: string[] = [];
  if (!cfg.enabled) missing.push('ligar a emissão de NFS-e em Dados da loja → Nota fiscal de serviço (só o Dono)');
  const cnpj = (settings.cnpj || '').replace(/\D/g, '');
  if (cnpj.length !== 14 || !isValidCpfCnpj(settings.cnpj || '')) {
    missing.push('CNPJ válido da loja em Dados da loja');
  }
  if (!cfg.regime) missing.push('regime tributário (MEI, Simples Nacional ou regime normal) — confira na Consulta Optantes do Simples ou na nota da loja');
  if (!/^\d{6}$/.test(cfg.nationalCode)) missing.push('código de tributação nacional de 6 dígitos (nota real da loja: 140201, assistência técnica)');
  if (cfg.municipalCode && !/^\d{3}$/.test(cfg.municipalCode)) missing.push('código municipal da DPS com 3 dígitos ou em branco (140201 é o nacional, não vai no municipal)');
  if (cfg.regime !== 'mei' && !(cfg.totalTaxPercent > 0)) {
    missing.push('percentual aproximado total de tributos (pré-preenchido em 2,09% da nota real; revisar se a faixa mudar)');
  }
  if ((cfg.sendIssRate || (cfg.regime === 'simples' && cfg.simplesApuracao !== 1)) && !(cfg.issRate > 0)) missing.push('alíquota do ISS do município');
  if (!cfg.accountantConfirmed) missing.push('confirmação do Dono de que conferiu código, regime e alíquotas na nota/emissor (marcar em Dados da loja → Nota fiscal de serviço)');
  if (cfg.environment === 'producao' && !cfg.productionUnlocked) {
    missing.push('liberação de produção pelo Dono (comece em homologação, que não vale como nota)');
  }
  if (ibsCbsActive(cfg, new Date().toISOString().slice(0, 10))
    && (!/^\d{6}$/.test(cfg.ibsCbsIndOp) || !/^\d{3}$/.test(cfg.ibsCbsCst)
      || !/^\d{6}$/.test(cfg.ibsCbsClassTrib) || !/^\d{9}$/.test(cfg.nbs))) {
    missing.push('códigos IBS/CBS de 2027 (cIndOp 6 dígitos, CST 3, cClassTrib 6, NBS 9) em Dados da loja');
  }
  return missing;
}

export interface NfseDraftInput {
  takerName: string;
  takerDoc: string;
  takerPhone: string;
  takerEmail: string;
  takerAddress: string;
  takerDistrict: string;
  takerCep: string;
  takerCityCode: string;
  /** 1 = ISS não retido; 2 = retido pelo tomador (alíquota vai na DPS). */
  issRetention: number;
  /** Data da prestação/conclusão do serviço (YYYY-MM-DD): vai no dCompet. */
  competenceDate: string;
  description: string;
  serviceAmount: number;
  partsAmount: number;
  discount: number;
}

export interface NfseInvoice {
  id: string;
  orderId: string;
  environment: NfseEnvironment;
  status: NfseStatus;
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
  dpsSeries: number | null;
  dpsNumber: number | null;
  dpsId: string;
  accessKey: string;
  nfseNumber: string;
  rejection: string;
  cancelReason: string;
  hasXml: boolean;
  createdAt: string;
  updatedAt: string;
  authorizedAt: string;
}

const money = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

/** Hoje no fuso da loja (YYYY-MM-DD), teto da competência (E0015). */
export function nfseToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

/**
 * Competência inicial da nota: data em que o serviço foi concluído/
 * entregue (saída da OS), não o dia em que a nota é lançada. OS do
 * SHOficina grava a saída em deliveredAt; sem saída, vale a data do
 * status (pronto/fechada) e, por último, a entrada. Nunca futura.
 */
export function nfseCompetenceFromOrder(order: ServiceOrder): string {
  const raw = order.deliveredAt || order.statusChangedAt || order.createdAt || '';
  const day = raw.slice(0, 10);
  const today = nfseToday();
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= today ? day : today;
}

/** Aviso (não trava) quando a competência cai em mês anterior/antigo. */
export function nfseCompetenceWarning(competenceDate: string): string | null {
  const today = nfseToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(competenceDate)) return null;
  if (competenceDate.slice(0, 7) === today.slice(0, 7)) return null;
  const dias = Math.round((Date.parse(today) - Date.parse(competenceDate)) / 86400000);
  return `Competência de mês anterior (${competenceDate.split('-').reverse().join('/')}, há ${dias} dias): a receita entra no DAS daquele mês, não no mês da emissão. Se o mês já foi declarado, avise o contador para retificar. Confira se a data do serviço está certa antes de emitir.`;
}

/**
 * Separação inicial peça x serviço da OS. Peça do estoque NÃO entra
 * como serviço (14.01 exclui peças, que são ICMS): só mão de obra
 * legada e item avulso (serviço fora do estoque) nascem como serviço.
 * A prévia é editável e avisa para conferir a separação, porque o
 * preço da OS já inclui mão de obra no valor da peça.
 */
export function nfseDraftFromOrder(
  order: ServiceOrder,
  customer: Customer | undefined,
  products: Product[],
): NfseDraftInput & { hasStockParts: boolean } {
  const stockIds = new Set(products.map((p) => p.id));
  let service = money(order.laborCost || 0);
  let parts = 0;
  let hasStockParts = false;
  for (const part of order.parts || []) {
    const total = money(part.price * part.qty);
    if (stockIds.has(part.productId)) {
      parts = money(parts + total);
      hasStockParts = true;
    } else {
      service = money(service + total);
    }
  }
  const device = `${order.deviceBrand} ${order.deviceModel}`.trim();
  const done = (order.serviceDone || '').trim();
  const items = (order.parts || []).map((p) => `${p.qty}x ${p.name}`).join(', ');
  const diaBr = (raw?: string) => {
    const dia = (raw || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(dia) ? dia.split('-').reverse().join('/') : '';
  };
  const aberta = diaBr(order.createdAt);
  const concluida = diaBr(order.deliveredAt || order.statusChangedAt);
  const datas = [
    aberta ? `OS aberta em ${aberta}` : '',
    concluida ? `serviço concluído/entregue em ${concluida}` : '',
  ].filter(Boolean).join('; ');
  const description = [
    `Serviço de conserto/manutenção${device ? ` — ${device}` : ''} (OS #${order.number})`,
    done || items,
    datas,
  ].filter(Boolean).join(': ').replace(/: ([^:]*OS aberta)/, '. $1').slice(0, 2000);
  return {
    takerName: customer?.name || '',
    takerDoc: customer?.cpf || '',
    takerPhone: customer?.phone || '',
    takerEmail: '',
    takerAddress: customer?.address || '',
    takerDistrict: '',
    takerCep: '',
    takerCityCode: '5220454',
    // Decisão do Dono 31/12/2026 (vídeo do Emissor Nacional):
    // padrão SEM retenção para CPF e CNPJ. Retenção só quando o
    // tomador obrigado avisar (prefeitura/órgão/substituto) —
    // aí o Dono/atendente marca explicitamente na prévia.
    issRetention: 1,
    competenceDate: nfseCompetenceFromOrder(order),
    description,
    serviceAmount: service,
    partsAmount: parts,
    discount: money(order.discount || 0),
    hasStockParts,
  };
}

// Tomador da prova COM retenção em homologação (02/01/2027):
// E0244 — o município do endereço tem que bater com o cadastro
// do CNPJ na competência. CNPJ fictício com endereço da loja
// (Senador Canedo) foi rejeitado. Usa CNPJ real e público cuja
// matriz é em Brasília/DF (cMun 5300108, CEP do cadastro);
// prova em homologação não tem validade fiscal.
export const NFSE_PROVA_RETENCAO_TOMADOR = {
  takerName: 'BANCO DO BRASIL SA',
  takerDoc: '00000000000191',
  takerAddress: 'Quadra SAUN Quadra 5 Bloco B, SN',
  takerDistrict: 'Asa Norte',
  takerCep: '70040912',
  takerCityCode: '5300108',
};

export function nfseDraftError(draft: NfseDraftInput): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.competenceDate || '')
    || Number.isNaN(Date.parse(draft.competenceDate))) {
    return 'Informe a data do serviço (competência): o dia em que o conserto foi concluído/entregue.';
  }
  if (draft.competenceDate > nfseToday()) {
    return 'A data do serviço (competência) não pode ser futura: o sistema nacional rejeita competência depois da emissão (E0015).';
  }
  if (!draft.description.trim()) return 'Descreva o serviço da nota.';
  if (!(draft.serviceAmount > 0)) {
    return 'Informe o valor do serviço (mão de obra). Peça do estoque não entra na nota de serviço — se o preço da OS já inclui a mão de obra na peça, separe o valor do serviço antes de emitir.';
  }
  if (draft.discount < 0 || draft.discount > draft.serviceAmount) {
    return 'O desconto não pode ser maior que o valor do serviço.';
  }
  const doc = draft.takerDoc.replace(/\D/g, '');
  if (doc && !isValidCpfCnpj(draft.takerDoc)) return 'CPF/CNPJ do cliente inválido. Confira ou deixe em branco.';
  if (doc && !draft.takerName.trim()) return 'Informe o nome do cliente junto do CPF/CNPJ, ou deixe os dois em branco.';
  if (!doc && draft.takerName.trim()) return 'A NFS-e nacional não aceita tomador só com nome: informe o CPF/CNPJ junto do nome, ou apague o nome para emitir sem identificar o cliente.';
  if (draft.issRetention === 2 && !doc) return 'Retenção do ISS pelo tomador exige cliente identificado com CPF/CNPJ.';
  if (draft.takerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.takerEmail.trim())) return 'E-mail do cliente inválido. Confira ou deixe em branco.';
  const enderecoCompleto = draft.takerAddress.trim() && draft.takerDistrict.trim()
    && draft.takerCep.replace(/\D/g, '').length === 8
    && draft.takerCityCode.replace(/\D/g, '').length === 7;
  // E0237 (prova de homologação 31/12/2026): com retenção pelo
  // tomador, o endereço nacional do cliente é obrigatório na DPS.
  if (draft.issRetention === 2 && !enderecoCompleto) {
    return 'Nota com retenção do ISS exige o endereço completo do cliente (rua e número, bairro e CEP) — o sistema nacional rejeita sem ele (E0237). Preencha o endereço do cliente antes de emitir.';
  }
  if ((draft.takerAddress || draft.takerDistrict || draft.takerCep) && !enderecoCompleto) {
    return 'Endereço do cliente na nota precisa de rua/número, bairro e CEP de 8 dígitos — ou apague os três para emitir sem endereço.';
  }
  return null;
}

// ---------------------------------------------------------------------
// Chamadas ao servidor (/api/nfse). O certificado nunca vem para cá.
// ---------------------------------------------------------------------

export interface NfseServerState {
  certificateInstalled: boolean;
  productionAllowed: boolean;
  missing: string[];
  invoices: NfseInvoice[];
}

async function nfseCall(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = await getIdToken();
  if (!token) throw new Error('Sessão expirada. Saia e entre novamente.');
  const res = await fetch('/api/nfse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...body, backend: 'supabase' }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'O servidor recusou a operação.');
  return data;
}

export async function nfseList(): Promise<NfseServerState> {
  const data = await nfseCall({ action: 'list' });
  return {
    certificateInstalled: data.certificateInstalled === true,
    productionAllowed: data.productionAllowed === true,
    missing: Array.isArray(data.missing) ? data.missing.map(String) : [],
    invoices: Array.isArray(data.invoices) ? (data.invoices as NfseInvoice[]) : [],
  };
}

export async function nfseMonthXmls(month: string): Promise<{ filename: string; xml: string }[]> {
  const data = await nfseCall({ action: 'xmls', month });
  return Array.isArray(data.files) ? (data.files as { filename: string; xml: string }[]) : [];
}

export async function nfseOrderState(orderId: string): Promise<NfseServerState> {
  const data = await nfseCall({ action: 'state', orderId });
  return {
    certificateInstalled: data.certificateInstalled === true,
    productionAllowed: data.productionAllowed === true,
    missing: Array.isArray(data.missing) ? data.missing.map(String) : [],
    invoices: Array.isArray(data.invoices) ? (data.invoices as NfseInvoice[]) : [],
  };
}

export async function nfseSaveDraft(
  orderId: string, draft: NfseDraftInput,
): Promise<NfseInvoice> {
  const data = await nfseCall({ action: 'draft', orderId, draft });
  return data.invoice as NfseInvoice;
}

export async function nfseEmit(
  orderId: string, draft: NfseDraftInput,
): Promise<NfseInvoice> {
  // Rota local (02/01/2027): a Sefin derruba o mTLS do servidor na
  // nuvem; quem fala com ela é o programinha do PC da loja. O
  // servidor prepara a DPS assinada e devolve um token curto; o
  // navegador só entrega o token ao programinha (certificado nunca
  // passa por aqui). Sem programinha configurado/alcançável neste
  // aparelho, cai na rota do servidor como antes.
  const cfgLocal = loadWhatsappConfig();
  if (cfgLocal.ativo && cfgLocal.chave) {
    try {
      const prep = await nfseCall({ action: 'emit', orderId, draft, viaLocal: true });
      const job = prep.localJob as { token?: string } | undefined;
      if (job?.token) {
        const res = await chamar(cfgLocal, '/nfse-local', {
          method: 'POST',
          body: JSON.stringify({ apiBase: window.location.origin, jobToken: job.token }),
        }, 120_000);
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.ok && data.invoice) return data.invoice as NfseInvoice;
        throw new Error(typeof data.erro === 'string' ? data.erro
          : 'O programinha do PC não conseguiu falar com a Sefin. A nota ficou em enviando; toque em Consultar/reenviar mesma DPS com o programa aberto.');
      }
      return prep.invoice as NfseInvoice;
    } catch (e) {
      // Programinha fora do ar neste aparelho (ex.: celular): rota do
      // servidor. Erro já com DPS preparada não reemite por aqui.
      if (e instanceof TypeError) {
        const data = await nfseCall({ action: 'emit', orderId, draft });
        return data.invoice as NfseInvoice;
      }
      throw e;
    }
  }
  const data = await nfseCall({ action: 'emit', orderId, draft });
  return data.invoice as NfseInvoice;
}

/** Descarta rascunho não emitido: sai de "Aguardando confirmação" e a OS volta para "OS sem nota". */
export async function nfseDiscardDraft(invoiceId: string): Promise<NfseInvoice> {
  const data = await nfseCall({ action: 'discardDraft', invoiceId, confirm: true });
  return data.invoice as NfseInvoice;
}

export async function nfseCancel(invoiceId: string, reasonCode: number, reason: string): Promise<NfseInvoice> {
  const data = await nfseCall({ action: 'cancel', invoiceId, reasonCode, reason });
  return data.invoice as NfseInvoice;
}

export async function nfseSyncCancellations(): Promise<{
  checked: number; updated: NfseInvoice[]; unchanged: number; failed: number;
}> {
  const data = await nfseCall({ action: 'syncCancellations' });
  return {
    checked: typeof data.checked === 'number' ? data.checked : 0,
    updated: Array.isArray(data.updated) ? (data.updated as NfseInvoice[]) : [],
    unchanged: typeof data.unchanged === 'number' ? data.unchanged : 0,
    failed: typeof data.failed === 'number' ? data.failed : 0,
  };
}

export async function nfseDownloadXml(invoiceId: string): Promise<void> {
  const data = await nfseCall({ action: 'xml', invoiceId });
  const xml = typeof data.xml === 'string' ? data.xml : '';
  if (!xml) throw new Error('XML ainda não existe para esta nota.');
  const blob = new Blob([xml], { type: 'application/xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = typeof data.filename === 'string' ? data.filename : 'nfse.xml';
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------
// DANFSe imprimível (A4), no padrão nacional (NT SE/CGNFS-e 008,
// v1.03.01): a API oficial de PDF do Ambiente de Dados Nacional foi
// suspensa em 03/08/2026, então quem emite gera o documento auxiliar
// a partir do XML autorizado — é o que o PDV faz aqui, com os mesmos
// blocos do DANFSe que sai no sistema nacional. O XML em si é arquivo
// para baixar/enviar ao contador; a folha imprimível é o DANFSe.
// ---------------------------------------------------------------------

function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Extrai um campo simples do XML autorizado (sem expor assinatura). */
function xmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return m ? m[1].trim() : '';
}

function xmlBlock(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1] : '';
}

export interface DanfseData {
  chave: string; numero: string; dpsNumero: string; dpsSerie: string;
  competencia: string; emissao: string; emissaoDps: string; ambiente: string;
  prestadorNome: string; prestadorDoc: string; prestadorEndereco: string;
  prestadorMunicipio: string; prestadorIbge: string; prestadorCep: string; prestadorFone: string; prestadorEmail: string;
  tomadorNome: string; tomadorDoc: string;
  tomadorEndereco: string; tomadorMunicipio: string; tomadorIbge: string; tomadorCep: string;
  tomadorFone: string; tomadorEmail: string;
  ambienteGerador: string; bcIssqn: number | null; aliquotaIss: number | null;
  issRetido: boolean;
  codigoNacional: string; descricaoCodigo: string; nbs: string; descricaoNbs: string;
  localPrestacao: string; descricaoServico: string;
  valorServico: number; desconto: number; descontoCondicionado: number; valorLiquido: number;
  percentualSimples: number; issApurado: number; retencaoIss: number; totalRetencoes: number;
  exclusoesIbs: number | null;
  opSimpNac: string; regApTribSN: string;
}

const num = (v: string) => Number(String(v).replace(',', '.')) || 0;
const dataBr = (iso: string) => {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '-';
};
const dataHoraBr = (iso: string) => {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}:${m[6]}` : dataBr(iso);
};
const municipioUf = (v: string) => {
  const t = (v || '').trim();
  if (!t) return '';
  if (t === 'Senador Canedo') return 'Senador Canedo / GO';
  if (t.includes('/')) return t;
  const m = t.match(/^(.*?)\s*-\s*([A-Z]{2})$/);
  return m ? `${m[1]} / ${m[2]}` : t;
};

export function danfseDataFromXml(xml: string, settings: Settings, invoice: NfseInvoice): DanfseData {
  const cfg = normalizeFiscalConfig(settings.fiscal);
  const emit = xmlBlock(xml, 'emit');
  const ender = xmlBlock(emit, 'enderNac');
  const toma = xmlBlock(xml, 'toma');
  const total = Math.max(0, invoice.serviceAmount - invoice.discount);
  const pct = num(xmlTag(xml, 'pTotTribSN')) || cfg.totalTaxPercent;
  const tomaEnd = xmlBlock(toma, 'end');
  const tomaEnderNac = xmlBlock(tomaEnd, 'endNac');
  const vBc = xmlTag(xml, 'vBC');
  const pAliq = xmlTag(xml, 'pAliq');
  const vIssqn = xmlTag(xml, 'vISSQN');
  const ambGer = xmlTag(xml, 'ambGer');
  const issRetido = xmlTag(xml, 'tpRetISSQN') === '2' || invoice.issRetention === 2;
  const retencaoIss = issRetido && vIssqn ? num(vIssqn) : 0;
  const desconto = xmlTag(xml, 'vDescIncond') ? num(xmlTag(xml, 'vDescIncond')) : invoice.discount;
  const valorServico = num(xmlTag(xml, 'vServ')) || invoice.serviceAmount;
  const enderecoXml = [xmlTag(ender, 'xLgr'), xmlTag(ender, 'nro'), xmlTag(ender, 'xBairro')]
    .filter(Boolean).join(', ');
  const tomadorIbge = xmlTag(tomaEnderNac, 'cMun') || (invoice.takerAddress ? invoice.takerCityCode : '');
  return {
    chave: invoice.accessKey || (xml.match(/Id="NFS([A-Za-z0-9]{50})"/)?.[1] ?? ''),
    numero: xmlTag(xml, 'nNFSe') || invoice.nfseNumber,
    dpsNumero: xmlTag(xml, 'nDPS') || String(invoice.dpsNumber ?? ''),
    dpsSerie: xmlTag(xml, 'serie') || String(invoice.dpsSeries ?? ''),
    competencia: dataBr(xmlTag(xml, 'dCompet') || invoice.authorizedAt || invoice.createdAt),
    emissao: dataHoraBr(xmlTag(xml, 'dhProc') || invoice.authorizedAt || invoice.createdAt),
    emissaoDps: dataHoraBr(xmlTag(xml, 'dhEmi') || invoice.createdAt),
    ambiente: invoice.environment === 'producao' ? 'Produção' : 'Homologação',
    prestadorNome: xmlTag(emit, 'xNome') || settings.shopName,
    prestadorDoc: xmlTag(emit, 'CNPJ') || settings.cnpj || '',
    prestadorEndereco: enderecoXml || settings.address,
    prestadorMunicipio: municipioUf(xmlTag(xml, 'xLocEmi') || 'Senador Canedo-GO'),
    prestadorIbge: xmlTag(ender, 'cMun') || '5220454',
    prestadorCep: xmlTag(ender, 'CEP'),
    prestadorFone: xmlTag(emit, 'fone') || settings.phone || '',
    prestadorEmail: xmlTag(emit, 'email'),
    tomadorNome: xmlTag(toma, 'xNome') || invoice.takerName,
    tomadorDoc: xmlTag(toma, 'CPF') || xmlTag(toma, 'CNPJ') || invoice.takerDoc,
    tomadorEndereco: [xmlTag(tomaEnd, 'xLgr'), xmlTag(tomaEnd, 'nro'), xmlTag(tomaEnd, 'xBairro')].filter(Boolean).join(', ')
      || [invoice.takerAddress, invoice.takerDistrict].filter(Boolean).join(', '),
    tomadorMunicipio: tomadorIbge === '5220454' ? 'Senador Canedo / GO' : tomadorIbge,
    tomadorIbge,
    tomadorCep: xmlTag(tomaEnderNac, 'CEP') || invoice.takerCep || '',
    tomadorFone: xmlTag(toma, 'fone') || invoice.takerPhone || '',
    tomadorEmail: xmlTag(toma, 'email') || invoice.takerEmail || '',
    // Rótulo igual ao DANFSe do portal/manual 11: ambGer=2 sai como
    // "Ambiente de Homologação" até em nota de produção. Quem diz se
    // vale como nota é o Tipo de Ambiente (tpAmb), logo abaixo.
    ambienteGerador: ambGer === '1' ? 'Prefeitura' : 'Ambiente de Homologação',
    bcIssqn: vBc ? num(vBc) : null,
    aliquotaIss: pAliq ? num(pAliq) : null,
    issRetido,
    codigoNacional: xmlTag(xml, 'cTribNac') || cfg.nationalCode,
    descricaoCodigo: xmlTag(xml, 'xTribNac') || 'Assistência técnica.',
    nbs: xmlTag(xml, 'cNBS') || cfg.nbs,
    descricaoNbs: xmlTag(xml, 'xNBS'),
    localPrestacao: municipioUf(xmlTag(xml, 'xLocPrestacao') || 'Senador Canedo-GO'),
    descricaoServico: xmlTag(xml, 'xDescServ') || invoice.description,
    valorServico,
    desconto,
    descontoCondicionado: num(xmlTag(xml, 'vDescCond')),
    valorLiquido: num(xmlTag(xml, 'vLiq')) || Math.max(0, valorServico - desconto - retencaoIss) || total,
    percentualSimples: pct,
    // Só o que o XML autorizado traz: sem retenção no Simples a
    // Sefin não gera vBC/pAliq/vISSQN (pAliq proibida, E0625) e o
    // DANFSe oficial mostra "-". Não inventar BC/alíquota/ISS.
    issApurado: vIssqn ? num(vIssqn) : 0,
    retencaoIss,
    totalRetencoes: xmlTag(xml, 'vTotalRet') ? num(xmlTag(xml, 'vTotalRet')) : retencaoIss,
    exclusoesIbs: issRetido ? retencaoIss : null,
    opSimpNac: xmlTag(xml, 'opSimpNac'),
    regApTribSN: xmlTag(xml, 'regApTribSN'),
  };
}

export function danfseHtml(settings: Settings, order: ServiceOrder, invoice: NfseInvoice, xml = ''): string {
  const cfg = normalizeFiscalConfig(settings.fiscal);
  const d = danfseDataFromXml(xml, settings, invoice);
  const pct = d.percentualSimples.toFixed(2).replace('.', ',');
  const ibs = ibsCbsActive(cfg, (invoice.authorizedAt || invoice.createdAt || '').slice(0, 10));
  const fone = (v: string) => {
    const n = (v || '').replace(/\D/g, '');
    if (n.length === 11) return `(${n.slice(0, 2)}) ${n.slice(2, 7)}-${n.slice(7)}`;
    if (n.length === 10) return `(${n.slice(0, 2)}) ${n.slice(2, 6)}-${n.slice(6)}`;
    return v || '-';
  };
  const cep = (v: string) => {
    const n = (v || '').replace(/\D/g, '');
    return n.length === 8 ? `${n.slice(0, 2)}.${n.slice(2, 5)}-${n.slice(5)}` : (v || '-');
  };
  const codigo = (v: string) => /^\d{6}$/.test(v) ? `${v.slice(0, 2)}.${v.slice(2, 4)}.${v.slice(4)}` : (v || '-');
  const nbsFmt = (v: string) => /^\d{9}$/.test(v)
    ? `${v[0]}.${v.slice(1, 5)}.${v.slice(5, 7)}.${v.slice(7)}` : (v || '-');
  const ibgeCep = (ibge: string, cepV: string) => ibge || cepV ? `${ibge || '-'} / ${cep(cepV)}` : '-';
  const campo = (rotulo: string, valor: string, classe = '') =>
    `<div class="cell ${classe}"><span>${esc(rotulo)}</span><div>${esc(valor || '-')}</div></div>`;
  const titulo = (rotulo: string) => `<div class="cell titulo">${esc(rotulo)}</div>`;
  const money = (v: number) => brl(v).replace(/\u00a0/g, ' ');
  const local = d.localPrestacao ? `${d.localPrestacao} / BR` : '-';
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>DANFSe NFS-e ${esc(d.numero)} OS #${order.number}</title>
<style>
@page{size:A4;margin:8mm}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#000;margin:0;font-size:10px;background:#fff}
.doc{border:1px solid #000;height:280mm;display:flex;flex-direction:column}
.topo{display:grid;grid-template-columns:28% 44% 28%;background:#f0f0f0;border-bottom:1px solid #000;align-items:center;padding:4px 6px}
.logo{font-size:26px;font-weight:800;line-height:.9}.logo .n{color:#1b7a43}.logo .f{color:#f2b705}.logo .s{color:#145da0}.logo .e{color:#7a9e43;font-size:24px}
.logo small{display:block;font-size:8px;font-weight:400;color:#555;margin-top:2px}
.topo h1{font-size:13px;text-align:center;margin:0;line-height:1.25}.topo .dir{text-align:left;font-size:10px;line-height:1.45}
.warn{color:#b00;font-weight:bold;text-align:center;padding:3px;border-bottom:1px solid #000}
.row{display:grid;border-bottom:1px solid #000}.c2{grid-template-columns:31% 69%}.c3{grid-template-columns:31% 27% 42%}
.c4{grid-template-columns:31% 27% 27% 15%}.c4b{grid-template-columns:31% 27% 27% 15%}
.cell{padding:1px 4px 2px;min-height:20px}.cell span{display:block;font-weight:bold;font-size:8.5px;line-height:1.2}
.cell div{font-size:10px;line-height:1.25;word-break:break-word}.titulo{font-weight:bold;font-size:10px;background:#f0f0f0}
.cinza{background:#f0f0f0}.centro{text-align:center}
.ident{display:grid;grid-template-columns:82% 18%;border-bottom:1px solid #000}.ident .lado{border-left:0}
.qr{text-align:center;padding:3px 2px;font-size:8px;line-height:1.25}.qr svg{width:80px;height:80px}
.chave{font-size:11px}.info{flex:1}.canhoto{display:grid;grid-template-columns:31% 27% 42%;border-top:1px solid #000}
.canhoto .cell{min-height:34px;border-right:1px solid #000}.canhoto .cell:last-child{border-right:0}
@media print{body{margin:0}.doc{height:280mm}}
</style></head><body><div class="doc">
<div class="topo"><div class="logo"><span class="n">N</span><span class="f">F</span><span class="s">S</span><span class="e">e</span><small>Nota Fiscal de<br>Serviço Eletrônica</small></div>
<h1>DANFSe v2.0<br>Documento Auxiliar da NFS-e</h1>
<div class="dir">Município: Senador Canedo - GO<br>Ambiente Gerador: ${esc(d.ambienteGerador)}<br>Tipo de Ambiente: ${esc(d.ambiente)}</div></div>
${invoice.environment !== 'producao' ? '<div class="warn">NFS-e SEM VALIDADE JURÍDICA — homologação, documento de teste.</div>' : ''}
${invoice.status === 'cancelada' ? '<div class="warn">NFS-e CANCELADA.</div>' : ''}
<div class="ident"><div>
<div class="row" style="border-bottom:0">${campo('CHAVE DE ACESSO DA NFS-E', d.chave, 'chave')}</div>
<div class="row c3" style="border-bottom:0">${campo('NÚMERO DA NFS-E', d.numero)}${campo('COMPETÊNCIA DA NFS-E', d.competencia)}${campo('DATA E HORA DA EMISSÃO DA NFS-E', d.emissao)}</div>
<div class="row c3" style="border-bottom:0">${campo('NÚMERO DA DPS', d.dpsNumero)}${campo('SÉRIE DA DPS', d.dpsSerie)}${campo('DATA E HORA DA EMISSÃO DA DPS', d.emissaoDps)}</div>
<div class="row c3 cinza" style="border-bottom:0">${campo('EMITENTE DA NFS-e', 'Prestador')}${campo('SITUAÇÃO DA NFS-e', invoice.status === 'cancelada' ? 'NFS-e Cancelada' : 'NFS-e Regular')}${campo('FINALIDADE', '-')}</div>
</div><div class="qr">${d.chave ? qrSvg(d.chave, 28) : ''}<div>A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e</div></div></div>
<div class="row c4">${titulo('PRESTADOR / FORNECEDOR')}${campo('CNPJ / CPF / NIF', formatCpfCnpj(d.prestadorDoc))}${campo('Indicador Municipal (Inscrição)', cfg.municipalRegistration)}${campo('Telefone', fone(d.prestadorFone))}</div>
<div class="row c4">${campo('Nome / Nome Empresarial', d.prestadorNome)}<div></div>${campo('Município / Sigla UF', d.prestadorMunicipio)}${campo('Código IBGE / CEP', ibgeCep(d.prestadorIbge, d.prestadorCep))}</div>
<div class="row c2">${campo('Endereço', d.prestadorEndereco)}${campo('E-mail', d.prestadorEmail)}</div>
<div class="row c2">${campo('Simples Nacional na Data de Competência', d.opSimpNac === '3' || cfg.regime === 'simples' ? '3 - Optante - ME/EPP' : d.opSimpNac)}${campo('Regime de Apuração Tributária pelo SN', d.regApTribSN === '1' ? '1 - Regime de apuração dos tributos federais e municipal pelo SN' : d.regApTribSN)}</div>
<div class="row c4">${titulo('TOMADOR / ADQUIRENTE')}${campo('CNPJ / CPF / NIF', d.tomadorDoc ? formatCpfCnpj(d.tomadorDoc) : '-')}${campo('Indicador Municipal (Inscrição)', '-')}${campo('Telefone', fone(d.tomadorFone))}</div>
<div class="row c4">${campo('Nome / Nome Empresarial', d.tomadorNome)}<div></div>${campo('Município / Sigla UF', d.tomadorMunicipio)}${campo('Código IBGE / CEP', ibgeCep(d.tomadorIbge, d.tomadorCep))}</div>
<div class="row c2">${campo('Endereço', d.tomadorEndereco)}${campo('E-mail', d.tomadorEmail)}</div>
<div class="row centro"><div class="cell">DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e</div></div>
<div class="row centro"><div class="cell">INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e</div></div>
<div class="row c4">${titulo('SERVIÇO PRESTADO')}${campo('Código de Tributação Nacional / Municipal', codigo(d.codigoNacional))}${campo('Código da NBS', nbsFmt(d.nbs))}${campo('Local da Prestação / Sigla UF / País', local)}</div>
<div class="row"><div class="cell cinza"><div>${esc(d.descricaoCodigo)}</div><span>Descrição do Serviço</span><div>${esc(d.descricaoServico || '-')}</div></div></div>
<div class="row c3">${titulo('TRIBUTAÇÃO MUNICIPAL (ISSQN)')}${campo('Tipo de Tributação do ISSQN', 'Operação Tributável')}${campo('Município / Sigla UF / País de Incidência do ISSQN', local)}</div>
<div class="row c4">${campo('Regime Especial de Tributação do ISSQN', 'Nenhum')}${campo('Tipo de Imunidade do ISSQN', '-')}${campo('Suspensão da Exigibilidade do ISSQN', '-')}${campo('Número Processo Suspensão', '-')}</div>
<div class="row c4">${campo('Benefício Municipal', '-')}${campo('Cálculo do BM', '-')}${campo('Total Deduções/Reduções', d.desconto ? money(d.desconto) : '-')}${campo('Desconto Incondicionado', d.desconto ? money(d.desconto) : '-')}</div>
<div class="row c4">${campo('BC ISSQN', d.bcIssqn == null ? '-' : money(d.bcIssqn))}${campo('Alíquota Aplicada', d.aliquotaIss == null ? '-' : d.aliquotaIss.toFixed(2).replace('.', ','))}${campo('Retenção do ISSQN', d.issRetido ? 'Retido pelo Tomador' : 'Não Retido')}${campo('ISSQN Apurado', d.bcIssqn == null ? '-' : money(d.issApurado))}</div>
<div class="row c4">${titulo('TRIBUTAÇÃO FEDERAL (EXCETO CBS)')}${campo('IRRF', '-')}${campo('Contribuição Previdenciária - Retida', '-')}${campo('Contribuições Sociais - Retidas', '-')}</div>
<div class="row c3">${campo('PIS - Débito Apuração Própria', '-')}${campo('COFINS - Débito Apuração Própria', '-')}${campo('Descrição Contrib. Sociais - Retidas', d.issRetido ? 'PIS/COFINS/CSLL Não Retidos' : '-')}</div>
<div class="row c3">${titulo('TRIBUTAÇÃO IBS / CBS')}${campo('CST / cClassTrib', ibs ? `${cfg.ibsCbsCst} / ${cfg.ibsCbsClassTrib}` : '-')}${campo('Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', ibs ? cfg.ibsCbsIndOp : '-')}</div>
<div class="row c4">${campo('Exclusões e Reduções da Base de Cálculo', d.exclusoesIbs == null ? '-' : money(d.exclusoesIbs))}${campo('Base de Cálculo Após Exclusões e Reduções', '-')}${campo('Red. Alíquota IBS / Red. Alíquota CBS', '-')}${campo('Alíquota IBS UF / IBS Mun', '-')}</div>
<div class="row c4">${campo('Alíq. Efetiva Municipal - IBS', '-')}${campo('Valor Apurado Municipal - IBS', '-')}${campo('Alíq. Efetiva Estadual - IBS', '-')}${campo('Valor Apurado Estadual - IBS', '-')}</div>
<div class="row c4">${campo('Valor Total Apurado - IBS', '-')}${campo('Alíquota - CBS', '-')}${campo('Alíquota Efetiva - CBS', '-')}${campo('Valor Total Apurado - CBS', '-')}</div>
<div class="row c4">${titulo('VALOR TOTAL DA NFS-E')}${campo('VALOR DA OPERAÇÃO / SERVIÇO', money(d.valorServico))}${campo('Desconto Incondicionado', d.desconto ? money(d.desconto) : '-')}${campo('Desconto Condicionado', d.descontoCondicionado ? money(d.descontoCondicionado) : '-')}</div>
<div class="row c4">${campo('Total das Retenções (ISSQN / Federais)', d.totalRetencoes ? money(d.totalRetencoes) : '-')}${campo('VALOR LÍQUIDO DA NFS-e', money(d.valorLiquido), 'cinza')}${campo('Total do IBS/CBS', '-')}${campo('VALOR LÍQUIDO DA NFS-e + IBS/CBS', '-', 'cinza')}</div>
<div class="row info"><div class="cell"><span>INFORMAÇÕES COMPLEMENTARES</span>
<div style="margin-top:10px">Totais aproximados dos Tributos cfe. Lei nº 12.741/2012: Federais: R$ 0,00; Estaduais: R$ 0,00; Municipais: R$ 0,00;</div>
<div>Alíquota no Simples Nacional: ${pct}%.</div></div></div>
<div class="canhoto"><div class="cell"><span>DATA CIENTIFICAÇÃO:</span></div><div class="cell"><span>IDENTIFICAÇÃO E ASSINATURA</span></div><div class="cell"><span>Nº NFS-e / CHAVE NFS-e</span><div>${esc(d.numero)} / ${esc(d.chave)}</div></div></div>
</div><script>window.onload=()=>window.print()</script></body></html>`;
}

export async function nfseFetchXml(invoiceId: string): Promise<string> {
  const data = await nfseCall({ action: 'xml', invoiceId });
  return typeof data.xml === 'string' ? data.xml : '';
}

async function openDanfse(settings: Settings, order: ServiceOrder, invoice: NfseInvoice): Promise<void> {
  const win = window.open('', '_blank');
  if (!win) throw new Error('O navegador bloqueou a janela de impressão. Libere pop-up para o PDV e tente de novo.');
  let xml = '';
  try { xml = invoice.hasXml ? await nfseFetchXml(invoice.id) : ''; } catch { xml = ''; }
  win.document.write(danfseHtml(settings, order, invoice, xml));
  win.document.close();
}

/** Imprime a folha A4 do DANFSe (a representação impressa do XML). */
export function printDanfse(settings: Settings, order: ServiceOrder, invoice: NfseInvoice): Promise<void> {
  return openDanfse(settings, order, invoice);
}

/** Abre o DANFSe para salvar em PDF pela janela de impressão. */
export function downloadDanfsePdf(settings: Settings, order: ServiceOrder, invoice: NfseInvoice): Promise<void> {
  return openDanfse(settings, order, invoice);
}

// ---------------------------------------------------------------------
// Semiautomático + aba Notas fiscais (31/12/2026): OS entregue e paga
// NO CARTÃO a partir da ativação gera rascunho sozinha (regra do
// Dhiego em 31/12/2026: dinheiro/Pix não geram automático, só manual
// em "OS sem nota"); emitir continua sendo
// toque humano. OS do SHOficina fechada a partir do dia da ativação
// também entra; histórico antigo continua só manual.
// ---------------------------------------------------------------------

/** Ativação do semiautomático: 31/12/2026 13:33 (America/Sao_Paulo). */
export const NFSE_SEMIAUTO_SINCE = '2026-12-31T16:33:00.000Z';

/**
 * Paga no cartão (crédito, débito, "Cartão" ou dividido contendo
 * cartão, ex. "Pix + Cartão de crédito"): só essas geram rascunho
 * automático. Dinheiro/Pix/sem forma ficam para gerar manual.
 */
export function nfsePaidByCard(order: ServiceOrder): boolean {
  const method = (order.paymentMethod || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return method.includes('cartao');
}

export function nfseEligibleAuto(order: ServiceOrder): boolean {
  if (order.status !== 'Entregue' || !order.paid || !nfsePaidByCard(order)) return false;
  if (order.legacyId) {
    // SHOficina grava a saída só pelo dia (meio-dia), sem a hora em
    // que fechou. Comparar o instante da ativação escondia OS
    // fechada no próprio dia 31/12/2026. Vale o dia da saída/status:
    // fechada do dia da ativação em diante entra; histórico antigo,
    // não.
    const day = (order.deliveredAt || order.statusChangedAt || order.createdAt || '').slice(0, 10);
    return day >= NFSE_SEMIAUTO_SINCE.slice(0, 10);
  }
  const changed = order.statusChangedAt || '';
  if (changed) return changed >= NFSE_SEMIAUTO_SINCE;
  // OS antiga sem data do status: só dias depois da ativação.
  return (order.deliveredAt || '') > '2026-12-31';
}

/** OS fechada recente do SHOficina, para destaque em "OS sem nota". */
export function nfseRecentShofClosed(order: ServiceOrder): boolean {
  if (!order.legacyId || order.status !== 'Entregue' || !order.paid) return false;
  const day = (order.deliveredAt || order.statusChangedAt || order.createdAt || '').slice(0, 10);
  return day >= NFSE_SEMIAUTO_SINCE.slice(0, 10);
}

/** OS pronta/paga que pode gerar rascunho manual (inclusive antiga). */
export function nfseEligibleManual(order: ServiceOrder): boolean {
  return (order.status === 'Entregue' || order.status === 'Pronto') && order.paid;
}

/**
 * Exibição operacional sem duplicar tentativa: versões antigas do
 * PDV criavam outra linha ao reemitir uma rejeitada, então a mesma
 * OS ficava autorizada E rejeitada para sempre. O histórico continua
 * no banco; na tela/contadores vale uma tentativa pendente por
 * OS+ambiente, e nenhuma pendente quando já existe autorizada.
 * Autorizada e cancelada são documentos fiscais e sempre aparecem.
 */
export function nfseOperationalInvoices(invoices: NfseInvoice[]): NfseInvoice[] {
  const groups = new Map<string, NfseInvoice[]>();
  for (const invoice of invoices) {
    const key = `${invoice.orderId}|${invoice.environment}`;
    groups.set(key, [...(groups.get(key) || []), invoice]);
  }
  const keep = new Set<string>();
  for (const group of groups.values()) {
    for (const invoice of group) {
      if (invoice.status === 'autorizada' || invoice.status === 'cancelada') keep.add(invoice.id);
    }
    if (group.some((i) => i.status === 'autorizada')) continue;
    const pending = group
      .filter((i) => ['rascunho', 'enviando', 'rejeitada'].includes(i.status))
      .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''));
    if (pending[0]) keep.add(pending[0].id);
  }
  return invoices.filter((i) => keep.has(i.id));
}

export function nfseInvoiceFor(
  invoices: NfseInvoice[], orderId: string, environment: NfseEnvironment,
): NfseInvoice | undefined {
  const rows = nfseOperationalInvoices(invoices)
    .filter((i) => i.orderId === orderId && i.environment === environment);
  return rows.find((i) => i.status === 'autorizada')
    || rows.find((i) => i.status === 'enviando')
    || rows.find((i) => i.status === 'rejeitada')
    || rows.find((i) => i.status === 'rascunho');
}

/**
 * Rascunho descartado pelo usuário: a OS volta para "OS sem nota"
 * (pode gerar de novo manual), mas o automático NÃO recria sozinho
 * ao reabrir o PDV/aba — descartar tem que valer.
 */
export function nfseDraftDiscarded(
  invoices: NfseInvoice[], orderId: string, environment: NfseEnvironment,
): boolean {
  return invoices.some((i) => i.orderId === orderId
    && i.environment === environment && i.status === 'descartado');
}

/** Selo da aba: aguardando confirmação + rejeitadas + elegíveis sem nota. */
export function nfsePendingCount(
  orders: ServiceOrder[], invoices: NfseInvoice[], environment: NfseEnvironment,
): number {
  const pendingInvoices = nfseOperationalInvoices(invoices).filter((i) => i.environment === environment
    && ['rascunho', 'enviando', 'rejeitada'].includes(i.status)).length;
  const semNota = orders.filter((o) => nfseEligibleAuto(o)
    && !nfseInvoiceFor(invoices, o.id, environment)
    && !nfseDraftDiscarded(invoices, o.id, environment)).length;
  return pendingInvoices + semNota;
}

export interface NfseQueueNav {
  /** Posição 1-based na fila; 0 quando a OS não está na fila. */
  position: number;
  total: number;
  previousOrderId: string | null;
  nextOrderId: string | null;
}

/**
 * Navegação da fila de notas pendentes (31/12/2026): depois de
 * emitir uma, a aba abre a próxima aguardando confirmação em vez de
 * ficar parada na nota já lançada. A fila é a lista de orderIds
 * pendentes na ordem exibida; duplicados contam uma vez só, para
 * avançar nunca reabrir a mesma OS nem duplicar emissão.
 */
export function nfseQueueNav(queueOrderIds: string[], currentOrderId: string): NfseQueueNav {
  const queue = [...new Set(queueOrderIds)];
  const index = queue.indexOf(currentOrderId);
  if (index < 0) {
    return { position: 0, total: queue.length, previousOrderId: null, nextOrderId: queue[0] ?? null };
  }
  return {
    position: index + 1,
    total: queue.length,
    previousOrderId: index > 0 ? queue[index - 1] : null,
    nextOrderId: index < queue.length - 1 ? queue[index + 1] : null,
  };
}

export function nfseCompetence(invoice: NfseInvoice): string {
  return (invoice.competenceDate || invoice.authorizedAt || invoice.createdAt || '').slice(0, 7);
}

/** Dia da nota no fuso da loja, para o total de hoje/mês da aba. */
export function nfseDayKey(invoice: NfseInvoice): string {
  const raw = invoice.authorizedAt || invoice.createdAt || '';
  const date = new Date(raw);
  if (!raw || Number.isNaN(date.getTime())) return raw.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export interface NfseTotals {
  lancadas: number;
  autorizadas: number;
  canceladas: number;
  rejeitadasPendentes: number;
  valorAutorizado: number;
  valorCancelado: number;
  valorLancado: number;
}

/** Totais de um período já filtrado por ambiente (produção x teste). */
export function nfseTotals(invoices: NfseInvoice[], period: string): NfseTotals {
  const operational = nfseOperationalInvoices(invoices);
  const rows = period.length === 7
    ? operational.filter((i) => nfseDayKey(i).slice(0, 7) === period)
    : operational.filter((i) => nfseDayKey(i) === period);
  const autorizadas = rows.filter((i) => i.status === 'autorizada');
  return {
    lancadas: rows.length,
    autorizadas: autorizadas.length,
    canceladas: rows.filter((i) => i.status === 'cancelada').length,
    rejeitadasPendentes: rows.filter((i) => ['rejeitada', 'rascunho', 'enviando'].includes(i.status)).length,
    valorAutorizado: autorizadas.reduce((sum, i) => sum + Math.max(0, i.serviceAmount - i.discount), 0),
    valorCancelado: rows.filter((i) => i.status === 'cancelada')
      .reduce((sum, i) => sum + Math.max(0, i.serviceAmount - i.discount), 0),
    valorLancado: rows.reduce((sum, i) => sum + Math.max(0, i.serviceAmount - i.discount), 0),
  };
}

/**
 * Auditoria de possíveis duplicadas (31/12/2026): cruza as notas
 * autorizadas do ambiente por OS, DPS, chave, número e
 * cliente+valor+competência. Só aponta suspeita com o motivo —
 * nunca cancela nem apaga nota autorizada; cancelar duplicada real
 * é decisão expressa do Dono. Cancelada/rejeitada não entra: são
 * histórico, não documento vivo.
 */
export function nfseDuplicateSuspects(invoices: NfseInvoice[]): Map<string, string[]> {
  const auth = invoices.filter((i) => i.status === 'autorizada');
  const reasons = new Map<string, string[]>();
  const mark = (group: NfseInvoice[], reason: string) => {
    if (group.length < 2) return;
    for (const invoice of group) {
      const list = reasons.get(invoice.id) || [];
      if (!list.includes(reason)) list.push(reason);
      reasons.set(invoice.id, list);
    }
  };
  const groupBy = (key: (i: NfseInvoice) => string, reason: string, distinctOrders = false) => {
    const groups = new Map<string, NfseInvoice[]>();
    for (const invoice of auth) {
      const k = key(invoice);
      if (!k) continue;
      groups.set(k, [...(groups.get(k) || []), invoice]);
    }
    for (const group of groups.values()) {
      if (distinctOrders && new Set(group.map((i) => i.orderId)).size < 2) continue;
      mark(group, reason);
    }
  };
  const total = (i: NfseInvoice) => Math.max(0, i.serviceAmount - i.discount).toFixed(2);
  const competence = (i: NfseInvoice) => (i.competenceDate || i.authorizedAt || i.createdAt || '').slice(0, 10);
  groupBy((i) => `${i.environment}|${i.orderId}`, 'duas notas autorizadas na mesma OS');
  groupBy((i) => (i.dpsNumber ? `${i.environment}|${i.dpsSeries}|${i.dpsNumber}` : ''),
    'mesmo número de DPS');
  groupBy((i) => i.accessKey, 'mesma chave de acesso');
  groupBy((i) => (i.nfseNumber ? `${i.environment}|${i.nfseNumber}` : ''),
    'mesmo número de NFS-e');
  groupBy((i) => {
    const doc = (i.takerDoc || '').replace(/\D/g, '');
    return doc ? `${i.environment}|${doc}|${total(i)}|${competence(i)}` : '';
  }, 'mesmo cliente, valor e data do serviço em OS diferentes — conferir se é serviço repetido ou duplicada', true);
  groupBy((i) => {
    if ((i.takerDoc || '').replace(/\D/g, '')) return '';
    const name = (i.takerName || '').trim().toLowerCase();
    return name ? `${i.environment}|${name}|${total(i)}|${competence(i)}|${(i.description || '').trim().toLowerCase()}` : '';
  }, 'mesmo cliente sem documento, valor, data e descrição em OS diferentes — conferir se é duplicada', true);
  return reasons;
}

export function nfseMonthCsv(invoices: NfseInvoice[], orders: ServiceOrder[], month: string): string {
  const byId = new Map(orders.map((o) => [o.id, o]));
  const head = 'OS;Cliente;CPF/CNPJ;Ambiente;Status;Numero NFS-e;Chave;Competencia;Servico;Desconto;Total;Pecas fora';
  const lines = nfseOperationalInvoices(invoices)
    .filter((i) => nfseCompetence(i) === month)
    .map((i) => [
      byId.get(i.orderId)?.number ?? '', i.takerName, i.takerDoc, i.environment, i.status,
      i.nfseNumber, i.accessKey, nfseCompetence(i),
      i.serviceAmount.toFixed(2).replace('.', ','), i.discount.toFixed(2).replace('.', ','),
      Math.max(0, i.serviceAmount - i.discount).toFixed(2).replace('.', ','),
      i.partsAmount.toFixed(2).replace('.', ','),
    ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';'));
  return [head, ...lines].join('\n');
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const b of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ b) & 0xff];
  return (crc ^ -1) >>> 0;
}

/** ZIP sem compressão (só guardar), para baixar os XMLs do mês de uma vez. */
export function zipStore(files: { filename: string; content: string }[]): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.filename);
    const data = enc.encode(file.content);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(local.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: 'application/zip' });
}
