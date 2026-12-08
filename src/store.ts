import type { DB, OrderStatus, Settings } from './types';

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
    'Obrigado, {nome}! Seu {aparelho} (OS {os}) foi entregue. A garantia é de 3 meses. Qualquer coisa, chama a gente: {whatsapp} — {loja}',
};

export function defaultSettings(): Settings {
  return {
    shopName: "Kactu's Assistência Técnica",
    address: 'Rua 23, em frente ao Terminal de Ônibus - Senador Canedo',
    phone: '(62) 99128-2841',
    warrantyMonths: 3,
    commissionPercent: 20,
    templates: { ...DEFAULT_TEMPLATES },
  };
}

export function orderCommission(order: { laborCost: number }, commissionPercent: number): number {
  return Math.max(0, (order.laborCost * commissionPercent) / 100);
}

export function seedDB(): DB {
  return {
    users: [
      { id: 'u-admin', name: 'Dono', role: 'admin', pin: '1234' },
      { id: 'u-caixa', name: 'Atendente', role: 'caixa', pin: '1234' },
      { id: 'u-tecnico', name: 'Técnico', role: 'tecnico', pin: '1234' },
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
  };
}

export function loadDB(): DB {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DB;
      if (parsed && parsed.users && parsed.settings) {
        const base = seedDB();
        const merged: DB = { ...base, ...parsed };
        merged.settings = { ...base.settings, ...parsed.settings };
        merged.cashSessions = parsed.cashSessions || [];
        merged.expenses = (parsed.expenses || []).map((e) => ({ ...e, kind: e.kind || 'despesa' }));
        merged.orders = (parsed.orders || []).map((o) => ({ ...o, technicianId: o.technicianId || '' }));
        return merged;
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

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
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

export function renderTemplate(
  template: string,
  vars: { nome: string; aparelho: string; os: string; status: string; valor: string; previsao: string; loja: string; endereco: string; whatsapp: string },
): string {
  return template
    .replaceAll('{nome}', vars.nome)
    .replaceAll('{aparelho}', vars.aparelho)
    .replaceAll('{os}', vars.os)
    .replaceAll('{status}', vars.status)
    .replaceAll('{valor}', vars.valor)
    .replaceAll('{previsao}', vars.previsao)
    .replaceAll('{loja}', vars.loja)
    .replaceAll('{endereco}', vars.endereco)
    .replaceAll('{whatsapp}', vars.whatsapp);
}

export function buildNotificationMessage(
  settings: Settings,
  order: { number: number; deviceBrand: string; deviceModel: string; expectedDate: string; laborCost: number; parts: { price: number; qty: number }[]; discount: number },
  customerName: string,
  status: OrderStatus,
): string {
  const total = order.laborCost + order.parts.reduce((s, p) => s + p.price * p.qty, 0) - order.discount;
  const template = settings.templates[status] || DEFAULT_TEMPLATES[status] || '';
  return renderTemplate(template, {
    nome: customerName,
    aparelho: `${order.deviceBrand} ${order.deviceModel}`.trim(),
    os: `#${order.number}`,
    status,
    valor: brl(Math.max(0, total)),
    previsao: fmtDate(order.expectedDate),
    loja: settings.shopName,
    endereco: settings.address,
    whatsapp: settings.phone,
  });
}

export function whatsappLink(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, '');
  const num = digits.startsWith('55') ? digits : '55' + digits;
  return `https://wa.me/${num}?text=${encodeURIComponent(message)}`;
}

export function orderTotal(o: { laborCost: number; parts: { price: number; qty: number }[]; discount: number }): number {
  return Math.max(0, o.laborCost + o.parts.reduce((s, p) => s + p.price * p.qty, 0) - o.discount);
}

export function roleLabel(role: string): string {
  if (role === 'admin') return 'Admin / Dono';
  if (role === 'caixa') return 'Atendente / Caixa';
  return 'Técnico';
}
