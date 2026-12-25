import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Printer } from 'lucide-react'
import api from '@/lib/api'
import { formatDateLocal, todayYmd, yearStartYmd } from '@/lib/dates'
import { LOGO } from '@/lib/brand'
import { openPrintPopup } from '@/lib/printPopup'
import PartnerStatementPanel from '@/components/PartnerStatementPanel'
import type { PartnerStatementData } from '@/components/StatementPrintView'
import WhatsAppSendButton from '@/components/WhatsAppSendButton'
import ExcelExportButton from '@/components/ExcelExportButton'
import PdfExportButton from '@/components/PdfExportButton'
import { buildDocumentBaseName } from '@/lib/documentFileName'
import { formatWhatsAppPeriod, statementMessageDetails } from '@/lib/whatsappDraft'
import SearchableSelect from '@/components/SearchableSelect'
import { Button, EmptyState, Field, LoadingBlock, PageHeader, Panel, StatTile, Tabs, formatMoney, formatQuantity, inputClass } from '@/components/ui'
import { productLabel } from '@/lib/productLabel'
import { useAuth } from '@/context/AuthContext'

type ReportKey =
  | 'branch-complete'
  | 'trial-balance'
  | 'general-ledger'
  | 'income-statement'
  | 'balance-sheet'
  | 'cash-flow'
  | 'sales'
  | 'sold-products'
  | 'purchases'
  | 'inventory'
  | 'profit'
  | 'tax'
  | 'customer-statement'
  | 'supplier-statement'
  | 'product-movement'

const reportTitleFallback: Record<ReportKey, string> = {
  'branch-complete': 'تقرير الفرع الشامل',
  'trial-balance': 'ميزان المراجعة',
  'general-ledger': 'دفتر الأستاذ العام',
  'income-statement': 'قائمة الدخل (الأرباح والخسائر)',
  'balance-sheet': 'الميزانية العمومية',
  'cash-flow': 'قائمة التدفقات النقدية',
  sales: 'تقرير المبيعات',
  'sold-products': 'جرد المواد المباعة',
  purchases: 'تقرير المشتريات',
  inventory: 'تقرير المخزون',
  profit: 'تقرير مجمل الربح',
  tax: 'تقرير الضريبة',
  'customer-statement': 'كشف حساب عميل',
  'supplier-statement': 'كشف حساب مورد',
  'product-movement': 'حركة صنف',
}

const profitsReportKeys: ReportKey[] = ['income-statement', 'profit']

export default function ReportsPage() {
  const { t } = useTranslation()
  const { hasPermission } = useAuth()
  const canProfits = hasPermission('reports.profits.view')
  const canCapital = hasPermission('reports.capital.view')
  const visibleReportKeys = useMemo(
    () =>
      (Object.keys(reportTitleFallback) as ReportKey[]).filter((key) => {
        if (profitsReportKeys.includes(key) && !canProfits) return false
        return true
      }),
    [canProfits],
  )
  const [selectedTab, setTab] = useState<ReportKey>('trial-balance')
  const tab = visibleReportKeys.includes(selectedTab) ? selectedTab : (visibleReportKeys[0] || 'trial-balance')
  const [from, setFrom] = useState(yearStartYmd)
  const [to, setTo] = useState(todayYmd)
  const [branchId, setBranchId] = useState('')
  const [warehouseId, setWarehouseId] = useState('')
  const [customerId, setCustomerId] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [productId, setProductId] = useState('')

  const [accountId, setAccountId] = useState('')

  const branches = useQuery({ queryKey: ['branches'], queryFn: async () => (await api.get('/branches')).data.data })
  const warehouses = useQuery({
    queryKey: ['warehouses'],
    queryFn: async () => (await api.get('/warehouses')).data.data,
    enabled: tab === 'inventory' || tab === 'product-movement' || tab === 'sold-products',
  })
  const accounts = useQuery({
    queryKey: ['accounts', canCapital],
    queryFn: async () => (await api.get('/accounts')).data.data as { id: number; code: string; name: string; is_group: boolean }[],
    enabled: tab === 'general-ledger' || tab === 'trial-balance',
  })
  const showingAccountStatement = tab === 'general-ledger' || (tab === 'trial-balance' && !!accountId)
  const exportReportKey = showingAccountStatement ? 'general-ledger' : tab
  const customers = useQuery({
    queryKey: ['customers'],
    queryFn: async () => (await api.get('/customers')).data.data,
    enabled: tab === 'customer-statement',
  })
  const suppliers = useQuery({
    queryKey: ['suppliers'],
    queryFn: async () => (await api.get('/suppliers')).data.data,
    enabled: tab === 'supplier-statement',
  })
  const products = useQuery({
    queryKey: ['products'],
    queryFn: async () => (await api.get('/products')).data.data,
    enabled: tab === 'product-movement',
  })
  const currencies = useQuery({
    queryKey: ['currencies'],
    queryFn: async () => (await api.get('/currencies')).data.data as { base_currency: string },
  })
  const base = currencies.data?.base_currency || 'USD'

  const reportUrl = useMemo(() => {
    if (tab === 'branch-complete') return branchId ? '/reports/branch-complete' : null
    if (tab === 'general-ledger' || (tab === 'trial-balance' && accountId)) return accountId ? '/reports/general-ledger' : null
    if (tab === 'customer-statement') return customerId ? `/customers/${customerId}/statement` : null
    if (tab === 'supplier-statement') return supplierId ? `/suppliers/${supplierId}/statement` : null
    if (tab === 'product-movement') return productId ? `/reports/product-movement/${productId}` : null
    return `/reports/${tab}`
  }, [tab, customerId, supplierId, productId, accountId, branchId])

  const report = useQuery({
    queryKey: ['report', tab, from, to, branchId, warehouseId, customerId, supplierId, productId, accountId],
    enabled: !!reportUrl,
    queryFn: async () => {
      const params: Record<string, string> = {}
      if (tab === 'general-ledger' || (tab === 'trial-balance' && accountId)) {
        params.account_id = accountId
        params.from = from
        params.to = to
      } else if (tab === 'trial-balance' || tab === 'balance-sheet') {
        params.as_of = to
      } else if (tab !== 'inventory') {
        params.from = from
        params.to = to
      }
      if (branchId && tab !== 'customer-statement' && tab !== 'supplier-statement') {
        params.branch_id = branchId
      }
      if (warehouseId && (tab === 'inventory' || tab === 'product-movement' || tab === 'sold-products')) {
        params.warehouse_id = warehouseId
      }
      return (await api.get(reportUrl!, { params })).data.data
    },
  })

  function printReport() {
    if (tab === 'customer-statement' && customerId) {
      const qs = new URLSearchParams({ from, to }).toString()
      openPrintPopup(`/print/customers/${customerId}/statement?${qs}`)
      return
    }
    if (tab === 'supplier-statement' && supplierId) {
      const qs = new URLSearchParams({ from, to }).toString()
      openPrintPopup(`/print/suppliers/${supplierId}/statement?${qs}`)
      return
    }
    window.print()
  }

  const statementPhone = (() => {
    if (tab === 'customer-statement' && customerId) {
      const c = (customers.data || []).find((x: { id: number }) => String(x.id) === customerId) as { phone?: string } | undefined
      return c?.phone || ''
    }
    if (tab === 'supplier-statement' && supplierId) {
      const s = (suppliers.data || []).find((x: { id: number }) => String(x.id) === supplierId) as { phone?: string } | undefined
      return s?.phone || ''
    }
    return ''
  })()

  const statementPartnerName = (() => {
    if (tab === 'customer-statement' && customerId) {
      const c = (customers.data || []).find((x: { id: number }) => String(x.id) === customerId) as { name?: string } | undefined
      return c?.name || ''
    }
    if (tab === 'supplier-statement' && supplierId) {
      const s = (suppliers.data || []).find((x: { id: number }) => String(x.id) === supplierId) as { name?: string } | undefined
      return s?.name || ''
    }
    return ''
  })()

  const reportDocLabel =
    tab === 'customer-statement' || tab === 'supplier-statement'
      ? t('documents.accountStatement')
      : showingAccountStatement
        ? t('reports.accountStatement')
        : reportTitleFallback[tab]

  const reportFileName =
    tab === 'customer-statement' || tab === 'supplier-statement'
      ? buildDocumentBaseName(t('documents.accountStatement'), statementPartnerName)
      : showingAccountStatement
        ? t('reports.accountStatement')
        : reportDocLabel

  const reportMessageDetails =
    tab === 'customer-statement' || tab === 'supplier-statement'
      ? statementMessageDetails(t, {
          partnerName: statementPartnerName,
          partnerKind: tab === 'supplier-statement' ? 'supplier' : 'customer',
          from,
          to,
        })
      : [formatWhatsAppPeriod(t, from, to)].filter((x): x is string => Boolean(x))

  const statementPrintPath = (() => {
    if (tab === 'customer-statement' && customerId) {
      return `/print/customers/${customerId}/statement?${new URLSearchParams({ from, to }).toString()}`
    }
    if (tab === 'supplier-statement' && supplierId) {
      return `/print/suppliers/${supplierId}/statement?${new URLSearchParams({ from, to }).toString()}`
    }
    return undefined
  })()

  const exportDisabled =
    (tab === 'customer-statement' && !customerId) ||
    (tab === 'supplier-statement' && !supplierId) ||
    (tab === 'product-movement' && !productId) ||
    (showingAccountStatement && !accountId) ||
    (tab === 'branch-complete' && !branchId) ||
    !report.data

  const whatsappDisabled = exportDisabled

  return (
    <div className="page-layout">
      <PageHeader
        title="التقارير"
        subtitle="تقارير مالية وتشغيلية بالعملة الأساسية مع دعم الطباعة وتصدير PDF"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ExcelExportButton
              className="print-hide"
              disabled={
                (tab === 'customer-statement' && !customerId) ||
                (tab === 'supplier-statement' && !supplierId) ||
                (tab === 'product-movement' && !productId) ||
                (showingAccountStatement && !accountId) ||
                (tab === 'branch-complete' && !branchId)
              }
              path={`/exports/reports/${exportReportKey}`}
              params={{
                from,
                to,
                as_of: to,
                branch_id: branchId || undefined,
                warehouse_id: warehouseId || undefined,
                customer_id: customerId || undefined,
                supplier_id: supplierId || undefined,
                product_id: productId || undefined,
                account_id: accountId || undefined,
              }}
            />
            <Button
              variant="secondary"
              className="print-hide"
              onClick={printReport}
              disabled={
                (tab === 'customer-statement' && !customerId) ||
                (tab === 'supplier-statement' && !supplierId)
              }
            >
              <Printer size={16} /> {t('common.print')}
            </Button>
            <PdfExportButton
              className="print-hide"
              disabled={exportDisabled}
              fileName={reportFileName}
              captureSelector=".print-area"
              printPath={statementPrintPath}
            />
            <WhatsAppSendButton
              className="print-hide"
              disabled={whatsappDisabled}
              defaultPhone={statementPhone}
              captureSelector=".print-area"
              printPath={statementPrintPath}
              fileName={reportFileName}
              documentLabel={reportDocLabel}
              messageDetails={reportMessageDetails}
              excelPath={`/exports/reports/${exportReportKey}`}
              excelParams={{
                from,
                to,
                as_of: to,
                branch_id: branchId || undefined,
                warehouse_id: warehouseId || undefined,
                customer_id: customerId || undefined,
                supplier_id: supplierId || undefined,
                product_id: productId || undefined,
                account_id: accountId || undefined,
              }}
            />
          </div>
        }
      />

      <Tabs
        tabs={visibleReportKeys.map((id) => ({
          id,
          label: id === 'general-ledger' ? t('reports.generalLedger') : reportTitleFallback[id],
        }))}
        active={tab}
        onChange={(id) => { setTab(id as ReportKey); setAccountId('') }}
      />

      <div className="print-hide flex flex-wrap gap-3">
        {tab !== 'inventory' && tab !== 'balance-sheet' && (tab !== 'trial-balance' || !!accountId) && (
          <Field label="من"><input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        )}
        <Field label={(tab === 'trial-balance' && !accountId) || tab === 'balance-sheet' ? 'بتاريخ' : 'إلى'}>
          <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        {tab !== 'customer-statement' && tab !== 'supplier-statement' && (
          <Field label={t('common.branch')}>
            <select className={inputClass} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">{tab === 'branch-complete' ? 'اختر فرعاً' : t('common.allBranches')}</option>
              {(branches.data || []).map((b: { id: number; name: string }) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </Field>
        )}
        {(tab === 'inventory' || tab === 'product-movement' || tab === 'sold-products') && (
          <Field label={t('common.warehouse')}>
            <select className={inputClass} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              <option value="">{t('common.allWarehouses')}</option>
              {(warehouses.data || []).map((w: { id: number; name: string }) => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
            </select>
          </Field>
        )}
        {tab === 'customer-statement' && (
          <Field label="العميل">
            <select className={inputClass} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">اختر عميلاً</option>
              {(customers.data || []).map((c: { id: number; name: string; code: string }) => (
                <option key={c.id} value={c.id}>{c.code} — {c.name}</option>
              ))}
            </select>
          </Field>
        )}
        {tab === 'supplier-statement' && (
          <Field label="المورد">
            <select className={inputClass} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">اختر مورداً</option>
              {(suppliers.data || []).map((s: { id: number; name: string; code: string }) => (
                <option key={s.id} value={s.id}>{s.code} — {s.name}</option>
              ))}
            </select>
          </Field>
        )}
        {tab === 'product-movement' && (
          <Field label="الصنف" hint={t('common.typeToSearchHint', { count: (products.data || []).length || 2 })}>
            <SearchableSelect
              value={productId}
              onChange={setProductId}
              required
              options={(products.data || []).map((p: { id: number; name: string; sku: string; brand?: string; model?: string }) => ({
                value: String(p.id),
                label: `${p.sku} — ${productLabel(p)}`,
              }))}
              placeholder="اختر صنفاً"
            />
          </Field>
        )}
        {(tab === 'general-ledger' || tab === 'trial-balance') && (
          <Field
            label={tab === 'trial-balance' ? t('reports.accountStatement') : t('reports.selectAccount')}
            hint={tab === 'trial-balance' ? t('reports.accountStatementHint') : t('common.typeToSearchHint', { count: (accounts.data || []).filter((a) => !a.is_group).length || 2 })}
          >
            <SearchableSelect
              value={accountId}
              onChange={setAccountId}
              required={tab === 'general-ledger'}
              options={(accounts.data || []).filter((a) => !a.is_group).map((a) => ({
                value: String(a.id),
                label: `${a.code} — ${a.name}`,
              }))}
              placeholder={tab === 'trial-balance' ? t('reports.accountStatementHint') : t('reports.selectAccount')}
            />
          </Field>
        )}
        {tab === 'trial-balance' && accountId && (
          <Button variant="secondary" onClick={() => setAccountId('')}>{t('reports.backToTrialBalance')}</Button>
        )}
      </div>

      <Panel className="print-area" data-print-ready={report.data ? '1' : undefined}>
        <div className="print-brand-header hidden border-b border-black/10 px-4 py-3 print:flex">
          {/* First in RTL → visual right: company + report title */}
          <div className="min-w-0 text-start">
            <p className="text-lg font-bold">{t('app.name')} — Syna Co</p>
            <p className="text-sm font-semibold">
              {showingAccountStatement ? t('reports.accountStatement') : reportTitleFallback[tab]}
            </p>
            <p className="mt-1 text-xs text-black/60">
              العملة الأساسية: {base}
              {tab !== 'inventory' && ` · الفترة: ${from} → ${to}`}
              {branchId && ` · فرع محدد`}
              {warehouseId && ` · مخزن محدد`}
            </p>
          </div>
          {/* Second in RTL → visual left: logo */}
          <img src={LOGO.print} alt="SYNAMOR TECHNOLOGY" className="brand-logo brand-logo--print print-logo" />
        </div>

        {!reportUrl && <EmptyState title={tab === 'branch-complete' ? 'اختر فرعاً لعرض التقرير' : 'اختر عنصراً لعرض التقرير'} />}
        {reportUrl && report.isLoading && <LoadingBlock />}
        {report.error && <p className="p-4 text-danger">تعذر تحميل التقرير</p>}
        {report.data && (
          <div className="space-y-4 p-4 text-sm">
            {tab === 'branch-complete' && (
              <div className="space-y-4">
                <p className="font-semibold">
                  {report.data.branch?.code} — {report.data.branch?.name}
                  <span className="ms-2 text-xs font-normal text-black/50">({report.data.from} → {report.data.to})</span>
                </p>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <StatTile label="المبيعات" value={formatMoney(report.data.sales?.total || 0, base)} hint={`${report.data.sales?.count || 0} فاتورة`} tone="teal" />
                  <StatTile label="المشتريات" value={formatMoney(report.data.purchases?.total || 0, base)} hint={`${report.data.purchases?.count || 0} فاتورة`} />
                  {canProfits && report.data.profit && (
                    <StatTile label="مجمل الربح" value={formatMoney(report.data.profit?.gross_profit || 0, base)} tone="success" />
                  )}
                  <StatTile label={t('dashboard.receivables')} value={formatMoney(report.data.receivables || 0, base)} tone="amber" />
                  <StatTile label={t('dashboard.payables')} value={formatMoney(report.data.payables || 0, base)} />
                  <StatTile label="قيمة المخزون" value={formatMoney(report.data.stock_value || 0, base)} />
                </div>
                {(report.data.cash_boxes || []).length > 0 && (
                  <div>
                    <h3 className="mb-2 font-semibold">صناديق الفرع</h3>
                    <table className="data-table">
                      <thead><tr><th>رمز</th><th>اسم</th><th>عملة</th></tr></thead>
                      <tbody>
                        {(report.data.cash_boxes || []).map((c: { id: number; code: string; name: string; currency?: string }) => (
                          <tr key={c.id}><td className="font-mono">{c.code}</td><td>{c.name}</td><td>{c.currency || base}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="rounded-lg bg-mist/60 p-3 text-sm">
                  <p>ضريبة مخرجات: {formatMoney(report.data.tax?.output_vat || 0, base)}</p>
                  <p>ضريبة مدخلات: {formatMoney(report.data.tax?.input_vat || 0, base)}</p>
                  <p className="font-semibold">صافي الضريبة: {formatMoney(report.data.tax?.net_vat || 0, base)}</p>
                </div>
              </div>
            )}

            {tab === 'trial-balance' && !accountId && (
              <div className="table-wrap">
                <table className="data-table">
                  <thead><tr><th>رمز</th><th>حساب</th><th>مدين</th><th>دائن</th><th>الرصيد</th></tr></thead>
                  <tbody>
                    {(report.data.rows || []).map((r: { account_id?: number; code: string; name: string; debit: number; credit: number }) => {
                      const net = Number(r.debit || 0) - Number(r.credit || 0)
                      const balanceText = Math.abs(net) < 0.005
                        ? formatMoney(0, base)
                        : `${formatMoney(Math.abs(net), base)} ${net > 0 ? 'مدين' : 'دائن'}`
                      return (
                      <tr
                        key={r.code}
                        className={r.account_id ? 'row-clickable' : undefined}
                        onClick={() => { if (r.account_id) setAccountId(String(r.account_id)) }}
                      >
                        <td className="font-mono">{r.code}</td>
                        <td>{r.name}</td>
                        <td className="tabular-nums">{formatMoney(r.debit, base)}</td>
                        <td className="tabular-nums">{formatMoney(r.credit, base)}</td>
                        <td className="tabular-nums">{balanceText}</td>
                      </tr>
                      )
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="font-semibold"><td colSpan={2}>الإجمالي</td><td>{formatMoney(report.data.total_debit, base)}</td><td>{formatMoney(report.data.total_credit, base)}</td><td></td></tr>
                  </tfoot>
                </table>
              </div>
            )}

            {showingAccountStatement && (
              <div>
                <p className="mb-3 font-semibold">
                  {report.data.account?.code} — {report.data.account?.name}
                </p>
                <div className="mb-3 grid gap-2 sm:grid-cols-2">
                  <p>{t('reports.openingBalance')}: <strong>{formatMoney(report.data.opening_balance, base)}</strong></p>
                  <p>{t('reports.closingBalance')}: <strong>{formatMoney(report.data.closing_balance, base)}</strong></p>
                </div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>{t('common.date')}</th>
                      <th>{t('reports.entryNumber')}</th>
                      <th>{t('reports.description')}</th>
                      <th>{t('common.debit')}</th>
                      <th>{t('common.credit')}</th>
                      <th>{t('common.balance')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report.data.rows || []).map((r: {
                      date: string
                      entry_number: string
                      description: string
                      debit: number
                      credit: number
                      balance: number
                    }, i: number) => (
                      <tr key={i}>
                        <td>{r.date}</td>
                        <td className="font-mono">{r.entry_number}</td>
                        <td>{r.description}</td>
                        <td className="tabular-nums">{formatMoney(r.debit, base)}</td>
                        <td className="tabular-nums">{formatMoney(r.credit, base)}</td>
                        <td className="tabular-nums">{formatMoney(r.balance, base)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {tab === 'income-statement' && (
              <div className="space-y-4">
                <section>
                  <h3 className="mb-2 font-semibold text-teal">الإيرادات</h3>
                  <table className="data-table">
                    <tbody>
                      {(report.data.revenue?.rows || []).map((r: { code: string; name: string; amount: number }) => (
                        <tr key={r.code}><td className="font-mono">{r.code}</td><td>{r.name}</td><td className="tabular-nums">{formatMoney(r.amount, base)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="mt-2 font-semibold">الإجمالي: {formatMoney(report.data.revenue?.total || 0, base)}</p>
                </section>
                <section>
                  <h3 className="mb-2 font-semibold text-amber">المصروفات</h3>
                  <table className="data-table">
                    <tbody>
                      {(report.data.expense?.rows || []).map((r: { code: string; name: string; amount: number }) => (
                        <tr key={r.code}><td className="font-mono">{r.code}</td><td>{r.name}</td><td className="tabular-nums">{formatMoney(r.amount, base)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="mt-2 font-semibold">الإجمالي: {formatMoney(report.data.expense?.total || 0, base)}</p>
                </section>
                <p className="rounded-lg bg-teal-soft/50 px-4 py-3 text-lg font-bold text-teal-dark">
                  صافي الدخل: {formatMoney(report.data.net_income, base)}
                </p>
              </div>
            )}

            {tab === 'balance-sheet' && (
              <div className="grid gap-6 md:grid-cols-3">
                {[
                  { title: 'الأصول', total: report.data.total_assets, rows: report.data.assets, show: true },
                  { title: 'الخصوم', total: report.data.total_liabilities, rows: report.data.liabilities, show: true },
                  { title: 'حقوق الملكية', total: report.data.total_equity, rows: report.data.equity, show: canCapital && !report.data.capital_redacted },
                ].filter((col) => col.show).map((col) => (
                  <div key={col.title}>
                    <h3 className="mb-2 font-semibold">{col.title}</h3>
                    <ul className="space-y-1 text-xs">
                      {(col.rows || []).map((r: { code: string; name: string; balance: number }) => (
                        <li key={r.code} className="flex justify-between gap-2 border-b border-black/5 py-1">
                          <span>{r.code} {r.name}</span>
                          <span className="tabular-nums">{formatMoney(r.balance, base)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 font-bold">{formatMoney(col.total || 0, base)}</p>
                  </div>
                ))}
                {canProfits && report.data.net_income != null && (
                  <p className="md:col-span-3 text-sm text-black/55">يشمل صافي دخل الفترة ضمن الملكية: {formatMoney(report.data.net_income || 0, base)}</p>
                )}
              </div>
            )}

            {tab === 'cash-flow' && (
              <div>
                <div className="mb-3 grid gap-3 sm:grid-cols-3">
                  <p>وارد: <strong>{formatMoney(report.data.total_inflow, base)}</strong></p>
                  <p>منصرف: <strong>{formatMoney(report.data.total_outflow, base)}</strong></p>
                  <p>صافي: <strong>{formatMoney(report.data.net, base)}</strong></p>
                </div>
                <table className="data-table">
                  <thead><tr><th>تاريخ</th><th>قيد</th><th>بيان</th><th>وارد</th><th>منصرف</th></tr></thead>
                  <tbody>
                    {(report.data.rows || []).map((r: { entry_number: string; date: string; description: string; inflow: number; outflow: number }, i: number) => (
                      <tr key={i}><td>{r.date}</td><td className="font-mono">{r.entry_number}</td><td>{r.description}</td><td>{r.inflow}</td><td>{r.outflow}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {(tab === 'sales' || tab === 'purchases') && (
              <div>
                <p className="mb-3">عدد المستندات: {report.data.count} — الإجمالي (أساس): <strong>{formatMoney(report.data.total || report.data.total_base || 0, base)}</strong></p>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>رقم</th><th>تاريخ</th><th>{tab === 'sales' ? 'عميل' : 'مورد'}</th><th>عملة</th><th>المبلغ</th><th>بالأساس</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report.data.rows || []).map((r: {
                      id: number
                      invoice_number: string
                      invoice_date: string
                      total: number
                      base_amount?: number
                      currency?: string
                      customer?: { name: string }
                      supplier?: { name: string }
                    }) => (
                      <tr key={r.id}>
                        <td className="font-mono">{r.invoice_number}</td>
                        <td>{formatDateLocal(r.invoice_date)}</td>
                        <td>{r.customer?.name || r.supplier?.name}</td>
                        <td>{r.currency || base}</td>
                        <td className="tabular-nums">{r.total}</td>
                        <td className="tabular-nums">{r.base_amount ?? r.total}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {tab === 'sold-products' && (
              <div>
                <div className="mb-3 grid gap-2 sm:grid-cols-3">
                  <p>عدد الأصناف: <strong>{report.data.product_count || 0}</strong></p>
                  <p>إجمالي الكمية: <strong className="tabular-nums">{formatQuantity(report.data.total_quantity || 0)}</strong></p>
                  <p>المبلغ الإجمالي: <strong>{formatMoney(report.data.total || 0, report.data.currency || base)}</strong></p>
                </div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>SKU</th>
                      <th>الصنف</th>
                      <th>{t('warehouse.brand')}</th>
                      <th>{t('warehouse.model')}</th>
                      <th title={t('common.quantityUnit')}>الكمية</th>
                      <th>المبلغ الإجمالي</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(report.data.rows || []).map((r: {
                      product_id: number
                      sku?: string
                      name?: string
                      brand?: string
                      model?: string
                      quantity: number
                      amount: number
                    }) => (
                      <tr key={r.product_id}>
                        <td className="font-mono">{r.sku || '—'}</td>
                        <td>{r.name || '—'}</td>
                        <td>{r.brand || '—'}</td>
                        <td>{r.model || '—'}</td>
                        <td className="tabular-nums">{formatQuantity(r.quantity)}</td>
                        <td className="tabular-nums">{formatMoney(r.amount, report.data.currency || base)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="font-semibold">
                      <td colSpan={4}>الإجمالي</td>
                      <td className="tabular-nums">{formatQuantity(report.data.total_quantity || 0)}</td>
                      <td className="tabular-nums">{formatMoney(report.data.total || 0, report.data.currency || base)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}

            {tab === 'inventory' && (
              <div>
                <p className="mb-2">قيمة المخزون: <strong>{formatMoney(report.data.total_value, base)}</strong></p>
                <table className="data-table">
                  <thead><tr><th>SKU</th><th>اسم</th><th>{t('warehouse.brand')}</th><th>{t('warehouse.model')}</th><th>كمية</th><th>قيمة</th></tr></thead>
                  <tbody>
                    {(report.data.rows || []).map((r: { id: number; sku: string; name: string; brand?: string; model?: string; on_hand: number; value: number }) => (
                      <tr key={r.id}><td className="font-mono">{r.sku}</td><td>{r.name}</td><td>{r.brand || '—'}</td><td>{r.model || '—'}</td><td className="tabular-nums">{formatQuantity(r.on_hand)}</td><td>{formatMoney(r.value, base)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {tab === 'profit' && (
              <div className="space-y-2 rounded-lg bg-mist/60 p-4">
                <p>إجمالي المبيعات: {formatMoney(report.data.sales_gross ?? report.data.sales, base)}</p>
                <p>مرتجعات المبيعات: {formatMoney(report.data.sales_returns || 0, base)}</p>
                <p>صافي المبيعات: {formatMoney(report.data.sales, base)}</p>
                <p>إيرادات أخرى: {formatMoney(report.data.other_revenue || 0, base)}</p>
                <p>تكلفة المبيعات: {formatMoney(report.data.cogs, base)}</p>
                <p className="text-lg font-bold text-teal">مجمل الربح: {formatMoney(report.data.gross_profit, base)}</p>
              </div>
            )}

            {tab === 'tax' && (
              <div className="space-y-2">
                <p>ضريبة مخرجات: {formatMoney(report.data.output_vat, base)}</p>
                <p>ضريبة مدخلات: {formatMoney(report.data.input_vat, base)}</p>
                <p className="font-semibold">صافي: {formatMoney(report.data.net_vat, base)}</p>
                <p className="text-xs text-black/45">{report.data.note}</p>
              </div>
            )}

            {(tab === 'customer-statement' || tab === 'supplier-statement') && (
              <div className="space-y-4">
                <p className="font-semibold text-teal-dark">
                  {report.data.customer?.name || report.data.supplier?.name}
                </p>
                <PartnerStatementPanel
                  data={report.data as PartnerStatementData}
                  kind={tab === 'customer-statement' ? 'customer' : 'supplier'}
                  currency={base}
                  dense
                />
              </div>
            )}

            {tab === 'product-movement' && (
              <>
              {report.data.product && (
                <p className="mb-2 font-semibold">{report.data.product.sku} — {productLabel(report.data.product)}</p>
              )}
              <table className="data-table">
                <thead><tr><th>تاريخ</th><th>مخزن</th><th>نوع</th><th title={t('common.quantityUnit')}>كمية</th><th>ملاحظات</th></tr></thead>
                <tbody>
                  {(report.data.rows || []).map((r: {
                    id: number
                    movement_date: string
                    type: string
                    quantity: number
                    notes?: string
                    warehouse?: { name: string }
                  }) => (
                    <tr key={r.id}>
                      <td>{String(r.movement_date).slice(0, 10)}</td>
                      <td>{r.warehouse?.name}</td>
                      <td>{r.type}</td>
                      <td className="tabular-nums">{formatQuantity(r.quantity)}</td>
                      <td>{r.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </>
            )}
          </div>
        )}
      </Panel>
    </div>
  )
}
