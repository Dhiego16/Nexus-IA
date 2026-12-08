import { useMemo, useState } from 'react';
import type { DB } from '../types';
import { brl, fmtDateTime, orderCommission, uid } from '../store';
import { PrintDoc, PrintPreview, type PrintFormat } from './PrintDoc';

export default function Dashboard({
  db,
  update,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
}) {
  const [expenseDesc, setExpenseDesc] = useState('');
  const [expenseAmount, setExpenseAmount] = useState(0);
  const [printSale, setPrintSale] = useState<import('../types').Sale | null>(null);
  const [printFormat, setPrintFormat] = useState<PrintFormat>('thermal-80');

  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const salesToday = db.sales.filter((s) => s.createdAt.slice(0, 10) === today);
  const salesMonth = db.sales.filter((s) => s.createdAt.slice(0, 7) === month);
  const expensesToday = db.expenses.filter((e) => e.createdAt.slice(0, 10) === today);
  const expensesMonth = db.expenses.filter((e) => e.createdAt.slice(0, 7) === month);
  const totalToday = salesToday.reduce((s, x) => s + x.total, 0);
  const totalMonth = salesMonth.reduce((s, x) => s + x.total, 0);
  const expToday = expensesToday.reduce((s, x) => s + x.amount, 0);
  const expMonth = expensesMonth.reduce((s, x) => s + x.amount, 0);
  const openOrders = db.orders.filter((o) => o.status !== 'Entregue').length;
  const readyOrders = db.orders.filter((o) => o.status === 'Pronto').length;
  const lowStock = db.products.filter((p) => p.stock <= p.minStock);

  // Comissão do mês: % da mão de obra das OS pagas e entregues, por técnico
  const commissionByTech = useMemo(() => {
    const map = new Map<string, { name: string; orders: number; labor: number; commission: number }>();
    for (const o of db.orders) {
      if (!o.paid || o.status !== 'Entregue' || o.createdAt.slice(0, 7) !== month) continue;
      const name = db.users.find((u) => u.id === o.technicianId)?.name || 'Sem técnico';
      const cur = map.get(o.technicianId || 'none') || { name, orders: 0, labor: 0, commission: 0 };
      cur.orders += 1;
      cur.labor += o.laborCost;
      cur.commission += orderCommission(o, db.settings.commissionPercent);
      map.set(o.technicianId || 'none', cur);
    }
    return [...map.values()].sort((a, b) => b.commission - a.commission);
  }, [db.orders, db.users, db.settings.commissionPercent, month]);

  const byPayment = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of salesMonth) map.set(s.paymentMethod, (map.get(s.paymentMethod) || 0) + s.total);
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [salesMonth]);

  const last7 = useMemo(() => {
    const days: { label: string; total: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const iso = d.toISOString().slice(0, 10);
      const total = db.sales.filter((s) => s.createdAt.slice(0, 10) === iso).reduce((s, x) => s + x.total, 0);
      days.push({ label: d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }), total });
    }
    return days;
  }, [db.sales]);
  const maxDay = Math.max(1, ...last7.map((d) => d.total));

  function addExpense(e: React.FormEvent) {
    e.preventDefault();
    if (!expenseDesc.trim() || expenseAmount <= 0) return;
    update((d) => { d.expenses.push({ id: uid(), description: expenseDesc.trim(), amount: expenseAmount, kind: 'despesa', createdAt: new Date().toISOString() }); });
    setExpenseDesc(''); setExpenseAmount(0);
  }

  return (
    <div>
      <h1>Painel do dono</h1>
      <p className="subtitle">Visão geral da loja, vendas e financeiro.</p>
      {lowStock.length > 0 && (
        <div className="alert-red">
          <strong>Estoque baixo:</strong> {lowStock.length} produto(s) com estoque baixo ou zerado —{' '}
          {lowStock.map((p) => `${p.name} (${p.stock})`).join(', ')}. Repor antes de ficar sem peça.
        </div>
      )}
      <div className="cards">
        <div className="card"><div className="label">Vendas hoje</div><div className="value">{brl(totalToday)}</div><div className="detail">{salesToday.length} venda(s) • saídas {brl(expToday)}</div></div>
        <div className="card"><div className="label">Vendas no mês</div><div className="value">{brl(totalMonth)}</div><div className="detail">{salesMonth.length} venda(s) • saídas {brl(expMonth)}</div></div>
        <div className="card"><div className="label">OS em aberto</div><div className="value">{openOrders}</div><div className="detail">{readyOrders} pronta(s) para retirar</div></div>
        <div className="card"><div className="label">Lucro do mês (vendas − saídas)</div><div className="value">{brl(totalMonth - expMonth)}</div><div className="detail">{db.customers.length} cliente(s) • {db.products.length} produto(s)</div></div>
      </div>

      <div className="grid-2">
        <div className="panel">
          <h2>Vendas — últimos 7 dias</h2>
          {last7.map((d) => (
            <div key={d.label} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <span style={{ width: 52 }} className="small">{d.label}</span>
              <div style={{ flex: 1, background: '#e2e8f0', borderRadius: 6, height: 18 }}>
                <div style={{ width: `${Math.round((d.total / maxDay) * 100)}%`, background: '#0051a3', height: '100%', borderRadius: 6 }} />
              </div>
              <strong style={{ width: 100, textAlign: 'right' }}>{brl(d.total)}</strong>
            </div>
          ))}
        </div>
        <div className="panel">
          <h2>Vendas por forma de pagamento (mês)</h2>
          {byPayment.length === 0 && <p className="muted">Sem vendas no mês ainda.</p>}
          {byPayment.map(([method, total]) => (
            <div key={method} className="cart-line"><span>{method}</span><strong>{brl(total)}</strong></div>
          ))}
          <h3>Registrar saída de caixa</h3>
          <form onSubmit={addExpense}>
            <div className="toolbar">
              <input placeholder="Descrição (ex.: compra de peças)" value={expenseDesc} onChange={(e) => setExpenseDesc(e.target.value)} />
              <input type="number" min={0} step="0.01" placeholder="Valor (R$)" value={expenseAmount || ''} onChange={(e) => setExpenseAmount(Number(e.target.value))} style={{ width: 140 }} />
              <button className="btn secondary" type="submit">Registrar</button>
            </div>
          </form>
        </div>
      </div>

      <div className="panel">
        <h2>Comissão dos técnicos — mês ({db.settings.commissionPercent}% da mão de obra das OS pagas e entregues)</h2>
        {commissionByTech.length === 0 && <p className="muted">Nenhuma OS paga e entregue neste mês ainda. Atribua o técnico na OS para a comissão aparecer aqui.</p>}
        {commissionByTech.map((c) => (
          <div key={c.name} className="cart-line"><span>{c.name} • {c.orders} OS • mão de obra {brl(c.labor)}</span><strong>{brl(c.commission)}</strong></div>
        ))}
        <p className="muted small">O percentual é editável em Avisos → Dados da loja.</p>
      </div>

      <div className="panel" style={{ padding: 0 }}>
        <div style={{ padding: '20px 22px 0' }}><h2 style={{ margin: 0 }}>Vendas recentes</h2></div>
        <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Venda</th><th>Itens</th><th>Pagamento</th><th>Atendente</th><th>Data</th><th className="num">Total</th><th></th></tr></thead>
          <tbody>
            {[...db.sales].reverse().slice(0, 15).map((s) => (
              <tr key={s.id}>
                <td><strong>#{s.number}</strong></td>
                <td>{s.items.map((i) => `${i.qty}x ${i.name}`).join(', ')}</td>
                <td>{s.paymentMethod}</td>
                <td>{s.cashier}</td>
                <td>{fmtDateTime(s.createdAt)}</td>
                <td className="num">{brl(s.total)}</td>
                <td><button className="link-btn" onClick={() => setPrintSale(s)}>Reimprimir</button></td>
              </tr>
            ))}
            {db.sales.length === 0 && <tr><td colSpan={7}><div className="empty">Nenhuma venda registrada ainda.</div></td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      <div className="panel" style={{ padding: 0 }}>
        <div style={{ padding: '20px 22px 0' }}><h2 style={{ margin: 0 }}>Saídas de caixa recentes</h2></div>
        <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Descrição</th><th>Tipo</th><th>Data</th><th className="num">Valor</th></tr></thead>
          <tbody>
            {[...db.expenses].reverse().slice(0, 10).map((e) => (
              <tr key={e.id}><td>{e.description}</td><td>{e.kind === 'sangria' ? 'Sangria' : e.kind === 'suprimento' ? 'Suprimento' : 'Despesa'}</td><td>{fmtDateTime(e.createdAt)}</td><td className="num">{brl(e.amount)}</td></tr>
            ))}
            {db.expenses.length === 0 && <tr><td colSpan={4}><div className="empty">Nenhuma saída registrada.</div></td></tr>}
          </tbody>
        </table>
        </div>
      </div>

      {printSale && (
        <>
          <PrintDoc format={printFormat} settings={db.settings} sale={printSale} />
          <PrintPreview title={`Reimprimir cupom #${printSale.number}`} format={printFormat} onFormat={setPrintFormat} onClose={() => setPrintSale(null)}>
            <p>Venda #{printSale.number} — Total <strong>{brl(printSale.total)}</strong> ({printSale.paymentMethod})</p>
          </PrintPreview>
        </>
      )}
    </div>
  );
}
