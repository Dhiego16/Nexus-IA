import { useEffect, useState } from 'react';
import type { DB, ServiceOrder, User } from '../types';
import { brl } from '../store';
import { alertPopup, confirmPopup } from '../popupQueue';
import {
  fiscalConfigMissing,
  nfseCancel,
  nfseDiscardDraft,
  nfseDownloadXml,
  nfseCompetenceWarning,
  nfseDraftError,
  nfseDraftFromOrder,
  nfseToday,
  nfseEmit,
  nfseOrderState,
  nfseSaveDraft,
  normalizeFiscalConfig,
  printDanfse,
  downloadDanfsePdf,
  type NfseDraftInput,
  type NfseInvoice,
  type NfseServerState,
} from '../nfse';

/**
 * Nota fiscal de serviço da OS (31/12/2026): prévia editável, rascunho,
 * emissão com confirmação, XML/DANFSe, cancelamento com motivo.
 * Peça do estoque fica fora da nota de serviço; envio ao cliente só
 * com OK explícito (link do WhatsApp com texto pronto, sem anexo
 * automático — XML/PDF baixam aqui para anexar).
 */
export default function NfsePanel({ db, order, user, onEmitted, onChanged }: {
  db: DB;
  order: ServiceOrder;
  user: User;
  /** Na aba Notas fiscais: autorizou, avança para a próxima pendente. */
  onEmitted?: (invoice: NfseInvoice) => void;
  /** Rejeitada/enviando/rascunho: aba recarrega contadores e filtro. */
  onChanged?: (invoice: NfseInvoice) => void;
}) {
  const cfg = normalizeFiscalConfig(db.settings.fiscal);
  const customer = db.customers.find((c) => c.id === order.customerId);
  const initial = nfseDraftFromOrder(order, customer, db.products);
  const [draft, setDraft] = useState<NfseDraftInput>(initial);
  const [state, setState] = useState<NfseServerState | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [cancelCode, setCancelCode] = useState(1);
  const [cancelReason, setCancelReason] = useState('');

  const envInvoices = (state?.invoices || []).filter((i) => i.environment === cfg.environment);
  const invoice: NfseInvoice | undefined = envInvoices.find((i) => i.status === 'autorizada')
    || envInvoices.find((i) => i.status === 'enviando')
    || envInvoices.find((i) => i.status === 'rejeitada')
    || envInvoices.find((i) => i.status === 'rascunho')
    || envInvoices[0];
  const missingLocal = fiscalConfigMissing(db.settings);
  const missing = state ? state.missing : missingLocal;
  const locked = invoice?.status === 'autorizada' || invoice?.status === 'enviando';

  async function reload() {
    try {
      const next = await nfseOrderState(order.id);
      setState(next);
      const rows = next.invoices.filter((i) => i.environment === cfg.environment);
      const live = rows.find((i) => i.status === 'autorizada')
        || rows.find((i) => i.status === 'enviando')
        || rows.find((i) => i.status === 'rejeitada')
        || rows.find((i) => i.status === 'rascunho');
      if (live && (live.status === 'rascunho' || live.status === 'rejeitada' || live.status === 'enviando')) {
        setDraft({
          takerName: live.takerName,
          takerDoc: live.takerDoc,
          takerPhone: live.takerPhone || '',
          takerEmail: live.takerEmail || '',
          takerAddress: live.takerAddress || '',
          takerDistrict: live.takerDistrict || '',
          takerCep: live.takerCep || '',
          takerCityCode: live.takerCityCode || '5220454',
          issRetention: live.issRetention === 2 ? 2 : 1,
          competenceDate: live.competenceDate || initial.competenceDate,
          description: live.description,
          serviceAmount: live.serviceAmount,
          partsAmount: live.partsAmount,
          discount: live.discount,
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não consegui consultar as notas desta OS.');
    }
  }

  useEffect(() => {
    if (cfg.enabled && user.role !== 'tecnico') void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id, cfg.enabled]);

  if (!cfg.enabled || user.role === 'tecnico') return null;

  async function run(label: string, fn: () => Promise<NfseInvoice>) {
    setBusy(label);
    setError('');
    try {
      const result = await fn();
      await reload();
      if (result.status === 'autorizada' && label === 'emit' && onEmitted) {
        // A aba mostra a confirmação e abre a próxima pendente;
        // popup aqui travaria o fluxo de lançar uma atrás da outra.
        onEmitted(result);
      } else if (result.status === 'autorizada') {
        void alertPopup(`NFS-e autorizada${result.nfseNumber ? ` nº ${result.nfseNumber}` : ''}${result.environment === 'homologacao' ? ' em homologação (teste, sem validade fiscal)' : ''}.`);
      } else if (result.status === 'rejeitada') {
        setError(`Nota rejeitada: ${result.rejection || 'sem detalhe da Sefin.'} O rascunho ficou guardado para corrigir.`);
        onChanged?.(result);
      } else if (result.status === 'enviando') {
        setError(result.rejection || 'Resultado indefinido: toque em Emitir de novo que o PDV consulta a mesma DPS, sem duplicar.');
        onChanged?.(result);
      } else if (result.status === 'descartado') {
        void alertPopup('Rascunho descartado. A OS voltou para "OS sem nota" e nada foi emitido.');
        onChanged?.(result);
      } else if (result.status === 'rascunho') {
        onChanged?.(result);
      } else if (result.status === 'cancelada') {
        void alertPopup('NFS-e cancelada.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível concluir.');
    } finally {
      setBusy('');
    }
  }

  async function saveDraft() {
    const draftError = nfseDraftError(draft);
    if (draftError) { setError(draftError); return; }
    await run('draft', () => nfseSaveDraft(order.id, draft));
  }

  async function emit() {
    // Nota "enviando" consulta/reusa a DPS guardada: a prévia da
    // tela não barra (retenção/endereço valem os da nota guardada).
    const draftError = invoice?.status === 'enviando' ? null : nfseDraftError(draft);
    if (draftError) { setError(draftError); return; }
    const total = Math.max(0, draft.serviceAmount - draft.discount);
    const ok = await confirmPopup(
      cfg.environment === 'producao'
        ? `Emitir NFS-e de PRODUÇÃO (vale como nota) de ${brl(total)} para ${draft.takerName || 'cliente não identificado'}, competência ${draft.competenceDate.split('-').reverse().join('/')}?`
        : `Emitir NFS-e de HOMOLOGAÇÃO (teste, sem validade fiscal) de ${brl(total)}?`,
      'Emitir NFS-e',
    );
    if (!ok) return;
    await run('emit', () => nfseEmit(order.id, draft));
  }

  async function discardDraft() {
    if (!invoice || invoice.status !== 'rascunho') return;
    const ok = await confirmPopup(
      `Descartar o rascunho da OS #${order.number}? Ele sai de "Aguardando confirmação" e a OS volta para "OS sem nota". Nada foi emitido, então não tem efeito fiscal. Se precisar depois, é só gerar o rascunho de novo.`,
      'Descartar rascunho',
    );
    if (!ok) return;
    await run('discard', () => nfseDiscardDraft(invoice.id));
  }

  async function cancel() {
    if (!invoice) return;
    if (cancelReason.trim().length < 15) {
      setError('A justificativa do cancelamento precisa de 15 a 255 caracteres.');
      return;
    }
    const ok = await confirmPopup(
      'Cancelar esta NFS-e? Em Senador Canedo o cancelamento direto vale em até 30 dias da emissão e, aceito, não volta atrás.',
      'Cancelar NFS-e',
    );
    if (!ok) return;
    await run('cancel', () => nfseCancel(invoice.id, cancelCode, cancelReason));
  }

  function sendToCustomer() {
    if (!invoice || !customer?.phone) return;
    const text = `Olá ${customer.name}! Segue a nota fiscal de serviço da OS #${order.number}${invoice.nfseNumber ? ` (NFS-e nº ${invoice.nfseNumber})` : ''}, valor ${brl(Math.max(0, invoice.serviceAmount - invoice.discount))}. Chave de acesso: ${invoice.accessKey}. Confira no Portal Nacional da NFS-e (nfse.gov.br). ${db.settings.shopName}`;
    const digits = customer.phone.replace(/\D/g, '');
    window.open(`https://wa.me/55${digits}?text=${encodeURIComponent(text)}`, '_blank', 'noreferrer');
  }

  return (
    <div className="panel nfse-panel" style={{ marginTop: 14 }}>
      <h3>Nota fiscal de serviço (NFS-e)</h3>
      <p className="muted small">
        Ambiente: <strong>{cfg.environment === 'producao' ? 'Produção (vale como nota)' : 'Homologação (teste, sem validade fiscal)'}</strong>.
        Peça do estoque não entra na nota de serviço — só o valor do serviço/mão de obra.
        {initial.hasStockParts && ' Esta OS tem peça do estoque: confira a separação, porque o preço da OS já inclui a mão de obra.'}
      </p>

      {missing.length > 0 && (
        <div className="empty">
          Ainda não dá para emitir. Falta: {missing.join('; ')}.
          {' '}Configuração em Avisos → Dados da loja → Nota fiscal de serviço (só o Dono).
        </div>
      )}

      {invoice && (
        <p className="small">
          Situação: <strong>{invoice.status}</strong>
          {invoice.nfseNumber && <> • NFS-e nº {invoice.nfseNumber}</>}
          {invoice.dpsNumber != null && <> • DPS série {invoice.dpsSeries} nº {invoice.dpsNumber}</>}
          {invoice.accessKey && <> • Chave: <span className="nfse-key">{invoice.accessKey}</span></>}
          {invoice.rejection && invoice.status !== 'autorizada' && <><br />{invoice.rejection}</>}
        </p>
      )}

      <div className="grid-2">
        <div className="field"><label>Cliente (tomador)</label>
          <input value={draft.takerName} disabled={locked} onChange={(e) => setDraft({ ...draft, takerName: e.target.value })} />
        </div>
        <div className="field"><label>CPF/CNPJ do cliente (opcional)</label>
          <input value={draft.takerDoc} disabled={locked} onChange={(e) => setDraft({ ...draft, takerDoc: e.target.value })} placeholder="Sem CPF/CNPJ, apague também o nome" />
        </div>
      </div>
      <div className="grid-3">
        <div className="field"><label>Telefone do cliente (opcional)</label>
          <input value={draft.takerPhone} disabled={locked} onChange={(e) => setDraft({ ...draft, takerPhone: e.target.value })} />
        </div>
        <div className="field"><label>E-mail do cliente (opcional)</label>
          <input value={draft.takerEmail} disabled={locked} onChange={(e) => setDraft({ ...draft, takerEmail: e.target.value })} />
        </div>
        <div className="field"><label>Retenção do ISS</label>
          <select value={draft.issRetention} disabled={locked} onChange={(e) => setDraft({ ...draft, issRetention: Number(e.target.value) })}>
            <option value={1}>Não retido (padrão — CPF e CNPJ)</option>
            <option value={2}>Retido pelo tomador obrigado (prefeitura/órgão avisou)</option>
          </select>
        </div>
      </div>
      <div className="grid-3">
        <div className="field"><label>Endereço do cliente (rua e número{draft.issRetention === 2 ? ', obrigatório com retenção' : ', opcional'})</label>
          <input value={draft.takerAddress} disabled={locked} onChange={(e) => setDraft({ ...draft, takerAddress: e.target.value })} placeholder="Ex.: Rua JC 8, SN" />
        </div>
        <div className="field"><label>Bairro</label>
          <input value={draft.takerDistrict} disabled={locked} onChange={(e) => setDraft({ ...draft, takerDistrict: e.target.value })} />
        </div>
        <div className="field"><label>CEP</label>
          <input value={draft.takerCep} disabled={locked} onChange={(e) => setDraft({ ...draft, takerCep: e.target.value })} placeholder="Só com bairro e CEP o endereço vai na nota" />
        </div>
      </div>
      {draft.issRetention === 2 ? (
        <p className="muted small">Só marque retenção se o tomador obrigado (prefeitura/órgão) avisar que retém. Com retenção, o endereço completo do cliente (rua/número, bairro e CEP) é obrigatório na nota. A alíquota efetiva do Simples ({String(cfg.issRate).replace('.', ',')}%) vai na nota, a base e o ISS apurado aparecem no DANFSe e o cliente desconta o ISS do pagamento.</p>
      ) : (
        <p className="muted small">Padrão sem retenção para CPF e CNPJ: base, alíquota e ISS apurado não aparecem na nota e o ISS vai no DAS da loja. Retenção só se o tomador obrigado (prefeitura/órgão) avisar.</p>
      )}
      <div className="grid-2">
        <div className="field"><label>Data do serviço (competência)</label>
          <input type="date" max={nfseToday()} value={draft.competenceDate} disabled={locked}
            onChange={(e) => setDraft({ ...draft, competenceDate: e.target.value })} />
        </div>
        <p className="muted small" style={{ alignSelf: 'end' }}>
          É o dia em que o conserto foi concluído/entregue, não o dia de lançar a nota.
          Nota lançada depois sai com emissão de hoje e competência dessa data.
        </p>
      </div>
      {nfseCompetenceWarning(draft.competenceDate) && (
        <p className="error">{nfseCompetenceWarning(draft.competenceDate)}</p>
      )}
      <div className="field"><label>Descrição do serviço</label>
        <textarea rows={2} value={draft.description} disabled={locked} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
      </div>
      <div className="grid-3">
        <div className="field"><label>Valor do serviço (R$)</label>
          <input type="number" min={0} step="0.01" value={draft.serviceAmount || ''} disabled={locked}
            onChange={(e) => setDraft({ ...draft, serviceAmount: Number(e.target.value) })} />
        </div>
        <div className="field"><label>Peças fora da nota (R$)</label>
          <input type="number" min={0} step="0.01" value={draft.partsAmount || ''} disabled={locked}
            onChange={(e) => setDraft({ ...draft, partsAmount: Number(e.target.value) })} />
        </div>
        <div className="field"><label>Desconto no serviço (R$)</label>
          <input type="number" min={0} step="0.01" value={draft.discount || ''} disabled={locked}
            onChange={(e) => setDraft({ ...draft, discount: Number(e.target.value) })} />
        </div>
      </div>
      {(() => {
        const total = Math.max(0, draft.serviceAmount - draft.discount);
        const iss = draft.issRetention === 2 ? Math.round(total * cfg.issRate) / 100 : 0;
        return (
          <p className="small">
            Total da nota: <strong>{brl(total)}</strong>
            {draft.issRetention === 2 && (
              <> • Base do ISS: <strong>{brl(total)}</strong> • Alíquota: <strong>{String(cfg.issRate).replace('.', ',')}%</strong>
              {' '}• ISS retido pelo tomador: <strong>{brl(iss)}</strong> • Valor líquido a receber: <strong>{brl(total - iss)}</strong></>
            )}
          </p>
        );
      })()}
      {invoice && (invoice.status === 'autorizada' || invoice.status === 'cancelada') && (
        <p className="muted small">O XML é o arquivo fiscal, para baixar e enviar ao contador — ele não se imprime. A folha A4 para imprimir ou salvar em PDF é o DANFSe, no mesmo padrão nacional do sistema do gov, gerado aqui a partir do XML autorizado.</p>
      )}
      {error && <p className="error">{error}</p>}

      <div className="actions">
        {invoice?.status === 'enviando' && (
          <button className="btn" disabled={busy !== '' || missing.length > 0} onClick={() => void emit()}>
            {busy === 'emit' ? 'Consultando…' : 'Consultar/reenviar mesma DPS'}
          </button>
        )}
        {!locked && (
          <>
            <button className="btn secondary" disabled={busy !== ''} onClick={() => void saveDraft()}>
              {busy === 'draft' ? 'Salvando…' : 'Salvar rascunho'}
            </button>
            <button className="btn" disabled={busy !== '' || missing.length > 0} onClick={() => void emit()}>
              {busy === 'emit' ? 'Emitindo…' : invoice?.status === 'enviando' ? 'Consultar/reenviar mesma DPS' : 'Emitir NFS-e'}
            </button>
            {invoice?.status === 'rascunho' && (
              <button className="btn secondary" disabled={busy !== ''} onClick={() => void discardDraft()}>
                {busy === 'discard' ? 'Descartando…' : 'Descartar rascunho'}
              </button>
            )}
          </>
        )}
        {invoice?.hasXml && user.role === 'admin' && (
          <button className="btn secondary" disabled={busy !== ''} onClick={() => void nfseDownloadXml(invoice.id).catch((e) => setError(e instanceof Error ? e.message : 'Falha no XML.'))}>
            Baixar XML (arquivo do contador)
          </button>
        )}
        {invoice && (invoice.status === 'autorizada' || invoice.status === 'cancelada') && (
          <>
            <button className="btn secondary" onClick={() => void printDanfse(db.settings, order, invoice).catch((e) => setError(e instanceof Error ? e.message : 'Falha ao imprimir.'))}>
              Imprimir DANFSe A4
            </button>
            <button className="btn secondary" onClick={() => void downloadDanfsePdf(db.settings, order, invoice).catch((e) => setError(e instanceof Error ? e.message : 'Falha ao gerar o PDF.'))}>
              Baixar DANFSe PDF
            </button>
            {customer?.phone && invoice.status === 'autorizada' && (
              <button className="btn secondary" onClick={sendToCustomer}>Enviar ao cliente no WhatsApp</button>
            )}
          </>
        )}
      </div>

      {invoice?.status === 'autorizada' && user.role === 'admin' && (
        <div style={{ marginTop: 12 }}>
          <div className="grid-2">
            <div className="field"><label>Motivo do cancelamento</label>
              <select value={cancelCode} onChange={(e) => setCancelCode(Number(e.target.value))}>
                <option value={1}>Erro na emissão</option>
                <option value={2}>Serviço não prestado</option>
                <option value={9}>Outros</option>
              </select>
            </div>
            <div className="field"><label>Justificativa (15 a 255 caracteres)</label>
              <input value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Ex.: nota emitida em duplicidade para a mesma OS" />
            </div>
          </div>
          <button className="btn secondary" disabled={busy !== ''} onClick={() => void cancel()}>
            {busy === 'cancel' ? 'Cancelando…' : 'Cancelar NFS-e'}
          </button>
          <p className="muted small">Em Senador Canedo, cancelamento direto pelo canal nacional em até 30 dias da emissão; depois disso é processo administrativo na SEFAZ do município.</p>
        </div>
      )}
    </div>
  );
}
