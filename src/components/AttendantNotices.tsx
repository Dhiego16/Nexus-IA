import type { DB, User } from '../types';
import { fmtDateTime } from '../store';
import TechnicianSettings from './TechnicianSettings';

/**
 * Avisos pendentes da atendente (02/01/2027, pedido do Dhiego):
 * ela acompanha o que está aguardando envio pelo WhatsApp da loja,
 * com selinho no menu. Somente leitura — editar/descartar aviso,
 * modelo de mensagem automática e Dados da loja continuam só do
 * Dono (servidor barra, migração 20270102000007). A troca da
 * própria senha continua na mesma tela, embaixo da lista.
 */
export default function AttendantNotices({ db, user }: { db: DB; user: User }) {
  const pendentes = db.notifications
    .filter((n) => n.status === 'pendente')
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  return (
    <div>
      <h1>Avisos pendentes</h1>
      <p className="subtitle">
        {pendentes.length === 0
          ? 'Nenhum aviso aguardando envio.'
          : `${pendentes.length} aviso(s) aguardando envio pelo WhatsApp da loja. Eles saem sozinhos em horário comercial, com o programinha do PC da loja aberto.`}
      </p>
      {pendentes.length > 0 && (
        <div className="panel" style={{ maxWidth: 760 }}>
          {pendentes.map((n) => (
            <div key={n.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border, #e5e7eb)' }}>
              <strong>{n.title || (n.orderNumber ? `OS #${n.orderNumber}` : 'Aviso')}</strong>
              <span className="muted small"> • {n.createdAt ? fmtDateTime(n.createdAt) : ''}</span>
              <div className="small" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{n.message}</div>
              {!n.phone && <div className="small" style={{ marginTop: 4, color: '#b45309' }}>Sem telefone cadastrado — este aviso não sai até cadastrar o número do cliente.</div>}
              {n.autoError && <div className="small" style={{ marginTop: 4, color: '#b91c1c' }}>Última tentativa: {n.autoError}</div>}
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: 24 }}>
        <TechnicianSettings user={user} />
      </div>
    </div>
  );
}
