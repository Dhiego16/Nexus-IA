import { LOGO_DATA_URI } from '../logo';
import type { Customer, Sale, ServiceOrder, Settings } from '../types';
import { brl, fmtDateTime, fmtExpectedDate, orderTotal } from '../store';

export type PrintFormat = 'thermal-80' | 'thermal-58' | 'a4';

export function PrintDoc({
  format,
  settings,
  order,
  customer,
  sale,
  orderNumbers,
}: {
  format: PrintFormat;
  settings: Settings;
  order?: ServiceOrder;
  customer?: Customer | null;
  sale?: Sale;
  /** Números das OS vinculadas à venda (o id não é legível no cupom). */
  orderNumbers?: number[];
}) {
  const cls = `print-area ${format === 'a4' ? 'a4' : format}`;
  return (
    <div className={cls} id="print-area">
      <div className="p-center">
        <img src={LOGO_DATA_URI} alt={settings.shopName} style={{ maxHeight: format === 'a4' ? 110 : 90 }} />
        <div><strong>{settings.shopName}</strong></div>
        <div>{settings.address}</div>
        <div>WhatsApp: {settings.phone}</div>
      </div>
      <hr />
      {order && (
        <>
          <div className="p-center"><strong>ORDEM DE SERVIÇO #{order.number}</strong></div>
          <div>Data: {fmtDateTime(order.createdAt)}</div>
          <div>Cliente: {customer?.name || '—'}</div>
          <div>Telefone: {customer?.phone || '—'}</div>
          <div>Aparelho: {order.deviceBrand} {order.deviceModel}</div>
          <div>Defeito: {order.defect}</div>
          {order.diagnosis && <div>Diagnóstico: {order.diagnosis}</div>}
          {order.serviceDone && <div>Serviço: {order.serviceDone}</div>}
          <div>Status: {order.status}</div>
          <div>Previsão: {fmtExpectedDate(order.expectedDate)}</div>
          <hr />
          <table>
            <tbody>
              <tr><td>Mão de obra</td><td style={{ textAlign: 'right' }}>{brl(order.laborCost)}</td></tr>
              {order.parts.map((p, i) => (
                <tr key={i}><td>{p.qty}x {p.name}</td><td style={{ textAlign: 'right' }}>{brl(p.price * p.qty)}</td></tr>
              ))}
              {order.discount > 0 && <tr><td>Desconto</td><td style={{ textAlign: 'right' }}>- {brl(order.discount)}</td></tr>}
              <tr><td><strong>Total</strong></td><td style={{ textAlign: 'right' }}><strong>{brl(orderTotal(order))}</strong></td></tr>
              <tr><td>Pagamento</td><td style={{ textAlign: 'right' }}>{order.paid ? `Pago (${order.paymentMethod || '—'})` : 'A receber'}</td></tr>
            </tbody>
          </table>
          <hr />
          <div>Garantia de {settings.warrantyMonths} meses para o serviço e peças trocadas, conforme condições da loja.</div>
          {format === 'a4' && (
            <div className="sig">
              <div>Cliente</div>
              <div>{settings.shopName}</div>
            </div>
          )}
        </>
      )}
      {sale && (
        <>
          <div className="p-center"><strong>CUPOM DE VENDA #{sale.number}</strong></div>
          <div>Data: {fmtDateTime(sale.createdAt)}</div>
          <div>Atendente: {sale.cashier}</div>
          {orderNumbers && orderNumbers.length > 0 && <div>OS vinculada: {orderNumbers.map((n) => `#${n}`).join(', ')}</div>}
          <hr />
          <table>
            <tbody>
              {sale.items.map((it, i) => (
                <tr key={i}><td>{it.qty}x {it.name}</td><td style={{ textAlign: 'right' }}>{brl(it.price * it.qty)}</td></tr>
              ))}
              {sale.discount > 0 && <tr><td>Desconto</td><td style={{ textAlign: 'right' }}>- {brl(sale.discount)}</td></tr>}
              <tr><td><strong>Total</strong></td><td style={{ textAlign: 'right' }}><strong>{brl(sale.total)}</strong></td></tr>
              <tr><td>Pagamento</td><td style={{ textAlign: 'right' }}>{sale.paymentMethod}</td></tr>
              {sale.change > 0 && <tr><td>Troco</td><td style={{ textAlign: 'right' }}>{brl(sale.change)}</td></tr>}
            </tbody>
          </table>
          <hr />
          <div>Garantia de {settings.warrantyMonths} meses para produtos e serviços, conforme condições da loja.</div>
          <div className="p-center">Obrigado pela preferência!</div>
          {format === 'a4' && (
            <div className="sig">
              <div>Cliente</div>
              <div>{settings.shopName}</div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function PrintPreview({
  title,
  format,
  onFormat,
  onClose,
  children,
}: {
  title: string;
  format: PrintFormat;
  onFormat: (f: PrintFormat) => void;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <div className="toolbar">
          <label className="small" htmlFor="print-format"><strong>Formato:</strong></label>
          <select
            id="print-format"
            value={format}
            onChange={(e) => onFormat(e.target.value as PrintFormat)}
          >
            <option value="thermal-80">Térmica 80mm</option>
            <option value="thermal-58">Térmica 58mm</option>
            <option value="a4">Folha A4 (com assinaturas)</option>
          </select>
          <span className="spacer" />
          <span className="kbd-hint">Dica: na janela de impressão escolha a impressora térmica ou “Salvar como PDF”.</span>
        </div>
        <div style={{ border: '1px dashed var(--line)', borderRadius: 8, padding: 16, background: '#f8fafc', maxHeight: 380, overflow: 'auto' }}>
          {children}
        </div>
        <div className="actions">
          <button className="btn ghost" onClick={onClose}>Fechar</button>
          <button className="btn" onClick={() => window.print()} autoFocus>Imprimir</button>
        </div>
      </div>
    </div>
  );
}
