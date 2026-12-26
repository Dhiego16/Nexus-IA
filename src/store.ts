import type { DB, OrderStatus, Product, Settings, User } from './types';

const KEY = 'kactus-pdv-db-v1';

export const DEFAULT_TEMPLATES: Record<string, string> = {
  'Recebido':
    'Olá {nome}! Recebemos seu {aparelho} na {loja} (OS {os}). Vamos analisar e avisamos assim que tiver novidade. {endereco} — WhatsApp {whatsapp}',
  'Em análise':
    'Olá {nome}! Seu {aparelho} (OS {os}) está em análise na {loja}. Assim que tivermos o diagnóstico, avisamos você.',
  'Aguard. aprovação':
    'Olá {nome}! O orçamento do seu {aparelho} (OS {os}) ficou em {valor}. Pode confirmar a aprovação? {loja} — {whatsapp}',
  'Em reparo':
    'Olá {nome}! Seu {aparelho} (OS {os}) já está em reparo na {loja}. Previsão de entrega: {previsao}.',
  'Pronto':
    'Olá {nome}! Seu {aparelho} está pronto! OS {os} — valor {valor}. Pode retirar na {loja}: {endereco}. WhatsApp {whatsapp}',
  'Entregue':
    'Obrigado, {nome}! Seu {aparelho} (OS {os}) foi entregue. A garantia é de {garantia}. Qualquer coisa, chama a gente: {whatsapp} — {loja}',
};

/** Modelo antigo de "Entregue" (Fase 3, item 3c): trazia "3 meses" fixo.
 * Só serve para a migração em normalizeDB — modelo editado à mão não é
 * tocado. */
export const OLD_ENTREGUE_TEMPLATE =
  'Obrigado, {nome}! Seu {aparelho} (OS {os}) foi entregue. A garantia é de 3 meses. Qualquer coisa, chama a gente: {whatsapp} — {loja}';

export function defaultSettings(): Settings {
  return {
    shopName: "Kactu's Assistência Técnica",
    address: 'Rua 23, em frente ao Terminal de Ônibus - Senador Canedo',
    phone: '(62) 99128-2841',
    cnpj: '28.814.302/0001-12',
    warrantyMonths: 3,
    commissionPercent: 20,
    templates: { ...DEFAULT_TEMPLATES },
  };
}

/**
 * Comissão do técnico: % do valor de serviço JÁ LANÇADO na OS
 * (laborCost legado). A loja decidiu em 25/12/2026 que não existe valor
 * de mão de obra separado — o preço da peça/serviço já inclui —, então
 * OS novas nascem sem esse valor e não geram comissão por esta regra.
 * O percentual da loja está em 0%; se um dia quiserem comissionar sobre
 * o valor total da OS, é uma regra nova para o dono definir, não uma
 * troca silenciosa de base aqui.
 */
export function orderCommission(order: { laborCost: number }, commissionPercent: number): number {
  return Math.max(0, (order.laborCost * commissionPercent) / 100);
}

/**
 * Estoque separado por perfil (usa o campo `category` que já existe em
 * Product — não duplica o estoque nem muda o modelo de dados; a separação
 * é só filtro de visão conforme o perfil logado):
 * - técnico vê só peças; atendente/caixa vê só acessórios; admin vê tudo.
 */
export function visibleCategories(role: string): ('peca' | 'acessorio')[] {
  if (role === 'tecnico') return ['peca'];
  if (role === 'caixa') return ['acessorio'];
  return ['peca', 'acessorio'];
}

/** Tipo travado ao cadastrar produto novo (null = admin escolhe). */
export function lockedCategory(role: string): 'peca' | 'acessorio' | null {
  if (role === 'tecnico') return 'peca';
  if (role === 'caixa') return 'acessorio';
  return null;
}

export function canSeeProduct(p: Product, role: string): boolean {
  return visibleCategories(role).includes(p.category);
}

/**
 * Acha o produto pelo código de barras exato (bipador). O leitor digita
 * o código e aperta Enter, como um teclado — o PDV chama isto no Enter
 * da busca. Código vazio ou produto sem código nunca casa.
 */
export function findProductByBarcode<T extends { barcode?: string }>(
  products: T[],
  code: string,
): T | undefined {
  const c = code.trim();
  if (!c) return undefined;
  return products.find((p) => (p.barcode || '').trim() === c);
}

export function seedDB(): DB {
  return {
    // Usuários sem PIN: a senha inicial ('1234') só existe no servidor,
    // via bootstrap no primeiro login (api/login.ts). O cliente nunca
    // guarda nem envia PIN — ver normalizeDB e cloudSync.dbToDocs.
    users: [
      { id: 'u-admin', name: 'Dono', role: 'admin' },
      { id: 'u-caixa', name: 'Atendente', role: 'caixa' },
      { id: 'u-tecnico', name: 'Técnico', role: 'tecnico' },
    ],
    customers: [],
    products: [],
    orders: [],
    sales: [],
    expenses: [],
    cashSessions: [],
    notifications: [],
    settings: defaultSettings(),
    nextOrderNumber: 1001,
    nextSaleNumber: 5001,
    dataEpoch: 0,
  };
}

/** Normaliza um objeto carregado (localStorage, backup JSON ou nuvem) para
 * o formato atual do DB: preenche os valores padrão que faltam e os campos
 * que foram acrescentados depois (technicianId, deliveredAt, kind...).
 * Nunca perde dados: só completa o que está ausente. */
export function normalizeDB(parsed: unknown): DB {
  const base = seedDB();
  const p = (parsed || {}) as Partial<DB>;
  const merged: DB = { ...base, ...p };
  merged.users = (p.users && p.users.length > 0 ? p.users : base.users).map(
    // PIN é legado e nunca fica no cliente: descarte o campo que possa
    // vir de backup/localStorage/nuvem antigos (a senha vive só como
    // hash na coleção `credentials`, gerenciada pelo servidor).
    ({ pin: _pin, ...rest }) => rest as User,
  );
  merged.settings = { ...base.settings, ...(p.settings || {}) };
  merged.settings.templates = { ...base.settings.templates, ...((p.settings || {}).templates || {}) };
  // Migração Fase 3 (3c): o modelo de "Entregue" guardado trazia "3 meses"
  // fixo; o novo usa {garantia} (warrantyMonths). Só migra quando o texto
  // guardado é exatamente o padrão antigo — modelo editado à mão fica
  // intacto (o dono edita os modelos em Avisos → Modelos).
  if (merged.settings.templates['Entregue'] === OLD_ENTREGUE_TEMPLATE) {
    merged.settings.templates['Entregue'] = DEFAULT_TEMPLATES['Entregue'];
  }
  merged.cashSessions = p.cashSessions || [];
  merged.customers = (p.customers || []).map((c) => ({
    ...c,
    cpf: typeof c.cpf === 'string' ? c.cpf : '',
  }));
  merged.products = (p.products || []).map((prod) => ({
    ...prod,
    barcode: prod.barcode || '',
  }));
  merged.orders = (p.orders || []).map((o) => ({
    ...o,
    technicianId: o.technicianId || '',
    deliveredAt: (o as { deliveredAt?: string }).deliveredAt || '',
    // laborCost é legado (mão de obra separada, extinta em 25/12/2026):
    // valor positivo de OS antiga é preservado para o total não mudar;
    // ausente/inválido vira 0.
    laborCost: typeof o.laborCost === 'number' && o.laborCost > 0 ? o.laborCost : 0,
  }));
  merged.sales = (p.sales || []).map((s) => {
    // Migração Fase 2 (2b): orderId guardava o NÚMERO da OS como string;
    // agora guarda o id. Vendas antigas têm o número resolvido para o id
    // da OS de mesmo número; um número sem OS correspondente é descartado
    // (a venda continua, só perde o vínculo com a OS).
    const candidates: string[] = [
      ...(Array.isArray((s as { orderIds?: unknown }).orderIds)
        ? (s.orderIds as string[])
        : []),
      ...(s.orderId ? [s.orderId] : []),
    ];
    const byId = new Map((p.orders || []).map((o) => [o.id, o]));
    const byNumber = new Map((p.orders || []).map((o) => [o.number, o]));
    const ids: string[] = [];
    for (const c of candidates) {
      const resolved =
        byId.get(c) ?? (Number(c) ? byNumber.get(Number(c)) : undefined);
      if (resolved && !ids.includes(resolved.id)) ids.push(resolved.id);
    }
    return { ...s, orderId: ids[0] ?? null, orderIds: ids };
  });
  merged.expenses = (p.expenses || []).map((e) => ({ ...e, kind: e.kind || 'despesa' }));
  merged.notifications = p.notifications || [];
  merged.nextOrderNumber = p.nextOrderNumber || base.nextOrderNumber;
  merged.nextSaleNumber = p.nextSaleNumber || base.nextSaleNumber;
  merged.dataEpoch =
    typeof p.dataEpoch === 'number' && Number.isInteger(p.dataEpoch) && p.dataEpoch >= 0
      ? p.dataEpoch
      : 0;
  return merged;
}

export function loadDB(): DB {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DB;
      if (parsed && parsed.users && parsed.settings) {
        return normalizeDB(parsed);
      }
    }
  } catch {
    // ignora e usa o seed
  }
  return seedDB();
}

export function saveDB(db: DB) {
  localStorage.setItem(KEY, JSON.stringify(db));
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export function brl(v: number): string {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/**
 * Data local de Brasília (America/Sao_Paulo) no formato "YYYY-MM-DD".
 * Sem horário de verão desde 2019, mas o fuso é pedido por nome (Intl)
 * em vez de offset fixo, para não depender do fuso da máquina da loja.
 * O `now` opcional existe para os testes fixarem o instante.
 */
export function dateInSaoPaulo(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Hoje em Brasília (Fase 3, item 3a): antes usava toISOString(), que é
 * UTC — depois das 21h a data já virava amanhã e o "Caixa do dia" (e a
 * previsão padrão da OS nova, e o deliveredAt) mostravam o dia errado.
 */
export function todayISO(now: Date = new Date()): string {
  return dateInSaoPaulo(now);
}

/**
 * Dia (em Brasília) de um instante ISO gravado. Valores antigos só com
 * data ("2026-12-09", como o deliveredAt) voltam intactos; timestamps
 * completos (createdAt de vendas/despesas, em UTC) são convertidos para
 * o dia local — uma venda das 22h conta no dia 09/12, não no 10/12.
 */
export function dayISO(iso: string): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return dateInSaoPaulo(new Date(iso));
}

export function fmtDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
  return d.toLocaleDateString('pt-BR');
}

export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Data/hora completa para impressão (dd/mm/aaaa, hh:mm). */
export function fmtDateTimeFull(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * Previsão de entrega da OS (data + hora, 09/12):
 * - valores novos "YYYY-MM-DDTHH:mm" (o que o input datetime-local devolve,
 *   já em horário local America/Sao_Paulo — sem converter por toISOString,
 *   que deslocaria o horário) mostram "09/12 às 15:40";
 * - valores antigos só com data ("2026-12-09") continuam mostrando só a
 *   data, como antes. O horário é lido do texto, sem passar por Date, para
 *   nenhum fuso entrar no meio.
 */
export function fmtExpectedDate(iso: string): string {
  if (!iso) return '—';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (m) return `${m[3]}/${m[2]} às ${m[4]}:${m[5]}`;
  return fmtDate(iso);
}

/** Previsão completa para impressão, sempre com ano. */
export function fmtExpectedDateFull(iso: string): string {
  if (!iso) return '—';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]} às ${m[4]}:${m[5]}`;
  return fmtDate(iso);
}

/** "YYYY-MM-DDTHH:mm" local de agora + minutos (botões rápidos da previsão). */
export function quickExpectedDate(minutes: number, from: Date = new Date()): string {
  const d = new Date(from.getTime() + minutes * 60000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Valor para o input datetime-local: data só vira "…T00:00" só na tela. */
export function toDatetimeLocalValue(iso: string): string {
  if (!iso) return '';
  if (iso.includes('T')) return iso.slice(0, 16);
  return `${iso}T00:00`;
}

/**
 * Normaliza a previsão ao guardar: "T00:00" significa "sem hora definida"
 * e volta a ser só a data — assim, mexer só no dia do input não transforma
 * uma previsão só-data em "09/12 às 00:00".
 */
export function normalizeExpectedDate(v: string): string {
  if (!v) return '';
  if (/T00:00(:00)?$/.test(v)) return v.slice(0, 10);
  return v.slice(0, 16);
}

export function renderTemplate(
  template: string,
  vars: { nome: string; aparelho: string; os: string; status: string; valor: string; previsao: string; garantia: string; loja: string; endereco: string; whatsapp: string },
): string {
  return template
    .replaceAll('{nome}', vars.nome)
    .replaceAll('{aparelho}', vars.aparelho)
    .replaceAll('{os}', vars.os)
    .replaceAll('{status}', vars.status)
    .replaceAll('{valor}', vars.valor)
    .replaceAll('{previsao}', vars.previsao)
    .replaceAll('{garantia}', vars.garantia)
    .replaceAll('{loja}', vars.loja)
    .replaceAll('{endereco}', vars.endereco)
    .replaceAll('{whatsapp}', vars.whatsapp);
}

/** "3 meses" / "1 mês" a partir de settings.warrantyMonths (Fase 3, 3c). */
export function warrantyText(months: number): string {
  return `${months} ${months === 1 ? 'mês' : 'meses'}`;
}

/** Categorias do termo de garantia, detectadas das peças/serviços, do
 * serviço executado e do defeito relatado. Cada categoria tem a sua
 * condição de perda especificada no termo que o cliente assina — não é
 * só texto de tela para todo serviço (decisão da loja em 25/12/2026). */
export type WarrantyCategory =
  | 'tela' | 'bateria' | 'conector' | 'placa' | 'camera'
  | 'audio' | 'botoes' | 'software' | 'limpeza' | 'geral';

const WARRANTY_KEYWORDS: [WarrantyCategory, string[]][] = [
  ['tela', ['tela', 'display', 'lcd', 'oled', 'amoled', 'touchscreen', 'touch screen', 'frontal', 'vidro da tela']],
  ['bateria', ['bateria', 'baterias']],
  ['conector', ['conector', 'conector de carga', 'entrada de carga', 'porta de carga', 'flex de carga', 'placa de carga', 'subplaca de carga', 'dock de carga', 'porta usb', 'usb c', 'type c', 'tipo c']],
  ['placa', ['placa mae', 'placa logica', 'mainboard', 'reparo de placa', 'reparo em placa', 'curto na placa', 'reballing', 'solda bga', 'pmic', 'placa']],
  ['camera', ['camera', 'camera frontal', 'camera traseira', 'modulo camera', 'lente da camera', 'vidro da camera']],
  ['audio', ['alto falante', 'altofalante', 'auricular', 'microfone', 'campainha', 'speaker', 'buzzer', 'audio', 'saida de som', 'sem som']],
  ['botoes', ['botao', 'botoes', 'tecla', 'teclas', 'botao power', 'botao volume', 'botao home', 'flex power', 'flex volume', 'biometria', 'sensor digital']],
  ['software', ['formatacao', 'formatar', 'formatado', 'software', 'firmware', 'reinstalacao do sistema', 'atualizacao do sistema', 'reset de fabrica', 'conta google', 'frp', 'desbloqueio de conta', 'limpeza de cache']],
  ['limpeza', ['limpeza interna', 'desoxidacao', 'desoxidar', 'banho quimico', 'oxidacao', 'oxidado', 'oxidada', 'corrosao', 'umidade interna', 'limpeza']],
];

/** Frases que geram categoria errada se lidas palavra a palavra: são
 * apagadas do texto antes da busca (a categoria certa vem da frase
 * maior, ex.: "placa de carga" casa conector antes de apagar "placa"). */
const WARRANTY_PHRASE_GUARDS: [string, string][] = [
  // [frase, substituto que preserva a categoria certa]
  ['placa de carga', 'conector'],
  ['subplaca de carga', 'conector'],
  ['camera frontal', 'camera'],
  ['vidro da camera', 'camera'],
  ['limpeza de cache', 'software'],
  ['sistema de carga', ''],
  ['power bank', ''],
];

function normalizeForWarranty(text: string): string {
  let out = (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [phrase, replacement] of WARRANTY_PHRASE_GUARDS) {
    out = out.split(phrase).join(replacement);
  }
  return ` ${out} `;
}

function categoriesIn(text: string): WarrantyCategory[] {
  const haystack = normalizeForWarranty(text);
  return WARRANTY_KEYWORDS
    .filter(([, words]) => words.some((w) => haystack.includes(` ${w} `)))
    .map(([cat]) => cat);
}

/**
 * Categorias presentes na OS, sem repetir. A fonte confiável é o que foi
 * lançado/feito (peças/serviços e serviço executado); o defeito relatado
 * só entra quando nada foi lançado ainda — cliente pode reclamar da tela
 * e o serviço feito ser troca de bateria, e o termo é o da bateria.
 * Sem categoria reconhecida, cai em 'geral'.
 */
export function warrantyCategories(order: {
  defect?: string;
  serviceDone?: string;
  parts?: { name: string }[];
}): WarrantyCategory[] {
  const done = categoriesIn(
    [order.serviceDone || '', ...(order.parts || []).map((part) => part.name)].join(' \n '),
  );
  if (done.length > 0) return done;
  const reported = categoriesIn(order.defect || '');
  return reported.length > 0 ? reported : ['geral'];
}

/** Condição de perda de garantia de cada categoria, em linguagem direta. */
export const WARRANTY_LOSS_CLAUSES: Record<WarrantyCategory, string> = {
  tela: 'Tela: perde a garantia se trincar ou quebrar, manchar, oxidar ou molhar.',
  bateria: 'Bateria: perde a garantia se molhar ou inchar.',
  conector: 'Conector de carga: perde a garantia se forçar o cabo, entortar ou quebrar o conector, ou se molhar/oxidar.',
  placa: 'Placa: perde a garantia se molhar/oxidar, sofrer queda ou dano físico, ou for mexida por terceiros.',
  camera: 'Câmera: perde a garantia se a lente trincar ou riscar, ou se molhar/oxidar.',
  audio: 'Áudio (alto-falante, auricular ou microfone): perde a garantia se molhar/oxidar, sofrer dano físico ou entupir de sujeira.',
  botoes: 'Botões: perde a garantia se sofrer dano físico, forçar o botão ou molhar/oxidar.',
  software: 'Software/formatação: a garantia é só do serviço feito; perde se o sistema for alterado, atualizado ou mexido por terceiros, e não cobre defeito de peça/hardware nem senha, conta ou dados perdidos.',
  limpeza: 'Limpeza/desoxidação: o serviço não garante peça já oxidada; perde a garantia se o aparelho molhar de novo ou a oxidação voltar.',
  geral: 'Serviço/peça trocada: perde a garantia em caso de dano físico, líquido/oxidação ou mau uso.',
};

/** Regra geral que vale para TODAS as peças e serviços da OS. */
export const WARRANTY_GENERAL_RULE =
  'Em todas as peças e serviços, perde a garantia em caso de queda ou dano físico, líquido ou oxidação, mau uso, ou abertura/reparo do aparelho por terceiros.';

/**
 * Linhas do termo de garantia da OS: prazo, cláusula de perda de cada
 * categoria presente e a regra geral. O cliente assina ciente das
 * condições de perda (ver PrintDoc, folha A4).
 */
export function warrantyTermLines(
  order: { defect?: string; serviceDone?: string; parts?: { name: string }[] },
  months: number,
  until?: string | null,
): string[] {
  const lines = [
    `Garantia de ${warrantyText(months)} a partir da entrega${until ? `, válida até ${until}` : ''}, apenas do que foi consertado ou trocado nesta Ordem de Serviço. Perde a garantia nas condições abaixo:`,
    ...warrantyCategories(order).map((cat) => WARRANTY_LOSS_CLAUSES[cat]),
    WARRANTY_GENERAL_RULE,
  ];
  return lines;
}

export function buildNotificationMessage(
  settings: Settings,
  order: { number: number; deviceBrand: string; deviceModel: string; expectedDate: string; laborCost: number; parts: { price: number; qty: number }[]; discount: number },
  customerName: string,
  status: OrderStatus,
): string {
  const total = orderTotal(order);
  const template = settings.templates[status] || DEFAULT_TEMPLATES[status] || '';
  return renderTemplate(template, {
    nome: customerName,
    aparelho: `${order.deviceBrand} ${order.deviceModel}`.trim(),
    os: `#${order.number}`,
    status,
    valor: brl(Math.max(0, total)),
    previsao: fmtExpectedDate(order.expectedDate),
    garantia: warrantyText(settings.warrantyMonths),
    loja: settings.shopName,
    endereco: settings.address,
    whatsapp: settings.phone,
  });
}

/** OS entregue sem pagamento (Fase 3, item 3b): ao sair de "Pronto" ela
 * some da lista "Cobrar OS" do PDV sem deixar rastro. */
export function isDeliveredUnpaid(order: { status: OrderStatus; paid: boolean }): boolean {
  return order.status === 'Entregue' && !order.paid;
}

/**
 * Texto do aviso de entrega sem pagamento — null quando não há o que
 * avisar (OS paga, ou status diferente de Entregue). Quem chama mostra
 * com confirmPopup e só entrega se o usuário confirmar.
 */
export function deliveredUnpaidWarning(
  order: { number: number; status: OrderStatus; paid: boolean },
  total: number,
): string | null {
  if (!isDeliveredUnpaid(order)) return null;
  return `A OS #${order.number} ainda não foi paga (${brl(total)}). Ao marcar como Entregue ela some da lista "Cobrar OS" do PDV. Confirmar a entrega sem pagamento?`;
}

/**
 * Quem pode editar o diagnóstico (Fase 3, item 3d): só técnico e admin.
 * TRAVA DE INTERFACE: as regras do Firestore permitem escrita de OS
 * para caixa/técnico/admin, então um caixa com acesso ao console ainda
 * conseguiria alterar — a trava vale para o uso normal no app.
 */
export function canEditDiagnosis(role: string): boolean {
  return role !== 'caixa';
}

/**
 * Quem pode ver a senha do aparelho do cliente (Fase 3, item 3f, LGPD):
 * só técnico e admin. Mesma limitação da trava de diagnóstico: é uma
 * trava de interface — o campo continua no documento da OS no Firestore
 * (o técnico precisa dele no outro computador) e a consulta pública
 * /api/status nunca o devolve (ver tests/serverAuth.mjs).
 */
export function canSeeDevicePassword(role: string): boolean {
  return role !== 'caixa';
}

/**
 * CPF/CNPJ opcional do cliente (25/12/2026): sai impresso na OS A4 no
 * campo que já existia em branco; sem CPF, o campo continua em branco
 * para preencher à mão. Nunca vai para a consulta pública nem para o
 * WhatsApp. Guardado formatado; cliente antigo sem o campo continua
 * válido (normalizeDB completa com '').
 */
export function formatCpfCnpj(value: string): string {
  const d = (value || '').replace(/\D/g, '');
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return (value || '').trim();
}

/** Vazio é válido (opcional). Preenchido precisa ser CPF (11 dígitos) ou
 * CNPJ (14) com dígitos verificadores certos. */
export function isValidCpfCnpj(value: string): boolean {
  const d = (value || '').replace(/\D/g, '');
  if (d.length === 0) return true;
  if (/^(\d)\1+$/.test(d)) return false;
  const check = (digits: string, weights: number[]) => {
    const sum = weights.reduce((acc, w, i) => acc + Number(digits[i]) * w, 0);
    const rest = sum % 11;
    return (rest < 2 ? 0 : 11 - rest) === Number(digits[weights.length]);
  };
  if (d.length === 11) {
    return check(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) && check(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  }
  if (d.length === 14) {
    return check(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) && check(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  }
  return false;
}

export function whatsappLink(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, '');
  const num = digits.startsWith('55') ? digits : '55' + digits;
  return `https://wa.me/${num}?text=${encodeURIComponent(message)}`;
}

/**
 * Total da OS = peças/serviços (preço já com mão de obra incluída)
 * − desconto. `laborCost` é LEGADO: OS antigas lançaram mão de obra
 * separada e esse valor continua somando para o total antigo não mudar
 * silenciosamente; OS novas nascem com laborCost 0 e nenhum campo de
 * mão de obra existe mais na tela/impressão.
 */
export function orderTotal(o: { laborCost: number; parts: { price: number; qty: number }[]; discount: number }): number {
  return Math.max(0, o.laborCost + o.parts.reduce((s, p) => s + p.price * p.qty, 0) - o.discount);
}

/** Itens que "Cobrar OS" joga no carrinho do PDV: as peças/serviços da OS
 * (preço já com mão de obra) e, só em OS antiga, o valor de mão de obra
 * já lançado (laborCost legado), para a cobrança fechar no mesmo total
 * da OS. productId null: a baixa de estoque já foi feita na OS. */
export function orderChargeItems(order: {
  id: string; number: number; deviceBrand: string; deviceModel: string;
  laborCost: number; parts: { name: string; price: number; qty: number }[];
}): { productId: null; name: string; price: number; qty: number; orderId: string }[] {
  const items: { productId: null; name: string; price: number; qty: number; orderId: string }[] = [];
  if (order.laborCost > 0) {
    items.push({
      productId: null,
      name: `OS #${order.number} — ${order.deviceBrand} ${order.deviceModel} (serviço)`,
      price: order.laborCost, qty: 1, orderId: order.id,
    });
  }
  for (const part of order.parts) {
    items.push({
      productId: null,
      name: `${part.name} (OS #${order.number})`,
      price: part.price, qty: part.qty, orderId: order.id,
    });
  }
  // OS sem nenhum item (ex.: orçamento ainda não lançado): um item zerado
  // carrega o vínculo para a cobrança fechar e marcar paga/entregue.
  if (items.length === 0) {
    items.push({
      productId: null,
      name: `OS #${order.number} — ${order.deviceBrand} ${order.deviceModel} (serviço)`,
      price: 0, qty: 1, orderId: order.id,
    });
  }
  return items;
}

/** Venda em dinheiro (a única que entra no saldo esperado do caixa). */
export function isCashPayment(paymentMethod: string): boolean {
  return paymentMethod === 'Dinheiro';
}

/** Total das vendas em dinheiro (vão para a gaveta do caixa). */
export function cashSalesTotal(sales: { total: number; paymentMethod: string }[]): number {
  return sales
    .filter((s) => isCashPayment(s.paymentMethod))
    .reduce((s, x) => s + x.total, 0);
}

/** Total das vendas fora do dinheiro (Pix/cartão: não entram na gaveta). */
export function nonCashSalesTotal(sales: { total: number; paymentMethod: string }[]): number {
  return sales
    .filter((s) => !isCashPayment(s.paymentMethod))
    .reduce((s, x) => s + x.total, 0);
}

/**
 * Saldo esperado EM DINHEIRO do caixa (Fase 2, item 2a): o operador conta
 * só o dinheiro da gaveta, então Pix e cartão não entram — antes o
 * `expected` somava TODAS as vendas e o fechamento sempre dava diferença.
 * Fórmula: abertura + vendas em Dinheiro + suprimento − despesas − sangrias.
 */
export function expectedCashBalance(
  openingBalance: number,
  sales: { total: number; paymentMethod: string }[],
  expenses: { amount: number; kind: string }[],
): number {
  let out = openingBalance + cashSalesTotal(sales);
  for (const e of expenses) {
    if (e.kind === 'suprimento') out += e.amount;
    else out -= e.amount; // despesa e sangria tiram dinheiro do caixa
  }
  return out;
}

/** Ids das OS presentes no carrinho, sem repetir, na ordem de entrada. */
export function collectSaleOrderIds(items: { orderId?: string }[]): string[] {
  const ids: string[] = [];
  for (const it of items) {
    if (it.orderId && !ids.includes(it.orderId)) ids.push(it.orderId);
  }
  return ids;
}

/** Ids das OS de uma venda (venda antiga só tem orderId). */
export function saleOrderIds(sale: {
  orderId: string | null;
  orderIds?: string[];
}): string[] {
  if (sale.orderIds && sale.orderIds.length > 0) return [...sale.orderIds];
  return sale.orderId ? [sale.orderId] : [];
}

/** Números das OS de uma venda, para o cupom (o id não é legível). */
export function saleOrderNumbers(
  sale: { orderId: string | null; orderIds?: string[] },
  orders: { id: string; number: number }[],
): number[] {
  const out: number[] = [];
  for (const id of saleOrderIds(sale)) {
    const n = orders.find((o) => o.id === id)?.number;
    if (typeof n === 'number') out.push(n);
  }
  return out;
}

/**
 * Validação do formulário de nova OS, ANTES de qualquer escrita (Fase 2,
 * item 2c): marca/modelo/defeito são validados antes de criar o cliente
 * novo — antes, o cliente era criado primeiro e ficava órfão quando a
 * validação falhava. Ordem das checagens: aparelho → cliente novo →
 * cliente selecionado. Retorna a mensagem de erro ou null quando está ok.
 */
export function validateOrderForm(f: {
  brand: string;
  model: string;
  defect: string;
  customerId: string;
  newName: string;
  newPhone: string;
  newCpf?: string;
}): string | null {
  if (!f.brand.trim() || !f.model.trim() || !f.defect.trim()) {
    return 'Informe marca, modelo e defeito do aparelho.';
  }
  if (f.customerId === '__new__') {
    if (!f.newName.trim() || !f.newPhone.trim()) {
      return 'Informe nome e telefone do cliente.';
    }
    if (!isValidCpfCnpj(f.newCpf || '')) {
      return 'CPF/CNPJ inválido. Confira os números ou deixe em branco.';
    }
  } else if (!f.customerId) {
    return 'Selecione ou cadastre um cliente.';
  }
  return null;
}

export interface CartStockProblem {
  productId: string;
  name: string;
  /** Quantidade disponível no estoque (0 quando o produto não existe mais). */
  available: number;
  /** Quantidade pedida no carrinho. */
  needed: number;
}

/**
 * Checa o estoque de todo o carrinho de uma vez (Fase 2, item 2d): soma as
 * quantidades por produto (o mesmo produto pode aparecer mais de uma vez)
 * e ignora itens sem productId (item avulso e peças de OS, cuja baixa já
 * foi feita quando entraram na OS). Retorna o primeiro problema ou null
 * quando dá para vender.
 */
export function cartStockProblem(
  items: { productId: string | null; name: string; qty: number }[],
  products: { id: string; name: string; stock: number }[],
): CartStockProblem | null {
  const need = new Map<string, number>();
  for (const it of items) {
    if (!it.productId) continue;
    need.set(it.productId, (need.get(it.productId) ?? 0) + it.qty);
  }
  for (const [id, qty] of need) {
    const p = products.find((x) => x.id === id);
    const available = p ? p.stock : 0;
    if (!p || available < qty) {
      return {
        productId: id,
        name: p ? p.name : 'Produto removido do estoque',
        available,
        needed: qty,
      };
    }
  }
  return null;
}

/** Confere o telefone da consulta pública: exige pelo menos 8 dígitos e
 * aceita o número completo ou só os últimos 8. Telefone vazio NUNCA confere
 * (antes, endsWith('') devolvia true e a consulta passava sem telefone). */
export function phoneMatches(customerPhone: string, inputPhone: string): boolean {
  const cust = (customerPhone || '').replace(/\D/g, '');
  const input = (inputPhone || '').replace(/\D/g, '');
  if (!cust || input.length < 8) return false;
  if (cust === input) return true;
  return cust.endsWith(input.slice(-8)) || input.endsWith(cust.slice(-8));
}

/** Dias completos desde uma data ISO (00:00) até hoje. Vale a DATA, não a
 * hora: "2026-12-09T15:40" conta como 09/12 (09/12). Assim o Dashboard
 * ("pronta há mais de 2 dias") trata previsão com hora igual à só-data. */
export function daysSince(iso: string): number {
  if (!iso) return 0;
  const d = new Date(iso.slice(0, 10) + 'T12:00:00');
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  return Math.max(0, Math.floor((now.getTime() - d.getTime()) / 86400000));
}

/** Data final da garantia: meses a somar a partir da entrega (ISO).
 * Aceita deliveredAt antigo só-data ("2026-12-09") e o formato novo;
 * a data de saída é o dia local de Brasília (ver dateInSaoPaulo).
 * Fim de mês não estoura para o mês seguinte: entrega em 31/01 + 3 meses
 * vence em 30/04 (não 01/05), e 30/11 + 3 meses vence no último dia de
 * fevereiro (28 ou 29, conforme o ano). */
export function warrantyEndDate(startISO: string, months: number): string {
  if (!startISO) return '';
  const day = dayISO(startISO);
  const m = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const date = Number(m[3]);
  const target = month + Math.max(0, Math.floor(months) || 0);
  const targetYear = year + Math.floor(target / 12);
  const targetMonth = ((target % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${targetYear}-${p(targetMonth + 1)}-${p(Math.min(date, lastDay))}`;
}

export type WarrantyState = 'valida' | 'vencida' | 'sem-data';

export interface WarrantyStatus {
  /** Data final da garantia (ISO) ou '' sem data de entrega. */
  endDate: string;
  state: WarrantyState;
  /** Dias que faltam para vencer (0 no último dia); null sem data. */
  daysRemaining: number | null;
}

/** Situação da garantia de uma OS entregue em `deliveredAt`.
 * Sem data de entrega registrada não estima prazo: state 'sem-data'. */
export function warrantyStatus(deliveredAt: string, months: number, today: string = todayISO()): WarrantyStatus {
  const endDate = warrantyEndDate(deliveredAt, months);
  if (!endDate) return { endDate: '', state: 'sem-data', daysRemaining: null };
  const end = new Date(endDate + 'T12:00:00').getTime();
  const now = new Date(today.slice(0, 10) + 'T12:00:00').getTime();
  const daysRemaining = Math.round((end - now) / 86400000);
  return { endDate, state: daysRemaining >= 0 ? 'valida' : 'vencida', daysRemaining };
}

export interface WarrantySearchResult<O> {
  order: O;
  customerName: string;
  customerPhone: string;
  status: WarrantyStatus;
}

/** Busca de garantia do balcão: aceita o telefone do cliente (com ou sem
 * formatação, com ou sem DDD — confere pelos últimos 8 dígitos, como a
 * consulta pública) ou o número da OS (com ou sem "#"). Lista TODAS as OS
 * do telefone, da entrega mais recente para a mais antiga. Consulta só
 * interna: lê as OS já carregadas no PDV, nada sai da loja. */
export function searchWarranty<
  O extends { number: number; customerId: string; deliveredAt: string },
>(
  orders: O[],
  customers: { id: string; name: string; phone: string }[],
  query: string,
  warrantyMonths: number,
  today: string = todayISO(),
): WarrantySearchResult<O>[] {
  const q = (query || '').trim();
  const digits = q.replace(/\D/g, '');
  if (!digits) return [];
  const byId = new Map(customers.map((c) => [c.id, c]));
  // Número da OS: só dígitos (com "#" opcional) e curto — telefone tem 8+.
  const osNumber = /^#?\d{1,7}$/.test(q) ? Number(digits) : null;
  return orders
    .filter((o) => {
      if (osNumber !== null && o.number === osNumber) return true;
      if (digits.length < 8) return false;
      const customer = byId.get(o.customerId);
      return !!customer && phoneMatches(customer.phone, digits);
    })
    .sort((a, b) => (b.deliveredAt || '').localeCompare(a.deliveredAt || '') || b.number - a.number)
    .map((order) => {
      const customer = byId.get(order.customerId);
      return {
        order,
        customerName: customer?.name || '—',
        customerPhone: customer?.phone || '',
        status: warrantyStatus(order.deliveredAt, warrantyMonths, today),
      };
    });
}

/** Lucro do mês: vendas + suprimento − despesa − sangria.
 * Suprimento é entrada de dinheiro, não saída (antes era subtraído). */
export function monthProfit(
  salesTotal: number,
  expenses: { amount: number; kind: string }[],
): number {
  let out = 0;
  let inflow = 0;
  for (const e of expenses) {
    if (e.kind === 'suprimento') inflow += e.amount;
    else out += e.amount;
  }
  return salesTotal + inflow - out;
}

/** Defeitos/serviços mais frequentes e lucrativos (topo por receita). */
export function topDefects(
  orders: { defect: string; laborCost: number; parts: { price: number; qty: number }[]; discount: number }[],
): { defect: string; count: number; revenue: number }[] {
  const map = new Map<string, { count: number; revenue: number }>();
  for (const o of orders) {
    const key = (o.defect || 'Sem defeito informado').trim();
    const cur = map.get(key) || { count: 0, revenue: 0 };
    cur.count += 1;
    cur.revenue += orderTotal(o);
    map.set(key, cur);
  }
  return [...map.entries()]
    .map(([defect, v]) => ({ defect, ...v }))
    .sort((a, b) => b.revenue - a.revenue);
}

/** Produtos com maior margem total vendida (margem unitária × qtd. vendida). */
export function topProductsByMargin(
  sales: { items: { productId: string | null; price: number; qty: number }[] }[],
  products: { id: string; name: string; cost: number }[],
): { name: string; qty: number; margin: number }[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const map = new Map<string, { name: string; qty: number; margin: number }>();
  for (const s of sales) {
    for (const it of s.items) {
      if (!it.productId) continue;
      const p = byId.get(it.productId);
      if (!p) continue;
      const cur = map.get(p.id) || { name: p.name, qty: 0, margin: 0 };
      cur.qty += it.qty;
      cur.margin += (it.price - p.cost) * it.qty;
      map.set(p.id, cur);
    }
  }
  return [...map.values()].sort((a, b) => b.margin - a.margin);
}

/** Relatório do dia em CSV (vendas + saídas) para exportar. */
export function dayReportCsv(
  dateISO: string,
  sales: { number: number; total: number; paymentMethod: string; createdAt: string; items: { name: string; qty: number }[] }[],
  expenses: { description: string; amount: number; kind: string; createdAt: string }[],
): string {
  const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [`Relatório do dia;${dateISO}`, '', 'Vendas', 'Venda;Itens;Pagamento;Total'];
  for (const s of sales) {
    lines.push([`#${s.number}`, s.items.map((i) => `${i.qty}x ${i.name}`).join(', '), s.paymentMethod, s.total.toFixed(2).replace('.', ',')].map(esc).join(';'));
  }
  lines.push(`Total de vendas;;;"${sales.reduce((a, s) => a + s.total, 0).toFixed(2).replace('.', ',')}"`);
  lines.push('', 'Saídas', 'Descrição;Tipo;Valor');
  for (const e of expenses) {
    lines.push([e.description, e.kind, e.amount.toFixed(2).replace('.', ',')].map(esc).join(';'));
  }
  return lines.join('\n');
}

export function roleLabel(role: string): string {
  if (role === 'admin') return 'Admin / Dono';
  if (role === 'caixa') return 'Atendente / Caixa';
  return 'Técnico';
}

/** Login padrão de PDV (REMOVIDO na Fase 1 de segurança).
 *
 * A verificação de senha NÃO acontece mais no cliente: o App chama
 * POST /api/login e entra com signInWithCustomToken. Manter qualquer
 * comparação de PIN no cliente seria voltar a expor as credenciais —
 * por isso a função foi apagada em vez de mantida como fallback.
 * O servidor verifica o hash scrypt em `credentials/{userId}` (ou
 * migra o PIN legado em texto puro, uma única vez, no primeiro login).
 * Ver api/login.ts e tests/serverAuth.mjs. */
