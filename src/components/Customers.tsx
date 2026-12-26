import { useState } from 'react';
import type { DB } from '../types';
import { brl, fmtDate, formatCpfCnpj, isValidCpfCnpj, orderTotal, uid, whatsappLink } from '../store';

export default function Customers({
  db,
  update,
  onNewOrder,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  /** Abre o formulário de nova OS já com este cliente selecionado. */
  onNewOrder?: (customerId: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [cpf, setCpf] = useState('');
  const [error, setError] = useState('');
  const [editCpf, setEditCpf] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState('');

  const filtered = db.customers.filter((c) => {
    const q = search.toLowerCase();
    return !q || c.name.toLowerCase().includes(q) || c.phone.includes(q) || (c.cpf || '').replace(/\D/g, '').includes(q.replace(/\D/g, '') || '\0');
  });

  const selected = db.customers.find((c) => c.id === selectedId);
  const history = selected ? db.orders.filter((o) => o.customerId === selected.id).sort((a, b) => b.number - a.number) : [];

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !phone.trim()) return;
    if (!isValidCpfCnpj(cpf)) { setError('CPF/CNPJ inválido. Confira os números ou deixe em branco.'); return; }
    update((d) => { d.customers.push({ id: uid(), name: name.trim(), phone: phone.trim(), cpf: formatCpfCnpj(cpf), createdAt: new Date().toISOString() }); });
    setShowForm(false); setName(''); setPhone(''); setCpf(''); setError('');
  }

  return (
    <div>
      <h1>Clientes</h1>
      <p className="subtitle">Cadastro com histórico de ordens de serviço e WhatsApp.</p>
      <div className="toolbar">
        <input type="search" placeholder="Buscar por nome, telefone ou CPF…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <span className="spacer" />
        <button className="btn" onClick={() => setShowForm(true)}>+ Novo cliente</button>
      </div>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="panel" style={{ padding: 0 }}>
          <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Nome</th><th>Telefone</th><th>OS</th><th></th></tr></thead>
            <tbody>
              {filtered.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => setSelectedId(c.id)}>
                  <td><strong>{c.name}</strong></td>
                  <td>{c.phone}</td>
                  <td>{db.orders.filter((o) => o.customerId === c.id).length}</td>
                  <td><a href={whatsappLink(c.phone, '')} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>WhatsApp</a></td>
                </tr>
              ))}
              {filtered.length === 0 && <tr><td colSpan={4}><div className="empty">Nenhum cliente. Cadastre o primeiro.</div></td></tr>}
            </tbody>
          </table>
          </div>
        </div>
        <div className="panel">
          {selected ? (
            <>
              <h2>{selected.name}</h2>
              <p className="muted">{selected.phone}{selected.cpf ? ` • CPF/CNPJ ${selected.cpf}` : ''} • Cliente desde {fmtDate(selected.createdAt)}</p>
              <div className="toolbar" style={{ marginBottom: 12 }}>
                <input
                  placeholder="CPF/CNPJ (opcional — sai na OS impressa)"
                  value={editCpf ?? selected.cpf ?? ''}
                  onChange={(e) => setEditCpf(e.target.value)}
                  inputMode="numeric"
                  style={{ flex: 1 }}
                />
                <button
                  className="btn secondary"
                  onClick={() => {
                    const v = editCpf ?? selected.cpf ?? '';
                    if (!isValidCpfCnpj(v)) { setError('CPF/CNPJ inválido. Confira os números ou deixe em branco.'); return; }
                    setError('');
                    update((d) => { const c = d.customers.find((x) => x.id === selected.id); if (c) c.cpf = formatCpfCnpj(v); });
                    setEditCpf(null);
                  }}
                >Salvar CPF</button>
              </div>
              {error && <p className="error">{error}</p>}
              <div className="toolbar" style={{ marginBottom: 12 }}>
                <button className="btn" onClick={() => onNewOrder?.(selected.id)}>+ Nova OS para este cliente</button>
                <a className="btn secondary" href={whatsappLink(selected.phone, `Olá ${selected.name}! Aqui é da ${db.settings.shopName}.`)} target="_blank" rel="noreferrer">WhatsApp</a>
              </div>
              <h3>Histórico de OS</h3>
              {history.length === 0 && <p className="muted">Sem ordens de serviço ainda.</p>}
              <table className="data">
                <thead><tr><th>OS</th><th>Aparelho</th><th>Status</th><th className="num">Total</th></tr></thead>
                <tbody>
                  {history.map((o) => (
                    <tr key={o.id}><td>#{o.number}</td><td>{o.deviceBrand} {o.deviceModel}</td><td>{o.status}</td><td className="num">{brl(orderTotal(o))}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <p className="muted">Clique num cliente para ver o histórico de OS.</p>
          )}
        </div>
      </div>
      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Novo cliente</h2>
            <form onSubmit={submit}>
              <div className="field"><label>Nome</label><input value={name} onChange={(e) => setName(e.target.value)} autoFocus /></div>
              <div className="field"><label>Telefone / WhatsApp</label><input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(62) 99999-9999" /></div>
              <div className="field"><label>CPF/CNPJ (opcional)</label><input value={cpf} onChange={(e) => setCpf(e.target.value)} placeholder="Sai impresso na OS em folha A4" inputMode="numeric" /></div>
              {error && <p className="error">{error}</p>}
              <div className="actions">
                <button type="button" className="btn ghost" onClick={() => setShowForm(false)}>Cancelar</button>
                <button type="submit" className="btn">Salvar cliente</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
