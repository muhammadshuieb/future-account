import { Fragment } from 'react'
import { LOGO } from '@/lib/brand'
import { todayYmd } from '@/lib/dates'
import { ProductIdentityCells } from '@/components/ProductIdentityCells'
import { formatMoney, formatQuantity, formatUnitPrice } from '@/components/ui'

export type StatementInvoiceLine = {
  quantity?: number
  unit_price?: number
  unit_cost?: number
  line_total?: number
  tax_rate?: number
  batch_no?: string | null
  serial_no?: string | null
  product?: { name?: string; sku?: string; brand?: string; model?: string } | null
}

export type StatementPaymentSplit = {
  amount?: number
  currency?: string
  exchange_rate?: number | null
  base_amount?: number | null
  applied_in_invoice?: number | null
  receipt_number?: string
}

export type StatementInvoiceDetail = {
  payment_type?: string | null
  subtotal?: number
  discount_amount?: number
  tax_amount?: number
  total?: number
  /** null/undefined hides the paid row (e.g. returns). */
  paid_amount?: number | null
  currency?: string
  notes?: string | null
  /** Multi-currency tenders on this invoice (USD + SYP, etc.). */
  payments?: StatementPaymentSplit[]
  lines?: StatementInvoiceLine[]
}

export type StatementRow = {
  date: string
  type: string
  number: string
  document_id?: number
  linked_invoice_id?: number | null
  currency?: string
  document_amount?: number
  /** e.g. "42,000.00 SYP ← SI-2026-00027" for payment rows */
  document_label?: string | null
  notes?: string | null
  debit: number
  credit: number
  balance: number
  invoice?: StatementInvoiceDetail | null
}

export type PartnerStatementData = {
  customer?: { id: number; code?: string; name: string; phone?: string }
  supplier?: { id: number; code?: string; name: string; phone?: string }
  from?: string | null
  to?: string | null
  currency?: string
  opening_balance?: number
  closing_balance?: number
  total_debit?: number
  total_credit?: number
  balance?: number
  rows?: StatementRow[]
}

const TYPE_LABELS: Record<string, string> = {
  invoice: 'فاتورة',
  receipt: 'سند قبض',
  payment: 'سند صرف',
  return: 'مرتجع',
}

const PAYMENT_TYPE_LABELS: Record<string, string> = {
  cash: 'نقدي',
  credit: 'آجل',
  partial: 'دفعة من المبلغ',
}

function BrandLogo() {
  return (
    <img
      src={LOGO.print}
      alt="SYNAMOR TECHNOLOGY"
      className="brand-logo brand-logo--print print-logo"
      onError={(e) => {
        const img = e.currentTarget
        if (img.dataset.fallback === '1') return
        img.dataset.fallback = '1'
        img.src = LOGO.default
      }}
    />
  )
}

export function statementTypeLabel(type: string): string {
  return TYPE_LABELS[type] || type
}

export function statementPaymentTypeLabel(type?: string | null): string {
  if (!type) return '—'
  return PAYMENT_TYPE_LABELS[type] || type
}

/** Receipts (customers) and supplier payments stand out in the statement grid. */
export function isStatementPaymentRow(type: string): boolean {
  return type === 'receipt' || type === 'payment'
}

/** Invoices and returns both carry expandable line-item detail in `invoice`. */
export function isStatementDetailRow(type: string): boolean {
  return type === 'invoice' || type === 'return'
}

function InvoiceDetailBlock({
  invoice,
  fallbackCurrency,
  rowType = 'invoice',
}: {
  invoice: StatementInvoiceDetail
  fallbackCurrency: string
  rowType?: string
}) {
  const docCurrency = invoice.currency || fallbackCurrency
  const lines = invoice.lines || []
  const showPayment = !!invoice.payment_type
  const showPaid = invoice.paid_amount != null

  return (
    <div className="statement-invoice-detail">
      <div className="statement-invoice-detail__meta">
        {showPayment && (
          <span>
            نوع الدفع: <strong>{statementPaymentTypeLabel(invoice.payment_type)}</strong>
          </span>
        )}
        <span>
          العملة: <strong>{docCurrency}</strong>
        </span>
        <span>
          فرعي: <strong className="tabular-nums">{formatMoney(Number(invoice.subtotal) || 0, docCurrency)}</strong>
        </span>
        {Number(invoice.discount_amount) > 0 && (
          <span>
            حسم: <strong className="tabular-nums">{formatMoney(Number(invoice.discount_amount) || 0, docCurrency)}</strong>
          </span>
        )}
        {Number(invoice.tax_amount) > 0 && (
          <span>
            ضريبة: <strong className="tabular-nums">{formatMoney(Number(invoice.tax_amount) || 0, docCurrency)}</strong>
          </span>
        )}
        <span>
          الإجمالي: <strong className="tabular-nums">{formatMoney(Number(invoice.total) || 0, docCurrency)}</strong>
        </span>
        {showPaid && (
          <span>
            المدفوع: <strong className="tabular-nums">{formatMoney(Number(invoice.paid_amount) || 0, docCurrency)}</strong>
          </span>
        )}
      </div>
      {(invoice.payments || []).length > 0 ? (
        <p className="statement-invoice-detail__notes">
          الدفعات:{' '}
          {(invoice.payments || []).map((p, i) => (
            <strong key={i} className="tabular-nums">
              {i > 0 ? ' + ' : ''}
              {formatMoney(Number(p.amount) || 0, p.currency || docCurrency)}
            </strong>
          ))}
        </p>
      ) : null}
      {invoice.notes ? (
        <p className="statement-invoice-detail__notes">ملاحظات: {invoice.notes}</p>
      ) : null}
      {lines.length > 0 && (
        <table className="statement-invoice-detail__lines">
          <thead>
            <tr>
              <th>الصنف</th>
              <th>الماركة</th>
              <th>الموديل</th>
              <th>كمية</th>
              <th>سعر</th>
              <th>الإجمالي</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, i) => {
              const unitPrice = Number(line.unit_price ?? line.unit_cost ?? 0)
              const qty = Number(line.quantity) || 0
              const lineTotal = Number(line.line_total ?? qty * unitPrice)
              return (
                <tr key={i}>
                  <ProductIdentityCells product={line.product} serialNo={line.serial_no} />
                  <td className="tabular-nums">{formatQuantity(qty)}</td>
                  <td className="tabular-nums">{formatUnitPrice(unitPrice, docCurrency)}</td>
                  <td className="tabular-nums">{formatMoney(lineTotal, docCurrency)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {lines.length === 0 && rowType === 'return' ? (
        <p className="statement-invoice-detail__notes">لا توجد بنود لهذا المرتجع</p>
      ) : null}
    </div>
  )
}

export function StatementPrintView({
  data,
  kind,
  currency = 'USD',
  documentLabel,
}: {
  data: PartnerStatementData
  kind: 'customer' | 'supplier'
  currency?: string
  documentLabel: string
}) {
  const partner = kind === 'customer' ? data.customer : data.supplier
  const opening = Number(data.opening_balance ?? 0)
  const closing = Number(data.closing_balance ?? data.balance ?? 0)
  const rows = data.rows || []
  const totalDebit = Number(
    data.total_debit ?? rows.reduce((s, r) => s + (Number(r.debit) || 0), 0),
  )
  const totalCredit = Number(
    data.total_credit ?? rows.reduce((s, r) => s + (Number(r.credit) || 0), 0),
  )
  const partnerLabel = kind === 'customer' ? 'العميل' : 'المورد'
  const period =
    data.from || data.to
      ? `${data.from || '—'} → ${data.to || '—'}`
      : 'كامل الفترة'

  return (
    <div className="statement-print" dir="rtl">
      <header className="print-brand-header statement-print__header">
        {/* First in RTL → visual right: company + report title */}
        <div className="min-w-0 text-start">
          <p className="statement-print__company">شركة ساينا — Syna Co</p>
          <p className="statement-print__brand">SYNAMOR TECHNOLOGY</p>
          <p className="statement-print__doc-title">{documentLabel}</p>
          <p className="statement-print__muted">تاريخ الطباعة: {todayYmd()}</p>
        </div>
        {/* Second in RTL → visual left: logo */}
        <BrandLogo />
      </header>

      <section className="statement-print__meta">
        <p>
          <span className="statement-print__label">{partnerLabel}: </span>
          <strong>
            {partner?.code ? `${partner.code} — ` : ''}
            {partner?.name || '—'}
          </strong>
        </p>
        {partner?.phone && (
          <p>
            <span className="statement-print__label">الهاتف: </span>
            {partner.phone}
          </p>
        )}
        <p>
          <span className="statement-print__label">الفترة: </span>
          {period}
        </p>
        <p>
          <span className="statement-print__label">العملة: </span>
          {currency}
        </p>
      </section>

      <table className="data-table statement-print__movements">
        <thead>
          <tr>
            <th>التاريخ</th>
            <th>النوع</th>
            <th>الرقم</th>
            <th>مبلغ المستند</th>
            <th>عليه ({currency})</th>
            <th>له ({currency})</th>
            <th>الرصيد ({currency})</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={7} className="statement-print__empty">
                لا توجد حركات في الفترة المحددة
              </td>
            </tr>
          ) : (
            rows.map((r, i) => {
              const docAmt = Number(r.document_amount) || 0
              const docCur = r.currency || currency
              const docText = isStatementPaymentRow(r.type)
                ? (r.document_label || (docAmt > 0 ? formatMoney(docAmt, docCur) : '—'))
                : (docAmt > 0 ? formatMoney(docAmt, docCur) : '—')
              return (
              <Fragment key={`${r.number}-${i}`}>
                <tr className={isStatementPaymentRow(r.type) ? 'statement-row--payment' : undefined}>
                  <td>{r.date}</td>
                  <td>{statementTypeLabel(r.type)}</td>
                  <td className="font-mono text-xs">{r.number}</td>
                  <td className="tabular-nums statement-print__doc-amount-cell">{docText}</td>
                  <td className="tabular-nums">{formatMoney(Number(r.debit) || 0, currency)}</td>
                  <td className="tabular-nums">{formatMoney(Number(r.credit) || 0, currency)}</td>
                  <td className="tabular-nums">{formatMoney(Number(r.balance) || 0, currency)}</td>
                </tr>
                {isStatementDetailRow(r.type) && r.invoice ? (
                  <tr className="print-avoid-break statement-print__detail-row">
                    <td colSpan={7}>
                      <InvoiceDetailBlock
                        invoice={r.invoice}
                        fallbackCurrency={currency}
                        rowType={r.type}
                      />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
              )
            })
          )}
        </tbody>
        {rows.length > 0 && (
          <tfoot>
            <tr className="font-semibold">
              <td colSpan={4}>الإجمالي</td>
              <td className="tabular-nums">{formatMoney(totalDebit, currency)}</td>
              <td className="tabular-nums">{formatMoney(totalCredit, currency)}</td>
              <td />
            </tr>
          </tfoot>
        )}
      </table>

      <section className="print-avoid-break statement-print__summary statement-print__summary--footer">
        <p>
          الرصيد الافتتاحي:{' '}
          <strong className="tabular-nums">{formatMoney(opening, currency)}</strong>
        </p>
        <p>
          إجمالي عليه:{' '}
          <strong className="tabular-nums">{formatMoney(totalDebit, currency)}</strong>
        </p>
        <p>
          إجمالي له:{' '}
          <strong className="tabular-nums">{formatMoney(totalCredit, currency)}</strong>
        </p>
        <p className="statement-print__closing-line">
          الرصيد الختامي:{' '}
          <strong className="tabular-nums">{formatMoney(closing, currency)}</strong>
        </p>
      </section>
    </div>
  )
}
