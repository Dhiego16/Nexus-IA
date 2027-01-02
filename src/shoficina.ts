// Importação do SHOficina (29/12/2026, filtro do Dhiego em
// 30/12/2026): clientes, OS e VENDAS DE APARELHO de 01/01/2026 em
// diante — venda comum e estoque/produtos continuam fora. Cliente
// entra se foi cadastrado em 2026 em diante ou se está ligado a uma
// OS/venda de aparelho de 2026 em diante do pacote. O filtro é
// aplicado aqui de novo (defesa em profundidade). Lógica pura e
// idempotente: a chave é o id legado (legacyId), reimportar não
// duplica. OS e aparelho importados são histórico — nunca geram
// venda nem mexem no caixa. Senha, financeiro e log não entram.
// Testável em Node (tests/shoficina.mjs).
import type { Customer, DB, DeviceSale, OrderPart, OrderStatus, Product, ServiceOrder } from './types';
import { formatCpfCnpj, todayISO } from './store';

export interface ShofCliente {
  legacyId: string;
  name: string;
  phone: string;
  cpf: string;
  createdAt: string;
}

export interface ShofProduto {
  legacyId: string;
  name: string;
  group: string;
  cost: number;
  price: number;
  stock: number;
  minStock: number;
  barcode: string;
}

export interface ShofOrdem {
  legacyId: string;
  legacyCustomerId: string;
  entrada: string;
  saida: string;
  pronto: string;
  previsto: string;
  situacao: string;
  aparelho: string;
  marca: string;
  modelo: string;
  serie: string;
  defeito: string;
  laudo: string;
  obsServico: string;
  /** Forma de pagamento da OS encerrada no SHOficina (31/12/2026):
   * "Pix", "Dinheiro", "Cartão de crédito/débito" ou composto no
   * dividido ("Pix + Cartão de crédito"). '' = ainda não paga lá. */
  pagamento?: string;
  /** Dia do pagamento no SHOficina (YYYY-MM-DD). */
  pagamentoData?: string;
  parts: { legacyProductId: string; name: string; price: number; qty: number }[];
  totalPecas: number;
  totalMao: number;
  totalOutros: number;
  somaParts: number;
}

export interface ShofAparelho {
  /** "<venda>:<item>" do SHOficina. */
  legacyId: string;
  legacyVendaId: string;
  legacyCustomerId: string;
  /** Dia da venda YYYY-MM-DD. */
  data: string;
  descricao: string;
  /** IMEI de 15 dígitos extraído da observação; '' se não deu. */
  imei: string;
  imeiStatus: 'ok' | 'sem' | 'invalido';
  valor: number;
}

export interface ShofPacote {
  formato: string;
  geradoEm: string;
  origem: string;
  clientes: ShofCliente[];
  produtos: ShofProduto[];
  ordens: ShofOrdem[];
  aparelhos?: ShofAparelho[];
}

/** Valida o arquivo escolhido pelo Dono. Devolve null se não for o pacote.
 * Produtos não fazem mais parte do filtro (30/12/2026): o pacote novo
 * pode nem trazer a lista — e, se trouxer, ela é ignorada na mescla. */
export function parseShofPacote(parsed: unknown): ShofPacote | null {
  const p = parsed as Partial<ShofPacote> | null;
  if (!p || p.formato !== 'kactus-pdv-shoficina-v1') return null;
  if (!Array.isArray(p.clientes) || !Array.isArray(p.ordens)) return null;
  return { ...p, produtos: Array.isArray(p.produtos) ? p.produtos : [], aparelhos: Array.isArray(p.aparelhos) ? p.aparelhos : [] } as ShofPacote;
}

/** Corte do filtro do Dhiego (30/12/2026): só 01/01/2026 em diante. */
export const SHOF_CORTE = '2026-01-01';

/** Dia "YYYY-MM-DD" de uma data do pacote (ISO com ou sem hora, ou
 * DD/MM/AAAA). '' quando não dá para ler — sem data legível, o
 * registro não prova ser de 2026 em diante e fica fora do filtro. */
function diaDoPacote(v: string | undefined): string {
  const s = (v || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  const [ano, mes, dia] = iso
    ? [iso[1], iso[2], iso[3]]
    : br
      ? [br[3], br[2], br[1]]
      : ['', '', ''];
  if (!ano || Number(mes) < 1 || Number(mes) > 12 || Number(dia) < 1 || Number(dia) > 31) return '';
  return `${ano}-${mes}-${dia}`;
}

/**
 * Filtro 2026 aplicado ao pacote (defesa em profundidade, vale para a
 * importação manual e para a sincronização automática):
 *   • OS só com entrada >= 01/01/2026;
 *   • cliente só se cadastrado >= 01/01/2026 ou ligado a uma OS que
 *     passou no filtro (cliente antigo com OS nova entra; cliente novo
 *     sem OS também entra);
 *   • produtos nem são olhados aqui — quem mescla os ignora sempre.
 */
export function filtrarPacoteShof(pacote: ShofPacote): {
  clientes: ShofCliente[];
  ordens: ShofOrdem[];
  aparelhos: ShofAparelho[];
} {
  const ordens = (pacote.ordens || []).filter(
    // OS fechada recente entra pela saída/pronto mesmo se a entrada
    // vier em branco ou antiga no SHOficina (caso OS 10524, 31/12/2026:
    // fechada lá e invisível no PDV). Histórico sem nenhuma data de
    // 2026 em diante continua fora.
    (o) => diaDoPacote(o.entrada) >= SHOF_CORTE
      || diaDoPacote(o.saida) >= SHOF_CORTE
      || diaDoPacote(o.pronto) >= SHOF_CORTE,
  );
  const aparelhos = (pacote.aparelhos || [])
    .filter((a) => diaDoPacote(a.data) >= SHOF_CORTE && a.valor > 0 && a.valor <= 50000)
    .sort((a, b) => diaDoPacote(a.data).localeCompare(diaDoPacote(b.data)) || a.legacyId.localeCompare(b.legacyId));
  const clientesLigados = new Set(
    [...ordens, ...aparelhos].map((o) => o.legacyCustomerId),
  );
  const clientes = (pacote.clientes || []).filter(
    (c) => diaDoPacote(c.createdAt) >= SHOF_CORTE || clientesLigados.has(c.legacyId),
  );
  return { clientes, ordens, aparelhos };
}

/** Telefone canônico para casar cadastro: só dígitos, sem 55, e sem o
 * nono dígito (conta antiga registrada sem o 9 casa com a nova com 9). */
export function phoneCanon(phone: string): string {
  let d = (phone || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length > 11) d = d.slice(2);
  if (d.length === 11 && d[2] === '9') d = d.slice(0, 2) + d.slice(3);
  return d.length >= 10 ? d : '';
}

function cpfCanon(cpf: string): string {
  const d = (cpf || '').replace(/\D/g, '');
  return d.length === 11 || d.length === 14 ? d : '';
}

const normName = (n: string) =>
  (n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');

export interface ShofStats {
  clientesNovos: number;
  clientesAtualizados: number;
  clientesMesclados: number;
  /** Sempre 0 desde o filtro de 30/12/2026 (produto ignorado);
   * mantidos para o resumo/ack não mudar de formato. */
  produtosNovos: number;
  produtosAtualizados: number;
  estoqueSuspeito: { name: string; stock: number }[];
  osNovas: number;
  osAtualizadas: number;
  osAbertasRecentes: number;
  osArquivadas: number;
  aparelhosNovos: number;
  aparelhosAtualizados: number;
  /** Vendas de aparelho do pacote que ficaram para o Dono conferir
   * (sem IMEI, IMEI inválido ou IMEI duplicado). */
  aparelhosConferir: number;
}

export interface ShofResult {
  customers: Customer[];
  products: Product[];
  orders: ServiceOrder[];
  deviceSales: DeviceSale[];
  nextDeviceSaleNumber: number;
  stats: ShofStats;
}

/** OS aguardando autorização há mais de 90 dias entra arquivada
 * (fechada, sem poluir a tela do técnico); recente entra aberta. */
export const SHOF_ABERTA_RECENTE_DIAS = 90;

function dayMs(iso: string): number {
  const m = (iso || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
}

export function shofOrderStatus(
  o: { situacao: string; entrada: string; saida: string },
  today: string,
): { status: OrderStatus; arquivada: boolean } {
  const sit = normName(o.situacao);
  if (sit.includes('pronto')) return { status: 'Pronto', arquivada: false };
  if (sit.includes('aguardando') || sit.includes('autoriza')) {
    const idade = (dayMs(today) - dayMs(o.entrada)) / 86400000;
    if (Number.isFinite(idade) && idade <= SHOF_ABERTA_RECENTE_DIAS) {
      return { status: 'Aguard. aprovação', arquivada: false };
    }
    return { status: 'Entregue', arquivada: true };
  }
  // Situações abertas que o SHOficina pode trazer (30/12/2026, pedido
  // do Dhiego de avisar o cliente quando a OS cai já com status): sem
  // este mapeamento elas caíam em "Entregue" e o aviso nunca nascia.
  // "entregue" vem antes de reparo para "entregue sem reparo" não
  // virar "Em reparo" pelo pedaço "em reparo" dentro de "sem reparo".
  if (sit.includes('entregue')) return { status: 'Entregue', arquivada: false };
  if (
    sit.includes('em reparo') || sit.includes('reparando') ||
    sit.includes('em conserto') || sit.includes('consertando')
  ) {
    return { status: 'Em reparo', arquivada: false };
  }
  if (sit.includes('em analise') || sit.includes('analisando') || sit.includes('diagnostico')) {
    return { status: 'Em análise', arquivada: false };
  }
  if (sit.includes('recebido') || sit.includes('recebida')) {
    return { status: 'Recebido', arquivada: false };
  }
  return { status: 'Entregue', arquivada: false };
}

const noon = (day: string) => (day ? `${day}T12:00:00` : '');

/** Situação de OS ainda esperando autorização no SHOficina. */
function shofAguardandoAutorizacao(rec: { situacao: string }): boolean {
  const sit = normName(rec.situacao);
  return sit.includes('aguardando') || sit.includes('autoriza');
}

// Construtores do registro do PDV a partir do pacote — compartilhados
// pela importação manual e pela sincronização automática, para os dois
// caminhos produzirem exatamente o mesmo registro derivado.

function buildShofCustomer(rec: ShofCliente, nowISO: string): Customer {
  const cpf = cpfCanon(rec.cpf);
  return {
    id: `sh-cliente-${rec.legacyId}`,
    name: rec.name.trim(),
    phone: rec.phone || '',
    cpf: cpf ? formatCpfCnpj(cpf) : '',
    createdAt: diaDoPacote(rec.createdAt) ? noon(diaDoPacote(rec.createdAt)) : nowISO,
    legacyId: rec.legacyId,
  };
}

function buildShofOrder(
  rec: ShofOrdem,
  customerId: string,
  productIdByLegacy: Map<string, string>,
  today: string,
  nowISO: string,
  // Sincronização: OS aguardando autorização mantém o status que já
  // está no PDV (aberta recente, arquivada ou já em trabalho aqui) —
  // arquivar por idade é política do PDV, não mudança do SHOficina.
  statusOverride?: { status: OrderStatus; arquivada: boolean },
): { built: ServiceOrder; status: OrderStatus; arquivada: boolean } {
  const { status, arquivada } = statusOverride || shofOrderStatus(rec, today);
  const parts: OrderPart[] = rec.parts.map((p) => ({
    productId: productIdByLegacy.get(p.legacyProductId) || '',
    name: p.name || 'Serviço',
    price: Math.max(0, p.price || 0),
    qty: p.qty > 0 ? p.qty : 1,
  }));
  // Mão de obra já está incluída no total (regra da loja): se as
  // peças lançadas somam menos que o total do SHOficina, a diferença
  // entra como serviço fechado para o total histórico não mudar.
  const totalLegado = Math.round((rec.totalPecas + rec.totalMao + rec.totalOutros) * 100) / 100;
  const somaParts = Math.round(parts.reduce((a, p) => a + p.price * p.qty, 0) * 100) / 100;
  if (totalLegado > somaParts + 0.01) {
    parts.push({ productId: '', name: 'Serviço (SHOficina)', price: Math.round((totalLegado - somaParts) * 100) / 100, qty: 1 });
  }

  const legacyNumber = Number(rec.legacyId) || 0;
  const notes = [
    `Importada do SHOficina (OS antiga nº ${legacyNumber}).`,
    arquivada ? 'Estava aguardando autorização sem saída registrada; entrou arquivada.' : '',
    rec.obsServico || '',
    rec.serie && !/^\d{14,17}$/.test(rec.serie.replace(/\D/g, '')) ? `Série: ${rec.serie}` : '',
  ].filter(Boolean).join(' ');

  const built: ServiceOrder = {
    id: `sh-os-${rec.legacyId}`,
    number: legacyNumber,
    customerId,
    technicianId: '',
    deviceBrand: rec.marca || rec.aparelho || '',
    deviceModel: rec.modelo || '',
    imei: /^\d{14,17}$/.test(rec.serie.replace(/\D/g, '')) ? rec.serie.replace(/\D/g, '') : '',
    devicePassword: '',
    hasChip: null,
    defect: rec.defeito || '',
    diagnosis: rec.laudo || '',
    serviceDone: '',
    priority: 'Normal',
    status,
    expectedDate: rec.previsto || '',
    laborCost: 0,
    discount: 0,
    parts,
    paid: status === 'Entregue' || !!(rec.pagamento || '').trim(),
    paymentMethod: (rec.pagamento || '').trim(),
    internalNotes: notes,
    createdAt: noon(diaDoPacote(rec.entrada) || diaDoPacote(rec.saida) || diaDoPacote(rec.pronto)) || nowISO,
    statusChangedAt: noon(diaDoPacote(rec.pronto) || diaDoPacote(rec.saida) || diaDoPacote(rec.entrada)) || nowISO,
    deliveredAt: status === 'Entregue' && (diaDoPacote(rec.saida) || diaDoPacote(rec.pagamentoData)) ? noon(diaDoPacote(rec.saida) || diaDoPacote(rec.pagamentoData)) : '',
    legacyId: rec.legacyId,
    legacyNumber,
  };
  return { built, status, arquivada };
}

const MARCAS_APARELHO: [RegExp, string][] = [
  [/^(IPHONE|IP\.?\s?\d+|IP\.?\s?(XR|XS|SE))\b/i, 'Apple'],
  [/^SAMSUNG\b/i, 'Samsung'],
  [/^(MOTOROLA|MOTO)\b/i, 'Motorola'],
  [/^(XIAOMI|XIAOME|REDMI|REDNI|POCO)\b/i, 'Xiaomi'],
  [/^INFINIX\b/i, 'Infinix'],
  [/^REALME\b/i, 'Realme'],
  [/^LG\b/i, 'LG'],
];

/** Marca/modelo a partir da descrição livre do SHOficina
 * ("APARELHO CELULAR IPHONE 12 128GB..."). Sem marca reconhecida,
 * a descrição inteira vai no modelo (nada se perde). */
export function marcaModeloAparelho(descricao: string): { brand: string; model: string } {
  const limpa = (descricao || '').trim().replace(/\s+/g, ' ')
    .replace(/^APARELHO\s+CELULAR\s+/i, '')
    .replace(/^CELULAR\s+/i, '')
    .replace(/^APARELHO\s+/i, '');
  for (const [re, brand] of MARCAS_APARELHO) {
    if (re.test(limpa)) return { brand, model: limpa };
  }
  return { brand: '', model: limpa };
}

export const SHOF_APARELHO_CONFERIR = {
  sem: 'Conferir: venda do SHOficina sem IMEI na observação.',
  invalido: 'Conferir: IMEI da observação do SHOficina não tem 15 dígitos.',
  duplicado: 'Conferir: IMEI repetido em outra venda de aparelho.',
} as const;

/** Venda de aparelho do pacote como registro da aba Aparelhos:
 * seminovo, garantia padrão de 3 meses da data da venda, pagamento
 * "Não informado" e SEM Sale/caixa (histórico, igual à OS importada).
 * `imeiFinal` já vem decidido pela mescla (duplicado entra sem IMEI
 * e com reviewNote, nunca inventa nem trava o resto). */
function buildShofAparelho(
  rec: ShofAparelho,
  customer: Customer | undefined,
  number: number,
  imeiFinal: string,
  reviewNote: string,
  nowISO: string,
): DeviceSale {
  const { brand, model } = marcaModeloAparelho(rec.descricao);
  return {
    id: `sh-aparelho-${rec.legacyId}`,
    number,
    customerId: customer?.id || '',
    customerName: customer?.name || '',
    customerPhone: customer?.phone || '',
    ...(customer?.cpf ? { customerCpf: customer.cpf } : {}),
    deviceBrand: brand,
    deviceModel: model,
    imei: imeiFinal,
    condition: 'seminovo',
    price: Math.round(rec.valor * 100) / 100,
    paymentMethod: 'Não informado',
    warrantyMonths: 3,
    cashier: 'SHOficina',
    createdAt: noon(diaDoPacote(rec.data)) || nowISO,
    saleId: null,
    legacyId: rec.legacyId,
    ...(reviewNote ? { reviewNote } : {}),
  };
}

/** Decide IMEI/reviewNote de cada aparelho do pacote: o primeiro
 * (por data) com um IMEI fica com ele; duplicado posterior, sem IMEI
 * ou inválido entra sem IMEI e marcado para conferir. IMEI que já
 * está numa venda lançada direto no PDV também não se repete. */
function decidirImeisAparelhos(
  aparelhos: ShofAparelho[],
  deviceSales: DeviceSale[],
): Map<string, { imei: string; reviewNote: string }> {
  const usados = new Map<string, string>(); // imei -> legacyId/id dono
  for (const d of deviceSales) {
    const digitos = (d.imei || '').replace(/\D/g, '');
    if (digitos) usados.set(digitos, d.legacyId || d.id);
  }
  const decisao = new Map<string, { imei: string; reviewNote: string }>();
  for (const rec of aparelhos) {
    const digitos = (rec.imei || '').replace(/\D/g, '');
    if (rec.imeiStatus !== 'ok' || digitos.length !== 15) {
      decisao.set(rec.legacyId, {
        imei: '',
        reviewNote: rec.imeiStatus === 'sem'
          ? SHOF_APARELHO_CONFERIR.sem
          : SHOF_APARELHO_CONFERIR.invalido,
      });
      continue;
    }
    const dono = usados.get(digitos);
    if (dono && dono !== rec.legacyId) {
      decisao.set(rec.legacyId, { imei: '', reviewNote: SHOF_APARELHO_CONFERIR.duplicado });
    } else {
      usados.set(digitos, rec.legacyId);
      decisao.set(rec.legacyId, { imei: digitos, reviewNote: '' });
    }
  }
  return decisao;
}

/**
 * Mescla o pacote no banco atual sem mutar o original. A mesma função
 * serve de prévia (só olhar as contagens) e de aplicação (gravar o
 * resultado). Caixa, despesas e avisos não são tocados.
 */
export function mergeShofImport(
  db: Pick<DB, 'customers' | 'products' | 'orders' | 'deviceSales' | 'nextDeviceSaleNumber'>,
  pacote: ShofPacote,
  // zerarEstoqueSuspeito ficou só por compatibilidade: produto/estoque
  // não entra mais (filtro de 30/12/2026), a opção não faz nada.
  opts: { zerarEstoqueSuspeito?: boolean; today?: string; nowISO?: string } = {},
): ShofResult {
  const filtrado = filtrarPacoteShof(pacote);
  const today = opts.today || todayISO();
  const nowISO = opts.nowISO || new Date().toISOString();
  const stats: ShofStats = {
    clientesNovos: 0, clientesAtualizados: 0, clientesMesclados: 0,
    produtosNovos: 0, produtosAtualizados: 0, estoqueSuspeito: [],
    osNovas: 0, osAtualizadas: 0, osAbertasRecentes: 0, osArquivadas: 0,
    aparelhosNovos: 0, aparelhosAtualizados: 0, aparelhosConferir: 0,
  };

  // ── Clientes ──────────────────────────────────────────────────────
  const customers = db.customers.map((c) => ({ ...c }));
  const byLegacy = new Map<string, Customer>();
  const byPhone = new Map<string, Customer>();
  const byCpf = new Map<string, Customer>();
  const indexCustomer = (c: Customer) => {
    if (c.legacyId) byLegacy.set(c.legacyId, c);
    const ph = phoneCanon(c.phone);
    if (ph && !byPhone.has(ph)) byPhone.set(ph, c);
    const cpf = cpfCanon(c.cpf || '');
    if (cpf && !byCpf.has(cpf)) byCpf.set(cpf, c);
  };
  customers.forEach(indexCustomer);

  const customerIdByLegacy = new Map<string, string>();
  for (const c of customers) if (c.legacyId) customerIdByLegacy.set(c.legacyId, c.id);
  for (const rec of filtrado.clientes) {
    if (!rec.name?.trim()) continue;
    const ph = phoneCanon(rec.phone);
    const cpf = cpfCanon(rec.cpf);
    const existing =
      byLegacy.get(rec.legacyId) ||
      (ph ? byPhone.get(ph) : undefined) ||
      (cpf ? byCpf.get(cpf) : undefined);
    if (existing) {
      const jaEraLegado = existing.legacyId === rec.legacyId;
      let changed = false;
      if (!existing.legacyId) { existing.legacyId = rec.legacyId; changed = true; }
      if (!phoneCanon(existing.phone) && ph) { existing.phone = rec.phone; changed = true; }
      if (!cpfCanon(existing.cpf || '') && cpf) { existing.cpf = formatCpfCnpj(cpf); changed = true; }
      indexCustomer(existing);
      customerIdByLegacy.set(rec.legacyId, existing.id);
      if (changed) stats.clientesAtualizados += 1;
      else if (!jaEraLegado) stats.clientesMesclados += 1;
    } else {
      const c = buildShofCustomer(rec, nowISO);
      customers.push(c);
      indexCustomer(c);
      customerIdByLegacy.set(rec.legacyId, c.id);
      stats.clientesNovos += 1;
    }
  }

  // ── Produtos: ignorados sempre (filtro de 30/12/2026) ────────────
  // Estoque/produto do SHOficina não entra nem atualiza o do PDV. A
  // lista volta como está; o mapa legacyId → id só serve para a peça
  // da OS ligar num produto que já existe no PDV (de importação antiga).
  const products = db.products.map((p) => ({ ...p }));
  const productIdByLegacy = new Map<string, string>();
  for (const p of products) if (p.legacyId) productIdByLegacy.set(p.legacyId, p.id);

  // ── OS de 2026 em diante (histórico, sem caixa) ───────────────────
  const orders = db.orders.map((o) => ({ ...o, parts: o.parts.map((x) => ({ ...x })) }));
  const orderByLegacy = new Map<string, ServiceOrder>();
  const orderByNumber = new Map<number, ServiceOrder>();
  for (const o of orders) {
    if (o.legacyId) orderByLegacy.set(o.legacyId, o);
    if (!orderByNumber.has(o.number)) orderByNumber.set(o.number, o);
  }

  for (const rec of filtrado.ordens) {
    const customerId = customerIdByLegacy.get(rec.legacyCustomerId) || '';
    const { built, status, arquivada } = buildShofOrder(rec, customerId, productIdByLegacy, today, nowISO);
    if (status === 'Aguard. aprovação') stats.osAbertasRecentes += 1;
    if (arquivada) stats.osArquivadas += 1;

    const existing = orderByLegacy.get(rec.legacyId);
    if (existing) {
      // Pagamento: forma já registrada no PDV nunca é sobrescrita;
      // vazia/"Não informado" é preenchida pela do SHOficina
      // (histórico, 31/12/2026). Pago também só sobe, nunca desce.
      const formaAtual = (existing.paymentMethod || '').trim();
      if (formaAtual && formaAtual !== 'Não informado') built.paymentMethod = existing.paymentMethod;
      built.paid = existing.paid || built.paid;
      const before = JSON.stringify({ ...existing, photos: undefined });
      const after = JSON.stringify({ ...built, id: existing.id, photos: undefined });
      if (before !== after) {
        Object.assign(existing, built, { id: existing.id, photos: existing.photos });
        stats.osAtualizadas += 1;
      }
    } else if (orderByNumber.has(built.number)) {
      // Número ocupado por OS manual do PDV (ex.: teste com o número
      // que o SHOficina depois usou de verdade): não duplica número —
      // a importação espera a manual sair; aí o número livre é dela.
    } else {
      orders.push(built);
      orderByLegacy.set(rec.legacyId, built);
      orderByNumber.set(built.number, built);
      stats.osNovas += 1;
    }
  }

  // ── Vendas de aparelho de 2026 em diante (histórico, sem caixa) ──
  const deviceSales = (db.deviceSales || []).map((d) => ({ ...d }));
  let nextDeviceSaleNumber = Math.max(
    db.nextDeviceSaleNumber || 1,
    deviceSales.reduce((max, d) => Math.max(max, (d.number || 0) + 1), 1),
  );
  const aparelhoByLegacy = new Map<string, DeviceSale>();
  for (const d of deviceSales) if (d.legacyId) aparelhoByLegacy.set(d.legacyId, d);
  const imeis = decidirImeisAparelhos(filtrado.aparelhos, deviceSales);
  for (const rec of filtrado.aparelhos) {
    const customerId = customerIdByLegacy.get(rec.legacyCustomerId) || '';
    const customer = customers.find((c) => c.id === customerId);
    const decisao = imeis.get(rec.legacyId) || { imei: '', reviewNote: '' };
    if (decisao.reviewNote) stats.aparelhosConferir += 1;
    const existing = aparelhoByLegacy.get(rec.legacyId);
    if (existing) {
      const built = buildShofAparelho(rec, customer, existing.number, decisao.imei, decisao.reviewNote, nowISO);
      const before = JSON.stringify(existing);
      Object.assign(existing, built, { id: existing.id, number: existing.number, saleId: existing.saleId ?? null });
      if (JSON.stringify(existing) !== before) stats.aparelhosAtualizados += 1;
    } else {
      const built = buildShofAparelho(rec, customer, nextDeviceSaleNumber, decisao.imei, decisao.reviewNote, nowISO);
      nextDeviceSaleNumber += 1;
      deviceSales.push(built);
      aparelhoByLegacy.set(rec.legacyId, built);
      stats.aparelhosNovos += 1;
    }
  }

  return { customers, products, orders, deviceSales, nextDeviceSaleNumber, stats };
}

// ── Sincronização automática SHOficina → PDV (30/12/2026) ───────────
// O programinha local no PC da loja vigia os backups do SHOficina e
// expõe o mesmo pacote da importação manual. A sincronização é de mão
// única e conservadora (pedido do Dhiego):
//   • só registro novo ou alterado no SHOficina entra, sem duplicar;
//   • lançamento direto no PDV nunca é apagado nem sobrescrito;
//   • alterado nos dois lados: o PDV ganha e o conflito fica
//     registrado para o Dono resolver na tela;
//   • OS sincronizada é histórico, nunca gera venda/caixa;
//   • filtro 2026 vale aqui também (filtrarPacoteShof): produto do
//     pacote é ignorado sempre e registro antigo não entra nem gera
//     conflito — o baseline antigo dele fica guardado, intocado.
// A decisão usa um baseline por registro (guardado no programinha):
// hash do registro como veio do SHOficina (shof) e hash dos campos
// derivados-do-SHOficina como ficaram no PDV (pdv) na última
// sincronização aplicada. Comparando os hashes atuais com o baseline
// dá para saber quem mexeu: ninguém, só o SHOficina (aplica), só o
// PDV (preserva) ou os dois (conflito).

/** Baseline por registro: chave `cliente:<legacyId>` ou `os:<legacyId>`
 * (chave antiga `produto:<legacyId>` pode existir guardada e é só
 * preservada). Guardado pelo programinha local, nunca na nuvem. */
export type ShofSyncEstado = Record<string, { shof: string; pdv: string }>;

export interface ShofConflito {
  chave: string;
  tipo: 'cliente' | 'produto' | 'os' | 'aparelho';
  legacyId: string;
  rotulo: string;
  detalhe: string;
  /** Hash do registro atual do pacote e dos campos derivados atuais
   * no PDV: o programinha usa os dois para gravar o baseline quando o
   * Dono resolve "manter o do PDV", sem recalcular hash do front. */
  shofHash: string;
  pdvHash: string;
}

export interface ShofSyncStats extends ShofStats {
  conflitos: number;
}

/** OS que entrou agora pelo sync ou cujo status mudou agora ao
 * aplicar o pacote (30/12/2026): é daqui que nasce o aviso de
 * WhatsApp ao cliente (src/shofNotices.ts). Conflito não gera evento
 * (o PDV ganhou, nada mudou), reprocessar o mesmo pacote também não
 * (baseline igual = nenhuma aplicação), e OS arquivada por idade
 * entra como "Entregue", que o planejador de avisos ignora. */
export interface ShofOsEvento {
  legacyId: string;
  orderId: string;
  orderNumber: number;
  status: OrderStatus;
  tipo: 'nova' | 'status';
  /** Dia de entrada no SHOficina (YYYY-MM-DD, '' se ilegível). */
  entrada: string;
  /** Dia em que ficou pronta / saiu, quando o pacote traz. */
  pronto: string;
  saida: string;
}

export interface ShofSyncResult {
  customers: Customer[];
  products: Product[];
  orders: ServiceOrder[];
  deviceSales: DeviceSale[];
  nextDeviceSaleNumber: number;
  stats: ShofSyncStats;
  novoEstado: ShofSyncEstado;
  conflitos: ShofConflito[];
  osEventos: ShofOsEvento[];
}

/** JSON com chaves ordenadas (recursivo), para hash estável. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** cyrb53: hash rápido e estável, hex de 14 caracteres. */
function hashEstavel(value: unknown): string {
  const str = stableStringify(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(6, '0');
}

const trimStr = (s: string | undefined) => (s || '').trim().replace(/\s+/g, ' ');
const centavos = (v: number | undefined) => Math.round((Number(v) || 0) * 100) / 100;

/** Dia local (America/Sao_Paulo, UTC-3) de uma data, em qualquer
 * formato que ela volte: o construtor grava "2026-01-05T12:00:00"
 * (hora local sem fuso) e o Supabase devolve timestamptz como
 * "2026-01-05T15:00:00.000Z" — é o MESMO dia/instante. Comparar a
 * string crua gerou conflito falso em todas as OS na primeira
 * sincronização real (30/12/2026: 2.199 de 2.199). */
function diaCanon(v: string | undefined): string {
  const s = trimStr(v);
  if (!s) return '';
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return new Date(t - 3 * 3600000).toISOString().slice(0, 10);
  }
  return diaDoPacote(s) || s.slice(0, 10);
}

// Campos derivados-do-SHOficina de cada registro, normalizados para
// comparar PDV × pacote sem brigar por formatação (acento/caixa no
// nome, nono dígito no telefone, pontuação no CPF).
function clienteCanonPdv(c: Customer) {
  return { name: normName(c.name), phone: phoneCanon(c.phone), cpf: cpfCanon(c.cpf || '') };
}
function clienteCanonPacote(rec: ShofCliente) {
  return { name: normName(rec.name), phone: phoneCanon(rec.phone), cpf: cpfCanon(rec.cpf) };
}
/** Como o cliente ficaria após aplicar o pacote: telefone/CPF vazios
 * no pacote não apagam o que está no PDV (campo vazio é curinga). */
function clienteCanonConstruido(rec: ShofCliente, existing?: Customer) {
  const pacote = clienteCanonPacote(rec);
  return {
    name: pacote.name,
    phone: pacote.phone || (existing ? phoneCanon(existing.phone) : ''),
    cpf: pacote.cpf || (existing ? cpfCanon(existing.cpf || '') : ''),
  };
}

/** Campos da OS derivados do SHOficina. Fora da conta ficam os campos
 * só-do-PDV: photos, technicianId, devicePassword, serviceDone,
 * priority, discount, paymentMethod, paid e id. */
function osCanonPdv(o: ServiceOrder) {
  return {
    number: o.number,
    customerId: o.customerId,
    deviceBrand: trimStr(o.deviceBrand),
    deviceModel: trimStr(o.deviceModel),
    imei: trimStr(o.imei).replace(/\D/g, ''),
    defect: trimStr(o.defect),
    diagnosis: trimStr(o.diagnosis),
    status: o.status,
    expectedDate: diaCanon(o.expectedDate),
    laborCost: centavos(o.laborCost),
    parts: o.parts.map((p) => ({ productId: p.productId, name: trimStr(p.name), price: centavos(p.price), qty: Number(p.qty) || 0 })),
    internalNotes: trimStr(o.internalNotes),
    createdAt: diaCanon(o.createdAt),
    deliveredAt: diaCanon(o.deliveredAt),
    legacyId: o.legacyId || '',
    legacyNumber: o.legacyNumber || 0,
  };
}

/** Registro da OS como veio do pacote (só campos que viram dado no
 * PDV): é o lado "shof" do baseline, independente do estado do PDV. */
function osCanonPacote(rec: ShofOrdem) {
  return {
    legacyCustomerId: rec.legacyCustomerId,
    entrada: diaCanon(rec.entrada),
    saida: diaCanon(rec.saida),
    pronto: trimStr(rec.pronto),
    previsto: diaCanon(rec.previsto),
    situacao: trimStr(rec.situacao),
    aparelho: trimStr(rec.aparelho),
    marca: trimStr(rec.marca),
    modelo: trimStr(rec.modelo),
    serie: trimStr(rec.serie),
    defeito: trimStr(rec.defeito),
    laudo: trimStr(rec.laudo),
    obsServico: trimStr(rec.obsServico),
    pagamento: trimStr(rec.pagamento),
    pagamentoData: diaCanon(rec.pagamentoData),
    parts: rec.parts.map((p) => ({
      legacyProductId: p.legacyProductId, name: trimStr(p.name), price: centavos(p.price), qty: Number(p.qty) || 0,
    })),
    totalPecas: centavos(rec.totalPecas),
    totalMao: centavos(rec.totalMao),
    totalOutros: centavos(rec.totalOutros),
  };
}

/** Campos da venda de aparelho derivados do SHOficina. Fora ficam
 * number (sequência do PDV), saleId e id. Data comparada por dia
 * local (diaCanon) e valor em centavos: nada de conflito falso. */
function aparelhoCanonPdv(d: DeviceSale) {
  return {
    customerId: d.customerId,
    customerName: normName(d.customerName),
    customerPhone: phoneCanon(d.customerPhone),
    customerCpf: cpfCanon(d.customerCpf || ''),
    deviceBrand: trimStr(d.deviceBrand),
    deviceModel: trimStr(d.deviceModel),
    imei: trimStr(d.imei).replace(/\D/g, ''),
    condition: d.condition,
    price: centavos(d.price),
    paymentMethod: trimStr(d.paymentMethod),
    warrantyMonths: Number(d.warrantyMonths) || 0,
    cashier: trimStr(d.cashier),
    createdAt: diaCanon(d.createdAt),
    legacyId: d.legacyId || '',
    reviewNote: trimStr(d.reviewNote),
  };
}
function aparelhoCanonPacote(rec: ShofAparelho) {
  return {
    legacyCustomerId: rec.legacyCustomerId,
    data: diaCanon(rec.data),
    descricao: trimStr(rec.descricao),
    imei: trimStr(rec.imei).replace(/\D/g, ''),
    imeiStatus: rec.imeiStatus,
    valor: centavos(rec.valor),
  };
}

type ShofSyncAcao = 'novo' | 'nada' | 'aplicar' | 'baseline' | 'conflito' | 'alias';

function decidirSync(args: {
  existe: boolean;
  /** Casou com registro que já pertence a outro legacyId (duplicado
   * mesclado na importação): nunca sobrescreve o registro do outro. */
  alias: boolean;
  baseline?: { shof: string; pdv: string };
  shofHash: string;
  pdvHash: string;
  builtHash: string;
  forcar: boolean;
}): ShofSyncAcao {
  if (!args.existe) return 'novo';
  if (args.forcar) return 'aplicar';
  if (args.alias) return 'alias';
  // PDV já igual ao pacote (ex.: forma de pagamento preenchida do
  // backup atual antes da sincronização da loja, 31/12/2026): aceita
  // o baseline novo sem conflito — não há nada para sobrescrever.
  if (args.pdvHash === args.builtHash) return 'baseline';
  if (args.baseline) {
    if (args.shofHash === args.baseline.shof) return 'nada';
    return args.pdvHash === args.baseline.pdv ? 'aplicar' : 'conflito';
  }
  // Sem baseline (primeira sincronização): só grava o baseline se o
  // PDV já está igual ao pacote; divergente é conflito — a primeira
  // sincronização não sobrescreve o que já foi mexido no PDV desde a
  // importação manual.
  return args.pdvHash === args.builtHash ? 'baseline' : 'conflito';
}

/**
 * Sincroniza o pacote no banco atual sem mutar o original. `estado` é
 * o baseline guardado pelo programinha; o retorno traz o `novoEstado`
 * para ele guardar e os conflitos visíveis. Registro que sumiu do
 * pacote é ignorado (nunca apaga). `opts.forcar` traz as chaves que o
 * Dono resolveu como "usar o do SHOficina": aplicam mesmo divergentes.
 */
export function mergeShofSync(
  db: Pick<DB, 'customers' | 'products' | 'orders' | 'deviceSales' | 'nextDeviceSaleNumber'>,
  pacote: ShofPacote,
  estado: ShofSyncEstado,
  opts: {
    forcar?: Set<string>; today?: string; nowISO?: string; zerarEstoqueSuspeito?: boolean;
    /** Números livres de OS manual excluída (fila do servidor): a
     * importação do SHOficina vence o número livre — OS real com esse
     * número entra mesmo se já houver baseline dela (caso OS 10544,
     * 02/01/2027: teste manual excluído ocupava o número quando a
     * sincronização passou, e a trava anti-ressurreição pulava a OS
     * de verdade para sempre). */
    numerosLivres?: Set<number>;
  } = {},
): ShofSyncResult {
  const today = opts.today || todayISO();
  const nowISO = opts.nowISO || new Date().toISOString();
  const forcar = opts.forcar || new Set<string>();
  const numerosLivres = opts.numerosLivres || new Set<number>();
  // Filtro 2026 (defesa em profundidade): produto é ignorado sempre e
  // cliente/OS antigos não entram, não atualizam e não geram conflito.
  // opts.zerarEstoqueSuspeito ficou só por compatibilidade.
  const filtrado = filtrarPacoteShof(pacote);
  const stats: ShofSyncStats = {
    clientesNovos: 0, clientesAtualizados: 0, clientesMesclados: 0,
    produtosNovos: 0, produtosAtualizados: 0, estoqueSuspeito: [],
    osNovas: 0, osAtualizadas: 0, osAbertasRecentes: 0, osArquivadas: 0,
    aparelhosNovos: 0, aparelhosAtualizados: 0, aparelhosConferir: 0,
    conflitos: 0,
  };
  const novoEstado: ShofSyncEstado = {};
  for (const [chave, v] of Object.entries(estado || {})) {
    if (v && typeof v.shof === 'string' && typeof v.pdv === 'string') {
      novoEstado[chave] = { shof: v.shof, pdv: v.pdv };
    }
  }
  const conflitos: ShofConflito[] = [];
  const osEventos: ShofOsEvento[] = [];
  const registrarConflito = (c: ShofConflito) => {
    const i = conflitos.findIndex((x) => x.chave === c.chave);
    if (i >= 0) conflitos[i] = c;
    else conflitos.push(c);
  };
  const detalheConflito = (comBaseline: boolean) => (comBaseline
    ? 'Alterado no PDV e no SHOficina desde a última sincronização; mantido o do PDV.'
    : 'Já estava diferente no PDV antes da primeira sincronização; mantido o do PDV.');

  // ── Clientes ──────────────────────────────────────────────────────
  const customers = db.customers.map((c) => ({ ...c }));
  const byLegacy = new Map<string, Customer>();
  const byPhone = new Map<string, Customer>();
  const byCpf = new Map<string, Customer>();
  const indexCustomer = (c: Customer) => {
    if (c.legacyId) byLegacy.set(c.legacyId, c);
    const ph = phoneCanon(c.phone);
    if (ph && !byPhone.has(ph)) byPhone.set(ph, c);
    const cpf = cpfCanon(c.cpf || '');
    if (cpf && !byCpf.has(cpf)) byCpf.set(cpf, c);
  };
  customers.forEach(indexCustomer);
  // Semeia legacyId → id com o que já existe: OS cujo cliente não veio
  // neste pacote continua ligada no cliente certo.
  const customerIdByLegacy = new Map<string, string>();
  for (const c of customers) if (c.legacyId) customerIdByLegacy.set(c.legacyId, c.id);

  for (const rec of filtrado.clientes) {
    if (!rec.name?.trim()) continue;
    const chave = `cliente:${rec.legacyId}`;
    const ph = phoneCanon(rec.phone);
    const cpf = cpfCanon(rec.cpf);
    const existing =
      byLegacy.get(rec.legacyId) ||
      (ph ? byPhone.get(ph) : undefined) ||
      (cpf ? byCpf.get(cpf) : undefined);
    const shofHash = hashEstavel(clienteCanonPacote(rec));
    if (!existing && novoEstado[chave] && !forcar.has(chave)) {
      // Já sincronizou um dia e sumiu do PDV: foi apagado aqui de
      // propósito — não ressuscita. Baseline acompanha o pacote.
      novoEstado[chave] = { shof: shofHash, pdv: novoEstado[chave].pdv };
      continue;
    }
    if (!existing) {
      const c = buildShofCustomer(rec, nowISO);
      customers.push(c);
      indexCustomer(c);
      customerIdByLegacy.set(rec.legacyId, c.id);
      novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(clienteCanonPdv(c)) };
      stats.clientesNovos += 1;
      continue;
    }
    customerIdByLegacy.set(rec.legacyId, existing.id);
    const pdvHash = hashEstavel(clienteCanonPdv(existing));
    const builtHash = hashEstavel(clienteCanonConstruido(rec, existing));
    const baseline = novoEstado[chave];
    const acao = decidirSync({
      existe: true,
      alias: !!existing.legacyId && existing.legacyId !== rec.legacyId,
      baseline, shofHash, pdvHash, builtHash, forcar: forcar.has(chave),
    });
    if (acao === 'alias') {
      // Duplicado mesclado em outro cadastro: baseline com o pdv do
      // construído (≠ atual), para uma mudança futura neste registro
      // virar conflito visível em vez de sobrescrever o outro cliente.
      novoEstado[chave] = { shof: shofHash, pdv: builtHash };
      stats.clientesMesclados += 1;
      continue;
    }
    if (acao === 'conflito') {
      registrarConflito({
        chave, tipo: 'cliente', legacyId: rec.legacyId,
        rotulo: existing.name, detalhe: detalheConflito(!!baseline),
        shofHash, pdvHash,
      });
      continue;
    }
    let mudou = false;
    if (acao === 'aplicar') {
      existing.name = rec.name.trim();
      if (rec.phone?.trim()) existing.phone = rec.phone;
      if (cpf) existing.cpf = formatCpfCnpj(cpf);
      mudou = pdvHash !== builtHash;
    }
    if (!existing.legacyId) { existing.legacyId = rec.legacyId; mudou = true; }
    indexCustomer(existing);
    novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(clienteCanonPdv(existing)) };
    if (mudou) stats.clientesAtualizados += 1;
  }

  // ── Produtos: ignorados sempre (filtro de 30/12/2026) ────────────
  // A lista volta como está e nenhum baseline de produto é criado ou
  // mexido (o antigo, se houver, fica guardado no novoEstado). O mapa
  // legacyId → id só liga a peça da OS num produto que já existe no PDV.
  const products = db.products.map((p) => ({ ...p }));
  const productIdByLegacy = new Map<string, string>();
  for (const p of products) if (p.legacyId) productIdByLegacy.set(p.legacyId, p.id);

  // ── OS (histórico, sem caixa) ─────────────────────────────────────
  const orders = db.orders.map((o) => ({ ...o, parts: o.parts.map((x) => ({ ...x })) }));
  const orderByLegacy = new Map<string, ServiceOrder>();
  const orderByNumber = new Map<number, ServiceOrder>();
  for (const o of orders) {
    if (o.legacyId) orderByLegacy.set(o.legacyId, o);
    if (!orderByNumber.has(o.number)) orderByNumber.set(o.number, o);
  }

  for (const rec of filtrado.ordens) {
    const chave = `os:${rec.legacyId}`;
    const customerId = customerIdByLegacy.get(rec.legacyCustomerId) || '';
    const existing = orderByLegacy.get(rec.legacyId);
    const shofHash = hashEstavel(osCanonPacote(rec));
    // OS aguardando autorização mantém o status que já está no PDV;
    // sem entrada no pacote, mantém a data de criação que já está aqui
    // (senão cada sincronização "mudaria" a OS pelo relógio).
    const override = existing && shofAguardandoAutorizacao(rec)
      ? {
          status: existing.status,
          arquivada: existing.internalNotes.includes('entrou arquivada'),
        }
      : undefined;
    const { built, status, arquivada } = buildShofOrder(
      rec, customerId, productIdByLegacy, today, nowISO, override,
    );
    if (existing && !rec.entrada) built.createdAt = existing.createdAt;
    if (existing) {
      // Cliente/produto que não resolveu neste pacote (ex.: cliente
      // duplicado mesclado que sumiu do pacote) não desliga o vínculo
      // que a OS já tem no PDV.
      if (!built.customerId) built.customerId = existing.customerId;
      // Cliente duplicado mesclado: o legacyCustomerId da OS não existe
      // como cadastro próprio no PDV (foi mesclado em outro) e o destino
      // do mescla pode variar entre passadas — o vínculo que a OS já tem
      // fica, senão a primeira sincronização gera conflito falso (ensaio
      // com a base real, OS 6826). Troca de cliente de verdade (cadastro
      // direto existe) continua aplicando.
      const clienteDireto = customers.find((c) => c.legacyId === rec.legacyCustomerId);
      if (existing.customerId && built.customerId !== existing.customerId &&
          (!clienteDireto || clienteDireto.id !== built.customerId)) {
        built.customerId = existing.customerId;
      }
      built.parts.forEach((parte, i) => {
        const parteExistente = existing.parts[i];
        const legadoParte = rec.parts[i]?.legacyProductId;
        const produtoDireto = legadoParte
          ? products.find((p) => p.legacyId === legadoParte)
          : undefined;
        if (parteExistente?.productId && parte.productId !== parteExistente.productId &&
            (!produtoDireto || produtoDireto.id !== parte.productId)) {
          parte.productId = parteExistente.productId;
        }
      });
      const produtoPorNome = new Map<string, string>();
      for (const parte of existing.parts) {
        if (parte.productId && !produtoPorNome.has(normName(parte.name))) {
          produtoPorNome.set(normName(parte.name), parte.productId);
        }
      }
      for (const parte of built.parts) {
        if (!parte.productId) parte.productId = produtoPorNome.get(normName(parte.name)) || '';
      }
    }

    if (!existing && orderByNumber.has(built.number)) {
      // Número ocupado por OS manual do PDV (ex.: teste que pegou o
      // número antes de o SHOficina criar a OS de verdade): não
      // duplica número nem grava baseline — conflito visível, e a
      // próxima passada tenta de novo. Quando a manual for excluída,
      // o número entra na fila de livres e a importação vence.
      registrarConflito({
        chave, tipo: 'os', legacyId: rec.legacyId,
        rotulo: `OS antiga nº ${built.number}`,
        detalhe: 'Número ocupado por OS criada à mão no PDV; a do SHOficina entra quando a manual for excluída.',
        shofHash, pdvHash: hashEstavel(osCanonPdv(orderByNumber.get(built.number)!)),
      });
      delete novoEstado[chave];
      continue;
    }
    if (!existing && novoEstado[chave] && !forcar.has(chave)
        && !numerosLivres.has(built.number)) {
      // OS já sincronizada e apagada no PDV: não ressuscita. Exceção:
      // número livre de OS manual excluída — aí quem foi apagada foi a
      // manual de teste, não esta; a importação vence e ela entra.
      novoEstado[chave] = { shof: shofHash, pdv: novoEstado[chave].pdv };
      continue;
    }
    if (!existing) {
      orders.push(built);
      orderByLegacy.set(rec.legacyId, built);
      orderByNumber.set(built.number, built);
      novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(osCanonPdv(built)) };
      stats.osNovas += 1;
      if (status === 'Aguard. aprovação') stats.osAbertasRecentes += 1;
      if (arquivada) stats.osArquivadas += 1;
      osEventos.push({
        legacyId: rec.legacyId, orderId: built.id, orderNumber: built.number,
        status, tipo: 'nova',
        entrada: diaDoPacote(rec.entrada), pronto: diaDoPacote(rec.pronto),
        saida: diaDoPacote(rec.saida),
      });
      continue;
    }
    // Histórico: forma vazia é preenchida pela do SHOficina mesmo se
    // o resto da OS estiver em conflito — preencher campo vazio não
    // sobrescreve nada do PDV. Forma já registrada aqui manda sempre.
    let preencheuPagamento = false;
    const formaAtualSync = (existing.paymentMethod || '').trim();
    if (built.paymentMethod && (!formaAtualSync || formaAtualSync === 'Não informado')) {
      existing.paymentMethod = built.paymentMethod;
      existing.paid = true;
      preencheuPagamento = true;
    }
    const pdvHash = hashEstavel(osCanonPdv(existing));
    const builtHash = hashEstavel(osCanonPdv(built));
    const baseline = novoEstado[chave];
    const acao = decidirSync({
      existe: true, alias: false, baseline, shofHash, pdvHash, builtHash,
      forcar: forcar.has(chave),
    });
    if (acao === 'conflito') {
      registrarConflito({
        chave, tipo: 'os', legacyId: rec.legacyId,
        rotulo: `OS antiga nº ${Number(rec.legacyId) || rec.legacyId}${existing.deviceModel ? ` (${existing.deviceModel})` : ''}`,
        detalhe: detalheConflito(!!baseline),
        shofHash, pdvHash,
      });
      if (preencheuPagamento) stats.osAtualizadas += 1;
      continue;
    }
    let mudou = preencheuPagamento;
    if (acao === 'aplicar') {
      const statusAntigo = existing.status;
      Object.assign(existing, built, {
        id: existing.id,
        photos: existing.photos,
        technicianId: existing.technicianId,
        devicePassword: existing.devicePassword,
        serviceDone: existing.serviceDone,
        priority: existing.priority,
        discount: existing.discount,
        // Forma registrada no PDV manda; vazia já foi preenchida
        // acima pela do SHOficina.
        paymentMethod: (existing.paymentMethod || '').trim() && existing.paymentMethod.trim() !== 'Não informado'
          ? existing.paymentMethod : built.paymentMethod,
        // Pago só vira true sozinho quando a OS passa a Entregue agora;
        // nos outros casos o que está no PDV manda.
        paid: existing.paid || !!built.paymentMethod || (built.status === 'Entregue' && statusAntigo !== 'Entregue'),
        statusChangedAt: built.status !== statusAntigo ? built.statusChangedAt : existing.statusChangedAt,
        warrantyOfOrderId: existing.warrantyOfOrderId,
        hasChip: existing.hasChip ?? null,
      });
      mudou = mudou || pdvHash !== builtHash;
      if (mudou) {
        if (status === 'Aguard. aprovação') stats.osAbertasRecentes += 1;
        if (arquivada) stats.osArquivadas += 1;
      }
      // Status que ficou valendo no PDV mudou agora: evento para o
      // aviso ao cliente. Sem mudança de status, sem aviso novo.
      if (existing.status !== statusAntigo) {
        osEventos.push({
          legacyId: rec.legacyId, orderId: existing.id,
          orderNumber: existing.number, status: existing.status,
          tipo: 'status',
          entrada: diaDoPacote(rec.entrada), pronto: diaDoPacote(rec.pronto),
          saida: diaDoPacote(rec.saida),
        });
      }
    }
    novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(osCanonPdv(existing)) };
    if (mudou) stats.osAtualizadas += 1;
  }

  // ── Vendas de aparelho (histórico, sem caixa) ─────────────────────
  const deviceSales = (db.deviceSales || []).map((d) => ({ ...d }));
  let nextDeviceSaleNumber = Math.max(
    db.nextDeviceSaleNumber || 1,
    deviceSales.reduce((max, d) => Math.max(max, (d.number || 0) + 1), 1),
  );
  const aparelhoByLegacy = new Map<string, DeviceSale>();
  for (const d of deviceSales) if (d.legacyId) aparelhoByLegacy.set(d.legacyId, d);
  const imeis = decidirImeisAparelhos(filtrado.aparelhos, deviceSales);

  for (const rec of filtrado.aparelhos) {
    const chave = `aparelho:${rec.legacyId}`;
    const customerId = customerIdByLegacy.get(rec.legacyCustomerId) || '';
    const customer = customers.find((c) => c.id === customerId);
    const existing = aparelhoByLegacy.get(rec.legacyId);
    const shofHash = hashEstavel(aparelhoCanonPacote(rec));
    const decisao = imeis.get(rec.legacyId) || { imei: '', reviewNote: '' };
    if (decisao.reviewNote) stats.aparelhosConferir += 1;

    if (!existing && novoEstado[chave] && !forcar.has(chave)) {
      // Já sincronizou e foi apagada no PDV: não ressuscita.
      novoEstado[chave] = { shof: shofHash, pdv: novoEstado[chave].pdv };
      continue;
    }
    if (!existing) {
      const built = buildShofAparelho(rec, customer, nextDeviceSaleNumber, decisao.imei, decisao.reviewNote, nowISO);
      nextDeviceSaleNumber += 1;
      deviceSales.push(built);
      aparelhoByLegacy.set(rec.legacyId, built);
      novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(aparelhoCanonPdv(built)) };
      stats.aparelhosNovos += 1;
      continue;
    }
    const built = buildShofAparelho(rec, customer, existing.number, decisao.imei, decisao.reviewNote, nowISO);
    // Cliente que não resolveu neste pacote não desliga o vínculo atual.
    if (!built.customerId) {
      built.customerId = existing.customerId;
      built.customerName = existing.customerName;
      built.customerPhone = existing.customerPhone;
      if (existing.customerCpf) built.customerCpf = existing.customerCpf;
    }
    const pdvHash = hashEstavel(aparelhoCanonPdv(existing));
    const builtHash = hashEstavel(aparelhoCanonPdv(built));
    const baseline = novoEstado[chave];
    const acao = decidirSync({
      existe: true, alias: false, baseline, shofHash, pdvHash, builtHash,
      forcar: forcar.has(chave),
    });
    if (acao === 'conflito') {
      registrarConflito({
        chave, tipo: 'aparelho', legacyId: rec.legacyId,
        rotulo: `Aparelho ${existing.deviceModel || rec.descricao}${existing.customerName ? ` (${existing.customerName})` : ''}`,
        detalhe: detalheConflito(!!baseline),
        shofHash, pdvHash,
      });
      continue;
    }
    let mudou = false;
    if (acao === 'aplicar') {
      Object.assign(existing, built, {
        id: existing.id,
        number: existing.number,
        saleId: existing.saleId ?? null,
      });
      mudou = pdvHash !== builtHash;
    }
    novoEstado[chave] = { shof: shofHash, pdv: hashEstavel(aparelhoCanonPdv(existing)) };
    if (mudou) stats.aparelhosAtualizados += 1;
  }

  stats.conflitos = conflitos.length;
  return { customers, products, orders, deviceSales, nextDeviceSaleNumber, stats, novoEstado, conflitos, osEventos };
}
