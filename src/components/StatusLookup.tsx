import { useState } from 'react';
import type { DB } from '../types';
import { ORDER_STATUSES } from '../types';
import { brl, fmtDate, orderTotal, phoneMatches, warrantyEndDate } from '../store';

export default function StatusLookup({ db }: { db: DB }) {
  const [number, setNumber] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  const [foundId, setFoundId] = useState('');

  const order = db.orders.find((o) => o.id === foundId);

  function lookup(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const num = Number(number);
    if (!number.trim() || Number.isNaN(num)) { setError('Informe o número da OS.'); setFoundId(''); return; }
    const o = db.orders.find((x) => x.number === num);
    if (!o) { setError('OS não encontrada. Confira o número.'); setFoundId(''); return; }
    const customer = db.customers.find((c) => c.id === o.customerId);
    // Telefone vazio ou curto nunca confere (antes, endsWith('') deixava passar).
    if (!customer || !phoneMatches(customer.phone, phone)) {
      setError('Telefone não confere com o cadastro desta OS.');
      setFoundId('');
      return;
    }
    setFoundId(o.id);
  }

  return (
    <div className="center-wrap">
      <div className="login-card" style={{ width: 560 }}>
        <h1>Consultar o status do meu aparelho</h1>
        <p className="sub">Digite o número da OS e o telefone cadastrado na loja.</p>
        <form onSubmit={lookup}>
          <div className="grid-2">
            <div className="field"><label>Número da OS</label><input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="Ex.: 1001" inputMode="numeric" autoFocus /></div>
            <div className="field"><label>Telefone cadastrado</label><input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(62) 99999-9999" /></div>
          </div>
          {error && <p className="error">{error}</p>}
          <button className="btn block" type="submit">Consultar status</button>
        </form>
        {order && (
          <div style={{ marginTop: 20 }}>
            <h2 style={{ margin: '0 0 4px' }}>OS #{order.number}</h2>
            <p className="muted">{order.deviceBrand} {order.deviceModel} • Previsão: {fmtDate(order.expectedDate)}</p>
            <ul className="timeline">
              {ORDER_STATUSES.map((s) => {
                const idx = ORDER_STATUSES.indexOf(s);
                const cur = ORDER_STATUSES.indexOf(order.status);
                return (
                  <li key={s} className={idx < cur ? 'done' : idx === cur ? 'current' : ''}>
                    <span className="dot">{idx < cur ? '✓' : idx + 1}</span>
                    <span>{s}</span>
                  </li>
                );
              })}
            </ul>
            {order.diagnosis && <p><strong>Diagnóstico:</strong> {order.diagnosis}</p>}
            {order.serviceDone && <p><strong>Serviço realizado:</strong> {order.serviceDone}</p>}
            <p><strong>Valor:</strong> {brl(orderTotal(order))} {order.paid ? '(pago)' : '(a pagar na retirada)'}</p>
            <p><strong>Garantia:</strong>{' '}
              {order.status === 'Entregue' && order.deliveredAt
                ? `${db.settings.warrantyMonths} meses a partir da entrega — válida até ${fmtDate(warrantyEndDate(order.deliveredAt, db.settings.warrantyMonths))}`
                : `${db.settings.warrantyMonths} meses a partir da entrega do aparelho.`}
            </p>
            <p className="muted small">Dúvidas? Fale com a loja no WhatsApp {db.settings.phone}.</p>
          </div>
        )}
      </div>
    </div>
  );
}
