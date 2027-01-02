import type { DB, User } from '../types';
import { fmtDateTime } from '../store';
import TechnicianSettings from './TechnicianSettings';

/**
 * Avisos da atendente (02/01/2027, pedido do Dhiego): lista
 * completa igual era antes — pendente, enviado e descartado, do
 * mais recente ao mais antigo, com selinho no menu contando só os
 * pendentes. Somente leitura — editar/descartar aviso, modelo de
 * mensagem automática e Dados da loja continuam só do Dono
 * (servidor barra, migração 20270102000007). A troca da própria
 * senha continua na mesma tela, embaixo da lista.
 */
export default function AttendantNotices({ db, user }: { db: DB; user: User }) {
  const avisos = [...db.notifications].sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || ''),
  );
  const pendentes = avisos.filter((n) => n.status === 'pendente').length;
  return (
    <div>
      <h1>Avisos</h1>
      <p className="subtitle">
        {avisos.length === 0
          ? 'Nenhum aviso gerado ainda.'
          : pendentes === 0
            ? 'Nenhum aviso aguardando envio. Abaixo, os enviados e descartados.'
            : `${pendentes} aviso(s) aguardando envio pelo WhatsApp da loja. Eles saem sozinhos em horário comercial, com o programinha do PC da loja aberto.`}
      </p>
      {avisos.map((n) => (
        <div key={n.id} style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 14, marginBottom: 12, maxWidth: 760 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <strong>{n.kind === 'unitv' ? (n.title || 'UniTV') : `OS #${n.orderNumber}`} — {n.phone || 'cliente sem telefone (aviso interno)'}</strong>
            <span className={n.status === 'pendente' ? 'pill amber' : n.status === 'enviado' ? 'pill green' : 'pill gray'}>{n.status}{n.sentVia === 'automatico' ? ' · automático' : n.sentVia === 'oficial' ? ` · oficial${n.officialStatus ? `/${n.officialStatus}` : ''}` : ''}</span>
          </div>
          <p className="small" style={{ margin: '8px 0' }}>{fmtDateTime(n.createdAt)}{n.createdBy?.id === 'shoficina' ? ' · via sincronização do SHOficina' : ''}{n.autoError && n.status === 'pendente' ? ` — ${n.autoError}` : ''}</p>
          <p style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{n.message}</p>
          {!n.phone && n.status === 'pendente' && (
            <div className="small" style={{ marginTop: 4, color: '#b45309' }}>Sem telefone cadastrado — este aviso não sai até cadastrar o número do cliente.</div>
          )}
        </div>
      ))}
      <div style={{ marginTop: 24 }}>
        <TechnicianSettings user={user} />
      </div>
    </div>
  );
}
