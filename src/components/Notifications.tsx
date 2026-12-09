import { useState } from 'react';
import type { DB, OrderStatus, User } from '../types';
import { ORDER_STATUSES } from '../types';
import { fmtDateTime, roleLabel, uid, whatsappLink } from '../store';
import { alertPopup, confirmPopup } from '../popupQueue';

export default function Notifications({
  db,
  update,
  user,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  user: User;
}) {
  const [tab, setTab] = useState<'avisos' | 'modelos' | 'loja' | 'equipe'>('avisos');
  const [editingId, setEditingId] = useState('');
  const [editingText, setEditingText] = useState('');
  const [shopName, setShopName] = useState(db.settings.shopName);
  const [address, setAddress] = useState(db.settings.address);
  const [phone, setPhone] = useState(db.settings.phone);
  const [warranty, setWarranty] = useState(db.settings.warrantyMonths);
  const [commission, setCommission] = useState(db.settings.commissionPercent ?? 20);
  const [templates, setTemplates] = useState<Record<string, string>>(db.settings.templates);
  const [newUserName, setNewUserName] = useState('');
  const [newUserRole, setNewUserRole] = useState<'admin' | 'caixa' | 'tecnico'>('caixa');
  const [newUserPin, setNewUserPin] = useState('');

  const pending = db.notifications.filter((n) => n.status === 'pendente');

  function saveSettings() {
    update((d) => {
      d.settings.shopName = shopName;
      d.settings.address = address;
      d.settings.phone = phone;
      d.settings.warrantyMonths = warranty;
      d.settings.commissionPercent = commission;
      d.settings.templates = templates;
    });
    alertPopup('Dados da loja e modelos salvos.');
  }

  function exportBackup() {
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kactus-pdv-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function importBackup(file: File) {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || !parsed.users || !parsed.settings) throw new Error('formato inválido');
        if (!(await confirmPopup('Importar o backup vai SUBSTITUIR todos os dados atuais deste aparelho (OS, vendas, estoque, clientes). Continuar?'))) return;
        update((d) => {
          const keep = d;
          Object.assign(keep, parsed);
        });
        await alertPopup('Backup importado. A página vai recarregar.');
        window.location.reload();
      } catch {
        await alertPopup('Arquivo de backup inválido.');
      }
    };
    reader.readAsText(file);
  }

  function addUser(e: React.FormEvent) {
    e.preventDefault();
    if (!newUserName.trim() || newUserPin.length < 4) { void alertPopup('Informe nome e um PIN com pelo menos 4 dígitos.'); return; }
    update((d) => { d.users.push({ id: uid(), name: newUserName.trim(), role: newUserRole, pin: newUserPin }); });
    setNewUserName(''); setNewUserPin('');
  }

  return (
    <div>
      <h1>Avisos e configurações</h1>
      <p className="subtitle">Mensagens de WhatsApp, modelos, dados da loja e equipe.</p>
      <div className="toolbar">
        <button className={tab === 'avisos' ? 'btn' : 'btn ghost'} onClick={() => setTab('avisos')}>Avisos {pending.length > 0 && `(${pending.length})`}</button>
        <button className={tab === 'modelos' ? 'btn' : 'btn ghost'} onClick={() => setTab('modelos')}>Mensagens automáticas</button>
        <button className={tab === 'loja' ? 'btn' : 'btn ghost'} onClick={() => setTab('loja')}>Dados da loja</button>
        <button className={tab === 'equipe' ? 'btn' : 'btn ghost'} onClick={() => setTab('equipe')}>Equipe</button>
      </div>

      {tab === 'avisos' && (
        <div className="panel">
          <h2>Avisos de WhatsApp</h2>
          <div className="notice">
            O sistema monta o aviso sozinho quando uma OS é aberta ou muda de status. <strong>Não há API oficial do WhatsApp conectada:</strong> o envio é feito com um toque — clique em “Enviar no WhatsApp”, confira a mensagem e toque em enviar no WhatsApp. Depois marque como enviado aqui.
          </div>
          {db.notifications.length === 0 && <p className="muted">Nenhum aviso gerado ainda. Abra uma OS ou mude o status de uma OS existente.</p>}
          {db.notifications.map((n) => (
            <div key={n.id} style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 14, marginBottom: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <strong>OS #{n.orderNumber} — {n.phone}</strong>
                <span className={n.status === 'pendente' ? 'pill amber' : n.status === 'enviado' ? 'pill green' : 'pill gray'}>{n.status}</span>
              </div>
              <p className="small" style={{ margin: '8px 0' }}>{fmtDateTime(n.createdAt)}</p>
              {editingId === n.id ? (
                <textarea rows={3} value={editingText} onChange={(e) => setEditingText(e.target.value)} style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid var(--line)' }} />
              ) : (
                <p style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{n.message}</p>
              )}
              <div className="toolbar" style={{ marginBottom: 0 }}>
                {editingId === n.id ? (
                  <button className="btn" onClick={() => { update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) x.message = editingText; }); setEditingId(''); }}>Salvar texto</button>
                ) : (
                  <button className="btn secondary" onClick={() => { setEditingId(n.id); setEditingText(n.message); }}>Editar texto</button>
                )}
                <a className="btn" href={whatsappLink(n.phone, editingId === n.id ? editingText : n.message)} target="_blank" rel="noreferrer">Enviar no WhatsApp</a>
                {n.status === 'pendente' && (
                  <>
                    <button className="btn success" onClick={() => update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) x.status = 'enviado'; })}>Marcar como enviado</button>
                    <button className="btn ghost" onClick={() => update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) x.status = 'descartado'; })}>Descartar</button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'modelos' && (
        <div className="panel">
          <h2>Modelos de mensagem</h2>
          <p className="muted">Variáveis disponíveis: {'{nome}'} {'{aparelho}'} {'{os}'} {'{status}'} {'{valor}'} {'{previsao}'} {'{loja}'} {'{endereco}'} {'{whatsapp}'}</p>
          {ORDER_STATUSES.map((s: OrderStatus) => (
            <div className="field" key={s}>
              <label>{s}</label>
              <textarea rows={2} value={templates[s] || ''} onChange={(e) => setTemplates({ ...templates, [s]: e.target.value })} />
            </div>
          ))}
          <button className="btn" onClick={saveSettings}>Salvar modelos e dados da loja</button>
        </div>
      )}

      {tab === 'loja' && (
        <div className="panel">
          <h2>Dados da loja</h2>
          <p className="muted">Esses dados aparecem no cabeçalho, no cupom/OS impresso e nas mensagens de WhatsApp.</p>
          <div className="field"><label>Nome da loja</label><input value={shopName} onChange={(e) => setShopName(e.target.value)} /></div>
          <div className="field"><label>Endereço</label><input value={address} onChange={(e) => setAddress(e.target.value)} /></div>
          <div className="grid-2">
            <div className="field"><label>WhatsApp da loja</label><input value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
            <div className="field"><label>Garantia padrão (meses)</label><input type="number" min={0} value={warranty} onChange={(e) => setWarranty(Number(e.target.value))} /></div>
          </div>
          <div className="field"><label>Comissão do técnico (% da mão de obra das OS pagas e entregues)</label><input type="number" min={0} max={100} value={commission} onChange={(e) => setCommission(Number(e.target.value))} /></div>
          <button className="btn" onClick={saveSettings}>Salvar dados da loja</button>
        </div>
      )}

      {tab === 'loja' && (
        <div className="panel">
          <h2>Backup dos dados</h2>
          <p className="muted">Os dados ficam salvos só neste navegador. Faça backup regularmente e guarde o arquivo em outro lugar (pendrive, Drive, outro PC).</p>
          <div className="toolbar">
            <button className="btn secondary" onClick={exportBackup}>Exportar backup (JSON)</button>
            <label className="btn secondary" style={{ cursor: 'pointer' }}>
              Importar backup
              <input type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) importBackup(f); e.target.value = ''; }} />
            </label>
          </div>
          <p className="muted small">{db.orders.length} OS • {db.sales.length} venda(s) • {db.customers.length} cliente(s) • {db.products.length} produto(s) neste aparelho.</p>
        </div>
      )}

      {tab === 'equipe' && (
        <div className="panel">
          <h2>Equipe</h2>
          <p className="muted">{db.users.some((u) => u.pin === '1234') ? <>PIN inicial de alguns perfis ainda é <strong>1234</strong>. Troque o PIN de cada pessoa aqui.</> : <>Todos os PINs já foram trocados do inicial. Troque o PIN de cada pessoa aqui quando precisar.</>} {user.role !== 'admin' && 'Somente o dono (admin) pode gerenciar a equipe.'}</p>
          <table className="data">
            <thead><tr><th>Nome</th><th>Perfil</th><th>PIN</th><th></th></tr></thead>
            <tbody>
              {db.users.map((u: User) => (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong></td>
                  <td>{roleLabel(u.role)}</td>
                  <td>
                    <input type="password" defaultValue={u.pin} style={{ width: 110, padding: '6px 8px', border: '1px solid var(--line)', borderRadius: 6 }}
                      disabled={user.role !== 'admin'}
                      onBlur={(e) => { const v = e.target.value.trim(); if (v && v.length >= 4 && v !== u.pin) update((d) => { const x = d.users.find((y) => y.id === u.id); if (x) x.pin = v; }); }} />
                  </td>
                  <td>{user.role === 'admin' && db.users.length > 1 && <button className="link-btn" onClick={async () => { if (await confirmPopup(`Excluir ${u.name}?`)) update((d) => { d.users = d.users.filter((y) => y.id !== u.id); }); }}>Excluir</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {user.role === 'admin' && (
            <form onSubmit={addUser} style={{ marginTop: 16 }}>
              <h3>Adicionar pessoa</h3>
              <div className="toolbar">
                <input placeholder="Nome" value={newUserName} onChange={(e) => setNewUserName(e.target.value)} />
                <select value={newUserRole} onChange={(e) => setNewUserRole(e.target.value as 'admin' | 'caixa' | 'tecnico')}>
                  <option value="caixa">Atendente / Caixa</option>
                  <option value="tecnico">Técnico</option>
                  <option value="admin">Admin / Dono</option>
                </select>
                <input placeholder="PIN (mín. 4 dígitos)" value={newUserPin} onChange={(e) => setNewUserPin(e.target.value)} style={{ width: 170 }} />
                <button className="btn" type="submit">Adicionar</button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
