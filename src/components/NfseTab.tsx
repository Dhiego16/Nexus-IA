import { useEffect, useMemo, useState } from 'react';
import type { DB, User } from '../types';
import { brl, formatCpfCnpj, orderTotal } from '../store';
import { alertPopup, confirmPopup } from '../popupQueue';
import NfsePanel from './NfsePanel';
import { SkeletonLista } from './Skeleton';
import {
  nfseCompetence,
  nfseDiscardDraft,
  nfseDraftDiscarded,
  nfseDraftError,
  nfseDraftFromOrder,
  nfseDuplicateSuspects,
  nfseEmit,
  nfseEligibleAuto,
  nfseEligibleManual,
  nfseRecentShofClosed,
  nfseInvoiceFor,
  nfseList,
  NFSE_PROVA_RETENCAO_TOMADOR,
  nfseOperationalInvoices,
  nfseMonthCsv,
  nfseMonthXmls,
  nfseQueueNav,
  nfseSaveDraft,
  nfseTotals,
  nfseSyncCancellations,
  normalizeFiscalConfig,
  zipStore,
  type NfseInvoice,
  type NfseServerState,
} from '../nfse';

type Filter = 'pendentes' | 'autorizadas' | 'rejeitadas' | 'canceladas' | 'duplicadas' | 'sem-nota' | 'todas';

/**
 * Aba Notas fiscais (31/12/2026): operação diária da NFS-e.
 * Semiautomático: OS entregue e paga no cartão a partir da ativação
 * gera rascunho sozinha e cai em "Aguardando confirmação" (dinheiro/
 * Pix só manual em "OS sem nota"); emitir é
 * sempre toque humano, conferindo no painel da OS. Configuração
 * fiscal continua em Dados da loja.
 */
export default function NfseTab({ db, user, onInvoicesChanged }: {
  db: DB;
  user: User;
  /** Mantém o selo de pendentes do menu em dia após emitir. */
  onInvoicesChanged?: (invoices: NfseInvoice[]) => void;
}) {
  const cfg = normalizeFiscalConfig(db.settings.fiscal);
  const [state, setState] = useState<NfseServerState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  // Trava anti-martelo das provas (02/01/2027): depois de um toque,
  // o botão descansa 90s — a Sefin de homologação derrubava a
  // conexão e cada toque consumia prova nova.
  const [provasDescansoAte, setProvasDescansoAte] = useState(0);
  const [filter, setFilter] = useState<Filter>('pendentes');
  const [search, setSearch] = useState('');
  const [env, setEnv] = useState<'producao' | 'homologacao'>(cfg.environment);
  const [openOrderId, setOpenOrderId] = useState<string | null>(null);
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [lastEmitted, setLastEmitted] = useState<{ orderNumber: number; nfseNumber: string; total: number; environment: string } | null>(null);

  const invoices = useMemo(() => state?.invoices || [], [state]);
  const orderById = useMemo(() => new Map(db.orders.map((o) => [o.id, o])), [db.orders]);
  const customerById = useMemo(() => new Map(db.customers.map((c) => [c.id, c])), [db.customers]);

  async function reload() {
    try {
      const next = await nfseList();
      setState(next);
      onInvoicesChanged?.(next.invoices);
      setError('');
      return next.invoices;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não consegui carregar as notas.');
      return invoices;
    }
  }

  useEffect(() => { void reload(); }, []);

  // Rascunho automático das OS elegíveis sem nota (idempotente no
  // servidor: reabrir/sincronizar não duplica).
  useEffect(() => {
    if (!state || !cfg.enabled) return;
    const elegiveis = db.orders
      .filter((o) => nfseEligibleAuto(o) && !nfseInvoiceFor(invoices, o.id, cfg.environment)
        && !nfseDraftDiscarded(invoices, o.id, cfg.environment))
      .slice(0, 20);
    if (!elegiveis.length) return;
    let cancelled = false;
    (async () => {
      for (const order of elegiveis) {
        try {
          await nfseSaveDraft(order.id, nfseDraftFromOrder(order, customerById.get(order.customerId), db.products));
        } catch { /* fica na lista "sem nota" para gerar manual */ }
      }
      if (!cancelled) await reload();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state === null]);

  if (user.role === 'tecnico') return <div className="panel"><p>Nota fiscal é do dono/atendente.</p></div>;

  const envInvoices = nfseOperationalInvoices(invoices).filter((i) => i.environment === env);
  const pendentes = envInvoices.filter((i) => ['rascunho', 'enviando'].includes(i.status));
  const rejeitadas = envInvoices.filter((i) => i.status === 'rejeitada');
  const autorizadas = envInvoices.filter((i) => i.status === 'autorizada');
  const duplicadas = nfseDuplicateSuspects(envInvoices);
  const autorizadasMes = envInvoices.filter(
    (i) => i.status === 'autorizada' && nfseCompetence(i) === month,
  );
  const totalMes = autorizadasMes.reduce((sum, i) => sum + Math.max(0, i.serviceAmount - i.discount), 0);
  const hoje = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const totaisHoje = nfseTotals(envInvoices, hoje);
  const totaisMes = nfseTotals(envInvoices, month);
  const semNota = db.orders
    .filter((o) => nfseEligibleManual(o) && !nfseInvoiceFor(invoices, o.id, env))
    .sort((a, b) => (b.deliveredAt || b.statusChangedAt || b.createdAt || '')
      .localeCompare(a.deliveredAt || a.statusChangedAt || a.createdAt || '')
      || b.number - a.number);

  const q = search.trim().toLowerCase();
  const matchInvoice = (i: NfseInvoice) => {
    if (!q) return true;
    const order = orderById.get(i.orderId);
    return [String(order?.number || ''), i.takerName, i.takerDoc, i.nfseNumber, i.accessKey, i.description]
      .join(' ').toLowerCase().includes(q);
  };
  const visibleInvoices = envInvoices.filter((i) => {
    if (filter === 'pendentes') return ['rascunho', 'enviando'].includes(i.status);
    if (filter === 'autorizadas') return i.status === 'autorizada';
    if (filter === 'rejeitadas') return i.status === 'rejeitada';
    if (filter === 'canceladas') return i.status === 'cancelada';
    if (filter === 'duplicadas') return duplicadas.has(i.id);
    return filter === 'todas';
  }).filter(matchInvoice);
  const visibleSemNota = semNota.filter((o) => !q
    || `${o.number} ${customerById.get(o.customerId)?.name || ''}`.toLowerCase().includes(q));

  // Fila de trabalho: aguardando confirmação + rejeitadas para
  // corrigir, na ordem exibida. Emitir uma abre a próxima sozinha.
  const fila = envInvoices.filter((i) => ['rascunho', 'enviando', 'rejeitada'].includes(i.status));
  const filaOrderIds = fila.map((i) => i.orderId);

  function abrirNaFila(orderId: string | null) {
    if (!orderId) { setOpenOrderId(null); return; }
    const target = fila.find((i) => i.orderId === orderId);
    if (target) setFilter(target.status === 'rejeitada' ? 'rejeitadas' : 'pendentes');
    setOpenOrderId(orderId);
    requestAnimationFrame(() => {
      document.getElementById(`nfse-os-${orderId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  async function avancarAposEmitir(invoice: NfseInvoice) {
    const nav = nfseQueueNav(filaOrderIds, invoice.orderId);
    setLastEmitted({
      orderNumber: orderById.get(invoice.orderId)?.number ?? 0,
      nfseNumber: invoice.nfseNumber,
      total: Math.max(0, invoice.serviceAmount - invoice.discount),
      environment: invoice.environment,
    });
    const fresh = await reload();
    const freshFila = nfseOperationalInvoices(fresh)
      .filter((i) => i.environment === env && ['rascunho', 'enviando', 'rejeitada'].includes(i.status));
    const next = freshFila.find((i) => i.orderId === nav.nextOrderId) || freshFila[0];
    if (next) {
      setFilter(next.status === 'rejeitada' ? 'rejeitadas' : 'pendentes');
      setOpenOrderId(next.orderId);
      requestAnimationFrame(() => {
        document.getElementById(`nfse-os-${next.orderId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else {
      // Acabou a fila: volta para a lista atualizada, sem ficar
      // parado na nota que já foi lançada.
      setOpenOrderId(null);
      setFilter('pendentes');
    }
  }

  async function atualizarAposTentativa(invoice: NfseInvoice) {
    await reload();
    if (invoice.status === 'descartado') {
      setOpenOrderId(null);
      setFilter('pendentes');
    } else if (invoice.status === 'rejeitada') {
      setFilter('rejeitadas');
      setOpenOrderId(invoice.orderId);
    } else if (invoice.status === 'rascunho' || invoice.status === 'enviando') {
      setFilter('pendentes');
      setOpenOrderId(invoice.orderId);
    }
  }

  async function conferirCancelamentos() {
    setBusy('sync-cancel');
    setError('');
    try {
      const result = await nfseSyncCancellations();
      await reload();
      if (result.updated.length) setFilter('canceladas');
      void alertPopup(result.updated.length
        ? `Cancelamentos conferidos no sistema nacional: ${result.updated.length} nota(s) atualizada(s) para cancelada (${result.updated.map((i) => `nº ${i.nfseNumber || '?'}`).join(', ')}). A OS volta a poder emitir nova nota.`
        : `Cancelamentos conferidos no sistema nacional: nenhuma nota nova cancelada (${result.checked} autorizada(s) conferida(s)${result.failed ? `, ${result.failed} sem resposta da Sefin` : ''}).`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não consegui conferir os cancelamentos.');
    } finally {
      setBusy('');
    }
  }

  async function gerarRascunho(orderId: string) {
    const order = orderById.get(orderId);
    if (!order) return;
    setBusy(orderId);
    try {
      await nfseSaveDraft(orderId, nfseDraftFromOrder(order, customerById.get(order.customerId), db.products));
      await reload();
      setFilter('pendentes');
      setOpenOrderId(orderId);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não consegui gerar o rascunho.');
    } finally {
      setBusy('');
    }
  }

  async function descartarRascunho(invoice: NfseInvoice) {
    const order = orderById.get(invoice.orderId);
    const ok = await confirmPopup(
      `Descartar o rascunho da OS #${order?.number ?? '—'}? Ele sai de "Aguardando confirmação" e a OS volta para "OS sem nota". Nada foi emitido, então não tem efeito fiscal. Se precisar depois, é só gerar o rascunho de novo em "OS sem nota".`,
      'Descartar rascunho',
    );
    if (!ok) return;
    setBusy(`discard-${invoice.id}`);
    setError('');
    try {
      await nfseDiscardDraft(invoice.id);
      if (openOrderId === invoice.orderId) setOpenOrderId(null);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não consegui descartar o rascunho.');
      await reload().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  function baixar(nome: string, blob: Blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nome;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function exportarXmls() {
    setBusy('xmls');
    try {
      const files = await nfseMonthXmls(month);
      if (!files.length) { setError(`Nenhum XML autorizado em ${month}.`); return; }
      baixar(`nfse-xmls-${month}.zip`, zipStore(files.map((f) => ({ filename: f.filename, content: f.xml }))));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao exportar XMLs.');
    } finally {
      setBusy('');
    }
  }

  const producaoPausada = cfg.environment !== 'producao' || !cfg.productionUnlocked;

  async function emitirProvas() {
    if (cfg.environment !== 'homologacao') {
      setError('As provas só saem com o ambiente em homologação.');
      return;
    }
    // E0237: com retenção, o endereço nacional do tomador é
    // obrigatório. A prova com retenção usa endereço completo de
    // teste (homologação, sem validade fiscal); a sem retenção vai
    // sem endereço, como na nota manual sem retenção.
    // E0244 (02/01/2027): tomador da prova com retenção é CNPJ
    // real com município batendo no cadastro (ver src/nfse.ts).
    const enderecoProva = NFSE_PROVA_RETENCAO_TOMADOR;
    type Prova = { orderId: string; retention: number };
    let provas: Prova[];
    // Prova presa em "enviando" (Sefin sem resposta): o botão
    // consulta/reusa a MESMA DPS dessas OS, nunca consome OS nova
    // nem duplica prova (02/01/2027, OS 10533/10534).
    // Trava (02/01/2027): relê a lista fresca antes de decidir e,
    // havendo QUALQUER prova presa, NUNCA consome OS nova. Reusa no
    // máximo duas presas (a mais antiga sem retenção e a mais antiga
    // com retenção), sem martelar a Sefin com todas de uma vez.
    const frescas = await reload();
    const todasPresas = frescas.filter((i) => i.environment === 'homologacao'
      && i.status === 'enviando' && orderById.has(i.orderId));
    const presas = [1, 2]
      .map((r) => todasPresas.find((i) => (i.issRetention === 2 ? 2 : 1) === r))
      .filter(Boolean) as typeof todasPresas;
    // Prova sem retenção já autorizada + com retenção rejeitada
    // (E0244, OS 10533): reemite só a rejeitada, mesma OS, sem
    // tocar na autorizada nem nas presas antigas.
    const rejeitadaRetencao = frescas.find((i) => i.environment === 'homologacao'
      && i.status === 'rejeitada' && i.issRetention === 2 && orderById.has(i.orderId));
    const semRetencaoOk = frescas.some((i) => i.environment === 'homologacao'
      && i.status === 'autorizada' && i.issRetention === 1);
    if (rejeitadaRetencao && semRetencaoOk) {
      provas = [{ orderId: rejeitadaRetencao.orderId, retention: 2 }];
    } else if (todasPresas.length) {
      provas = presas.map((i) => ({ orderId: i.orderId, retention: i.issRetention === 2 ? 2 : 1 }));
    } else {
      const candidatos = semNota
        .filter((o) => (customerById.get(o.customerId)?.cpf || '').replace(/\D/g, '').length >= 11)
        .slice(0, 2);
      if (candidatos.length < 2) {
        setError('Preciso de duas OS prontas/pagas sem nota de homologação, com CPF/CNPJ do cliente, para as provas.');
        return;
      }
      provas = candidatos.map((o, idx) => ({ orderId: o.id, retention: idx === 1 ? 2 : 1 }));
    }
    const ok = await confirmPopup(
      provas.length === 1 && rejeitadaRetencao && semRetencaoOk
        ? 'Reemitir só a prova de homologação COM retenção que foi rejeitada (E0244), agora com tomador CNPJ e município batendo no cadastro? A prova sem retenção já autorizada não é tocada.'
        : presas.length
        ? `Consultar/reenviar a mesma DPS de ${presas.length} prova(s) presa(s) (de ${todasPresas.length} aguardando; nenhuma OS nova será consumida) em "enviando" (sem duplicar)?`
        : provas.length === 1
        ? 'Reemitir a prova de homologação COM retenção do ISS pelo tomador (sem validade fiscal), agora com o endereço completo do cliente que o sistema nacional exige?'
        : 'Emitir duas notas de PROVA em homologação (sem validade fiscal), uma sem retenção e uma com retenção do ISS pelo tomador, para conferir o DANFSe?',
      'Emitir provas',
    );
    if (!ok) return;
    setBusy('provas');
    setProvasDescansoAte(Date.now() + 90_000);
    setError('');
    try {
      const resultados: string[] = [];
      for (const prova of provas) {
        const order = orderById.get(prova.orderId);
        if (!order) continue;
        const base = nfseDraftFromOrder(order, customerById.get(order.customerId), db.products);
        const draft = {
          ...base,
          ...(prova.retention === 2
            ? { ...enderecoProva }
            : { takerAddress: '', takerDistrict: '', takerCep: '' }),
          issRetention: prova.retention,
          serviceAmount: base.serviceAmount > 0 ? base.serviceAmount : 300,
          discount: 0,
          description: `PROVA DE HOMOLOGAÇÃO ${prova.retention === 2 ? 'COM' : 'SEM'} RETENÇÃO — ${base.description}`.slice(0, 2000),
        };
        const draftError = nfseDraftError(draft);
        if (draftError) throw new Error(`OS #${order.number}: ${draftError}`);
        const invoice = await nfseEmit(order.id, draft);
        resultados.push(`OS #${order.number}: ${invoice.status}${invoice.nfseNumber ? ` nº ${invoice.nfseNumber}` : ''}${invoice.rejection ? ` (${invoice.rejection})` : ''}`);
      }
      setEnv('homologacao');
      setFilter('autorizadas');
      await reload();
      void alertPopup(`Provas de homologação: ${resultados.join('; ')}. Abra cada nota e confira o DANFSe A4.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Falha ao emitir as provas de homologação.');
      await reload().catch(() => undefined);
    } finally {
      setBusy('');
    }
  }

  const statusLabel = (i: NfseInvoice) => (
    i.status === 'rascunho' ? 'Aguardando confirmação'
      : i.status === 'enviando' ? 'Enviando/consultar'
        : i.status
  );

  return (
    <div className="nfse-tab">
      <div className="panel">
        <h2>Notas fiscais</h2>
        <p className="muted small">O XML é o arquivo fiscal para baixar/enviar ao contador (não se imprime). Para imprimir ou salvar em PDF, abra a nota e use o DANFSe A4, no padrão nacional.</p>
        <p className="muted small">
          OS entregue e paga no cartão gera o rascunho sozinha e cai aqui aguardando confirmação — nada emite sem você conferir e tocar em emitir. Paga em dinheiro ou Pix não gera sozinha: fica em “OS sem nota” para gerar manual quando quiser.
          Configuração fiscal em Avisos → Dados da loja → Nota fiscal de serviço.
        </p>
        {producaoPausada && (
          <div className="empty">
            <strong>Produção pausada para conferência.</strong> Emissão só em homologação
            (teste, sem validade fiscal), até você aprovar a prova do DANFSe.
            {user.role === 'admin' && cfg.environment === 'homologacao' && (
              <div className="actions" style={{ justifyContent: 'center' }}>
                <button className="btn" disabled={busy === 'provas' || Date.now() < provasDescansoAte} onClick={() => void emitirProvas()}>
                  {busy === 'provas' ? 'Emitindo provas…' : Date.now() < provasDescansoAte ? 'Provas descansando (90s)…' : 'Emitir provas de homologação (sem e com retenção)'}
                </button>
              </div>
            )}
          </div>
        )}
        {!cfg.enabled && <div className="empty">Emissão de NFS-e desligada na configuração (só o Dono liga em Dados da loja).</div>}
        {new Date().toISOString().slice(0, 7) >= '2027-01' && new Date().toISOString().slice(0, 7) <= '2027-02' && (
          <div className="empty">
            Mudança de 2027 chegando: a partir de 01/03/2027 a nota do Simples destaca IBS/CBS.
            Confira os códigos em Dados da loja → Nota fiscal de serviço (sugestão: CST 000,
            cClassTrib 000001, cIndOp 050101, NBS 120017000), ligue o IBS/CBS em modo manual
            com ambiente em homologação, emita uma nota de teste e depois volte para automático/produção.
          </div>
        )}
        {state && state.missing.length > 0 && (
          <div className="empty">Ainda não dá para emitir. Falta: {state.missing.join('; ')}.</div>
        )}
        <div className="grid-3">
          <div className="field"><label>Aguardando confirmação</label><strong>{pendentes.length}</strong></div>
          <div className="field"><label>Autorizadas no mês</label><strong>{autorizadasMes.length} • {brl(totalMes)}</strong></div>
          <div className="field"><label>Rejeitadas</label><strong>{rejeitadas.length}</strong></div>
        </div>
        <div className="grid-2">
          <div className="field">
            <label>Hoje ({env === 'producao' ? 'produção' : 'homologação/teste'})</label>
            <strong>{totaisHoje.lancadas} lançada(s) • {brl(totaisHoje.valorLancado)} no total</strong>
            <div className="muted small">
              {totaisHoje.autorizadas} autorizada(s) • {brl(totaisHoje.valorAutorizado)} autorizado
              {' '}• {totaisHoje.canceladas} cancelada(s) • {brl(totaisHoje.valorCancelado)} cancelado
              {' '}• {totaisHoje.rejeitadasPendentes} rejeitada(s)/pendente(s)
            </div>
          </div>
          <div className="field">
            <label>Mês {month} ({env === 'producao' ? 'produção' : 'homologação/teste'})</label>
            <strong>{totaisMes.lancadas} lançada(s) • {brl(totaisMes.valorLancado)} no total</strong>
            <div className="muted small">
              {totaisMes.autorizadas} autorizada(s) • {brl(totaisMes.valorAutorizado)} autorizado
              {' '}• {totaisMes.canceladas} cancelada(s) • {brl(totaisMes.valorCancelado)} cancelado
              {' '}• {totaisMes.rejeitadasPendentes} rejeitada(s)/pendente(s)
            </div>
          </div>
        </div>
        <div className="empty">
          <strong>Conferência de duplicadas:</strong> {autorizadas.length} nota(s) autorizada(s) cruzada(s) por OS, DPS, chave, número e cliente+valor+data do serviço
          {duplicadas.size === 0
            ? ' — nenhuma possível duplicada encontrada.'
            : ` — ${duplicadas.size} nota(s) para conferir no filtro “Possível duplicada”. Nada é cancelado automaticamente; duplicada real só cancela com sua confirmação.`}
          {' '}Cancelamento feito só no portal entra pelo botão “Conferir cancelamentos no sistema nacional”.
        </div>
        <div className="grid-3">
          <div className="field"><label>Ambiente</label>
            <select value={env} onChange={(e) => setEnv(e.target.value as 'producao' | 'homologacao')}>
              <option value="producao">Produção</option>
              <option value="homologacao">Homologação (teste)</option>
            </select>
          </div>
          <div className="field"><label>Buscar OS, cliente, número ou chave</label>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar…" />
          </div>
          {user.role === 'admin' && (
            <div className="field"><label>Mês para exportar (contador)</label>
              <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            </div>
          )}
        </div>
        <div className="actions">
          {([
            ['pendentes', `Aguardando confirmação (${pendentes.length})`],
            ['autorizadas', 'Autorizadas'],
            ['rejeitadas', `Rejeitadas (${rejeitadas.length})`],
            ['canceladas', 'Canceladas'],
            ['duplicadas', `Possível duplicada (${duplicadas.size})`],
            ['sem-nota', `OS sem nota (${semNota.length})`],
            ['todas', 'Todas'],
          ] as [Filter, string][]).map(([id, label]) => (
            <button key={id} className={filter === id ? 'btn' : 'btn secondary'} onClick={() => setFilter(id)}>{label}</button>
          ))}
          {user.role === 'admin' && (
            <>
              <button className="btn secondary" onClick={() => baixar(
                `nfse-lista-${month}.csv`,
                new Blob([nfseMonthCsv(invoices, db.orders, month)], { type: 'text/csv' }),
              )}>Exportar lista do mês</button>
              <button className="btn secondary" disabled={busy === 'xmls'} onClick={() => void exportarXmls()}>
                {busy === 'xmls' ? 'Exportando…' : 'Baixar XMLs do mês'}
              </button>
            </>
          )}
          {user.role === 'admin' && (
            <button className="btn secondary" disabled={busy === 'sync-cancel'} onClick={() => void conferirCancelamentos()}>
              {busy === 'sync-cancel' ? 'Conferindo cancelamentos…' : 'Conferir cancelamentos no sistema nacional'}
            </button>
          )}
          <button className="btn secondary" onClick={() => void reload()}>Atualizar</button>
        </div>
        {lastEmitted && (
          <div className="empty">
            <strong>NFS-e{lastEmitted.nfseNumber ? ` nº ${lastEmitted.nfseNumber}` : ''} autorizada</strong>
            {lastEmitted.orderNumber ? <> da OS #{lastEmitted.orderNumber}</> : null}
            {' '}• {brl(lastEmitted.total)}
            {lastEmitted.environment === 'homologacao' ? ' • homologação (teste, sem validade fiscal)' : ''}
            {fila.length > 0
              ? <> • próxima pendente já aberta abaixo ({fila.length} na fila).</>
              : <> • fila zerada, nenhuma nota aguardando confirmação.</>}
          </div>
        )}
        {error && <p className="error">{error}</p>}
        {!state && !error && <SkeletonLista linhas={4} />}
      </div>

      {filter !== 'sem-nota' && visibleInvoices.map((i) => {
        const order = orderById.get(i.orderId);
        return (
          <div className="panel nfse-card" key={i.id} id={`nfse-os-${i.orderId}`} style={{ marginTop: 12 }}>
            <p className="small" style={{ margin: 0 }}>
              <strong>OS #{order?.number ?? '—'}</strong> • {i.takerName || 'Cliente não identificado'}
              {i.takerDoc && <> • {formatCpfCnpj(i.takerDoc)}</>}
              {' '}• {brl(Math.max(0, i.serviceAmount - i.discount))}
              {i.partsAmount > 0 && <> (peças fora: {brl(i.partsAmount)})</>}
              {i.discount > 0 && <> • desconto {brl(i.discount)}</>}
              <br />
              <strong>{statusLabel(i)}</strong>
              {i.nfseNumber && <> • NFS-e nº {i.nfseNumber}</>}
              {' '}• competência {nfseCompetence(i) || '—'}
              {i.accessKey && <><br />Chave: <span className="nfse-key">{i.accessKey}</span></>}
              <br />{i.description}
              {i.rejection && i.status !== 'autorizada' && <><br />{i.rejection}</>}
              {i.status === 'cancelada' && i.cancelReason && <><br />Cancelamento: {i.cancelReason}</>}
              {duplicadas.has(i.id) && <><br /><strong>Possível duplicada:</strong> {duplicadas.get(i.id)?.join('; ')}. Confira antes de cancelar qualquer uma.</>}
            </p>
            <div className="actions">
              <button className="btn secondary" onClick={() => setOpenOrderId(openOrderId === i.orderId ? null : i.orderId)}>
                {openOrderId === i.orderId ? 'Fechar' : i.status === 'rascunho' || i.status === 'rejeitada' ? 'Conferir e emitir' : 'Abrir nota'}
              </button>
              {i.status === 'rascunho' && (
                <button className="btn secondary" disabled={busy === `discard-${i.id}`}
                  onClick={() => void descartarRascunho(i)}>
                  {busy === `discard-${i.id}` ? 'Descartando…' : 'Descartar rascunho'}
                </button>
              )}
              {openOrderId === i.orderId && ['rascunho', 'enviando', 'rejeitada'].includes(i.status) && (() => {
                const nav = nfseQueueNav(filaOrderIds, i.orderId);
                return (
                  <>
                    <span className="muted small">Pendente {nav.position} de {nav.total} na fila</span>
                    <button className="btn secondary" disabled={!nav.previousOrderId}
                      onClick={() => abrirNaFila(nav.previousOrderId)}>Anterior pendente</button>
                    <button className="btn secondary" disabled={!nav.nextOrderId}
                      onClick={() => abrirNaFila(nav.nextOrderId)}>Próxima pendente</button>
                  </>
                );
              })()}
            </div>
            {openOrderId === i.orderId && order && (
              <NfsePanel db={db} order={order} user={user} onEmitted={(invoice) => void avancarAposEmitir(invoice)} onChanged={(invoice) => void atualizarAposTentativa(invoice)} />
            )}
          </div>
        );
      })}
      {filter !== 'sem-nota' && state && visibleInvoices.length === 0 && (
        <div className="panel" style={{ marginTop: 12 }}><p className="muted">Nenhuma nota aqui neste filtro/ambiente.</p></div>
      )}

      {filter === 'sem-nota' && visibleSemNota.map((o) => (
        <div className="panel nfse-card" key={o.id} style={{ marginTop: 12 }}>
          <p className="small" style={{ margin: 0 }}>
            <strong>OS #{o.number}</strong> • {customerById.get(o.customerId)?.name || 'Cliente'}
            {' '}• {o.status} • {o.paid ? 'paga' : 'não paga'} • {brl(orderTotal(o))}
            {(o.deliveredAt || o.statusChangedAt) && <> • fechada em {(o.deliveredAt || o.statusChangedAt || '').slice(0, 10).split('-').reverse().join('/')}</>}
            {nfseRecentShofClosed(o)
              ? <> • <strong>fechada recente do SHOficina — aguardando nota</strong></>
              : o.legacyId && <> • histórica/SHOficina (só manual)</>}
          </p>
          <div className="actions">
            <button className="btn secondary" disabled={busy === o.id || env !== cfg.environment}
              onClick={() => void gerarRascunho(o.id)}>
              {busy === o.id ? 'Gerando…' : 'Gerar rascunho'}
            </button>
            {env !== cfg.environment && <span className="muted small">Rascunho nasce no ambiente configurado ({cfg.environment}).</span>}
          </div>
        </div>
      ))}
      {filter === 'sem-nota' && visibleSemNota.length === 0 && (
        <div className="panel" style={{ marginTop: 12 }}><p className="muted">Nenhuma OS pronta/paga sem nota neste ambiente.</p></div>
      )}
    </div>
  );
}
