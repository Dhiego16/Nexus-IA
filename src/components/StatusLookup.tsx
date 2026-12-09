// Consulta pública do status do aparelho — sem login e sem acesso ao banco:
// busca POST /api/status (nº da OS + telefone) e renderiza SÓ os campos
// que o servidor devolve. Nunca recebe o db, nunca chama initCloud.
import { useState } from 'react';
import { ORDER_STATUSES } from '../types';
import { brl, fmtDate, fmtExpectedDate } from '../store';

interface PublicStatus {
  number: number;
  status: string;
  deviceBrand: string;
  deviceModel: string;
  expectedDate: string;
  diagnosis: string;
  serviceDone: string;
  total: number;
  paid: boolean;
  warrantyMonths: number;
  warrantyValidUntil: string | null;
  shopPhone: string;
}

export default function StatusLookup() {
  const [number, setNumber] = useState('');
  const [phone, setPhone] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [order, setOrder] = useState<PublicStatus | null>(null);

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setOrder(null);
    const num = Number(number);
    if (!number.trim() || Number.isNaN(num)) {
      setError('Informe o número da OS.');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: num, phone }),
      });
      const data = (await res.json().catch(() => ({}))) as PublicStatus & { error?: string };
      if (!res.ok) {
        setError(data.error || 'OS não encontrada ou telefone não confere.');
        return;
      }
      setOrder(data);
    } catch {
      setError('Não foi possível falar com o servidor. Verifique a internet e tente novamente.');
    } finally {
      setLoading(false);
    }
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
          <button className="btn block" type="submit" disabled={loading}>{loading ? 'Consultando…' : 'Consultar status'}</button>
        </form>
        {order && (
          <div style={{ marginTop: 20 }}>
            <h2 style={{ margin: '0 0 4px' }}>OS #{order.number}</h2>
            <p className="muted">{order.deviceBrand} {order.deviceModel} • Previsão: {fmtExpectedDate(order.expectedDate)}</p>
            <ul className="timeline">
              {ORDER_STATUSES.map((s) => {
                const idx = ORDER_STATUSES.indexOf(s);
                const cur = ORDER_STATUSES.indexOf(order.status as (typeof ORDER_STATUSES)[number]);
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
            <p><strong>Valor:</strong> {brl(order.total)} {order.paid ? '(pago)' : '(a pagar na retirada)'}</p>
            <p><strong>Garantia:</strong>{' '}
              {order.status === 'Entregue' && order.warrantyValidUntil
                ? `${order.warrantyMonths} meses a partir da entrega — válida até ${fmtDate(order.warrantyValidUntil)}`
                : `${order.warrantyMonths} meses a partir da entrega do aparelho.`}
            </p>
            {order.shopPhone && <p className="muted small">Dúvidas? Fale com a loja no WhatsApp {order.shopPhone}.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
