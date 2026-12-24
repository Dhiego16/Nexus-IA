import { useState } from 'react';
import type { DB, User } from '../types';
import { brl, cashSalesTotal, expectedCashBalance, fmtDateTime, nonCashSalesTotal, todayISO, uid } from '../store';
import { alertPopup, confirmPopup } from '../popupQueue';

export default function CashRegister({
  db,
  update,
  user,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  user: User;
}) {
  const [opening, setOpening] = useState(0);
  const [moveDesc, setMoveDesc] = useState('');
  const [moveAmount, setMoveAmount] = useState(0);
  const [moveKind, setMoveKind] = useState<'sangria' | 'suprimento'>('sangria');
  // null = ainda não digitado: fechar sem contar não pode passar em silêncio
  const [counted, setCounted] = useState<number | null>(null);

  const openSession = [...db.cashSessions].reverse().find((s) => !s.closedAt) || null;

  const inRange = (iso: string) => {
    if (!openSession) return false;
    if (iso < openSession.openedAt) return false;
    if (openSession.closedAt && iso > openSession.closedAt) return false;
    return true;
  };

  const salesInSession = openSession ? db.sales.filter((s) => inRange(s.createdAt)) : [];
  const expInSession = openSession ? db.expenses.filter((e) => inRange(e.createdAt)) : [];
  // Saldo esperado EM DINHEIRO (Fase 2, item 2a): o operador conta só o
  // dinheiro da gaveta — Pix e cartão não entram no esperado (antes
  // somava todas as vendas e o fechamento sempre dava diferença).
  const cashTotal = cashSalesTotal(salesInSession);
  const otherTotal = nonCashSalesTotal(salesInSession);
  const cashSalesCount = salesInSession.filter((s) => s.paymentMethod === 'Dinheiro').length;
  const despesaTotal = expInSession.filter((e) => e.kind === 'despesa').reduce((s, x) => s + x.amount, 0);
  const sangriaTotal = expInSession.filter((e) => e.kind === 'sangria').reduce((s, x) => s + x.amount, 0);
  const suprimentoTotal = expInSession.filter((e) => e.kind === 'suprimento').reduce((s, x) => s + x.amount, 0);
  const expected = openSession ? expectedCashBalance(openSession.openingBalance, salesInSession, expInSession) : 0;

  function openCash(e: React.FormEvent) {
    e.preventDefault();
    update((d) => {
      d.cashSessions.push({
        id: uid(),
        openedAt: new Date().toISOString(),
        closedAt: null,
        openingBalance: opening || 0,
        closingBalance: null,
        openedBy: user.name,
        closedBy: null,
      });
    });
    setOpening(0);
  }

  function addMovement(e: React.FormEvent) {
    e.preventDefault();
    if (!openSession || !moveDesc.trim() || moveAmount <= 0) return;
    update((d) => {
      d.expenses.push({
        id: uid(),
        description: `${moveKind === 'sangria' ? 'Sangria' : 'Suprimento'} — ${moveDesc.trim()}`,
        amount: moveAmount,
        kind: moveKind,
        createdAt: new Date().toISOString(),
      });
    });
    setMoveDesc('');
    setMoveAmount(0);
  }

  async function closeCash(e: React.FormEvent) {
    e.preventDefault();
    if (!openSession) return;
    if (counted === null) { await alertPopup('Conte o dinheiro do caixa e digite o valor contado antes de fechar.'); return; }
    const diff = counted - expected;
    if (!(await confirmPopup(`Fechar o caixa com ${brl(counted)} contado em dinheiro? Saldo esperado em dinheiro: ${brl(expected)} (diferença: ${brl(diff)}).`, 'Fechar caixa'))) return;
    update((d) => {
      const s = d.cashSessions.find((x) => x.id === openSession.id);
      if (s) { s.closedAt = new Date().toISOString(); s.closingBalance = counted; s.closedBy = user.name; }
    });
    setCounted(null);
  }

  return (
    <div>
      <h1>Caixa</h1>
      <p className="subtitle">Abertura e fechamento do caixa do dia, sangria e suprimento. O saldo esperado conta só o dinheiro da gaveta (abertura + vendas em dinheiro + suprimento − despesas − sangrias); Pix e cartão aparecem separados e não entram no esperado.</p>

      {!openSession && (
        <div className="panel">
          <h2>Caixa fechado</h2>
          <form onSubmit={openCash}>
            <div className="toolbar">
              <div className="field" style={{ marginBottom: 0 }}>
                <label>Saldo inicial (fundo de caixa, R$)</label>
                <input type="number" min={0} step="0.01" value={opening || ''} onChange={(e) => setOpening(Number(e.target.value))} style={{ width: 200 }} />
              </div>
              <button className="btn" type="submit">Abrir caixa</button>
            </div>
          </form>
          <p className="muted small">Se não abrir o caixa, as vendas e despesas continuam sendo registradas normalmente no painel do dono.</p>
        </div>
      )}

      {openSession && (
        <>
          <div className="cards">
            <div className="card"><div className="label">Saldo inicial</div><div className="value">{brl(openSession.openingBalance)}</div><div className="detail">Aberto por {openSession.openedBy} às {fmtDateTime(openSession.openedAt)}</div></div>
            <div className="card"><div className="label">Vendas em dinheiro</div><div className="value">{brl(cashTotal)}</div><div className="detail">{cashSalesCount} venda(s) em dinheiro</div></div>
            <div className="card"><div className="label">Pix e cartão</div><div className="value">{brl(otherTotal)}</div><div className="detail">{salesInSession.length - cashSalesCount} venda(s) — não entram no saldo esperado</div></div>
            <div className="card"><div className="label">Saldo esperado (dinheiro)</div><div className="value">{brl(expected)}</div><div className="detail">Suprimento {brl(suprimentoTotal)} • Sangrias + despesas {brl(sangriaTotal + despesaTotal)}</div></div>
          </div>

          <div className="grid-2">
            <div className="panel">
              <h2>Sangria / suprimento</h2>
              <form onSubmit={addMovement}>
                <div className="field">
                  <label>Tipo</label>
                  <select value={moveKind} onChange={(e) => setMoveKind(e.target.value as 'sangria' | 'suprimento')}>
                    <option value="sangria">Sangria (retirar dinheiro do caixa)</option>
                    <option value="suprimento">Suprimento (colocar dinheiro no caixa)</option>
                  </select>
                </div>
                <div className="field"><label>Motivo</label><input value={moveDesc} onChange={(e) => setMoveDesc(e.target.value)} placeholder="Ex.: troco para o banco, reforço de troco…" /></div>
                <div className="field"><label>Valor (R$)</label><input type="number" min={0} step="0.01" value={moveAmount || ''} onChange={(e) => setMoveAmount(Number(e.target.value))} /></div>
                <button className="btn secondary" type="submit">Registrar</button>
              </form>
            </div>
            <div className="panel">
              <h2>Fechar caixa</h2>
              <form onSubmit={closeCash}>
                <div className="field"><label>Valor contado no caixa (R$)</label><input type="number" min={0} step="0.01" value={counted ?? ''} onChange={(e) => setCounted(e.target.value === '' ? null : Number(e.target.value))} placeholder="Conte o dinheiro antes de fechar" /></div>
                <p className="small">Saldo esperado (em dinheiro): <strong>{brl(expected)}</strong>{counted !== null && <> • Diferença: <strong>{brl(counted - expected)}</strong></>}</p>
                <button className="btn" type="submit">Fechar caixa</button>
              </form>
            </div>
          </div>
        </>
      )}

      <div className="panel" style={{ padding: 0 }}>
        <div style={{ padding: '20px 22px 0' }}><h2 style={{ margin: 0 }}>Histórico de caixas</h2></div>
        <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Aberto em</th><th>Por</th><th>Fechado em</th><th className="num">Saldo inicial</th><th className="num">Saldo final contado</th><th>Por</th></tr></thead>
          <tbody>
            {[...db.cashSessions].reverse().slice(0, 15).map((s) => (
              <tr key={s.id}>
                <td>{fmtDateTime(s.openedAt)}</td>
                <td>{s.openedBy}</td>
                <td>{s.closedAt ? fmtDateTime(s.closedAt) : <span className="pill green">Aberto</span>}</td>
                <td className="num">{brl(s.openingBalance)}</td>
                <td className="num">{s.closingBalance === null ? '—' : brl(s.closingBalance)}</td>
                <td>{s.closedBy || '—'}</td>
              </tr>
            ))}
            {db.cashSessions.length === 0 && <tr><td colSpan={6}><div className="empty">Nenhum caixa aberto ainda. Hoje: {todayISO()}.</div></td></tr>}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}
