import { useEffect, useMemo } from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useAuth } from '@/context/AuthContext'
import api from '@/lib/api'
import PrintDocumentShell from '@/components/PrintDocumentShell'
import { formatMoney } from '@/components/ui'
import { buildDocumentBaseName } from '@/lib/documentFileName'
import { documentStatusLabel } from '@/lib/statusLabels'

type SummaryRow = {
  expense_type_id?: number | null
  type_name: string
  count: number
  amounts: Record<string, number>
}

type ExpenseRow = {
  id: number
  expense_number: string
  expense_date: string
  amount: number
  currency: string
  base_amount?: number
  reference_number?: string | null
  description?: string | null
  status: string
  expense_type?: { name?: string } | null
  cash_box?: { name?: string } | null
}

type SummaryPayload = {
  from?: string | null
  to?: string | null
  currencies: string[]
  rows: SummaryRow[]
  totals: Record<string, number>
  count: number
}

export default function ExpensesPrintPage() {
  const { t } = useTranslation()
  const { user, loading: authLoading, hasPermission } = useAuth()
  const [params] = useSearchParams()
  const from = params.get('from') || ''
  const to = params.get('to') || ''
  const q = params.get('q') || ''

  const queryParams = useMemo(() => ({
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(q ? { q } : {}),
  }), [from, to, q])

  const summary = useQuery({
    queryKey: ['expenses-summary-print', from, to],
    enabled: !!user && hasPermission('expenses.view'),
    queryFn: async () =>
      (await api.get('/expenses/summary', { params: { from: from || undefined, to: to || undefined } })).data.data as SummaryPayload,
  })

  const expenses = useQuery({
    queryKey: ['expenses-print', queryParams],
    enabled: !!user && hasPermission('expenses.view'),
    queryFn: async () => (await api.get('/expenses', { params: queryParams })).data.data as ExpenseRow[],
  })

  const fileBaseName = useMemo(
    () => buildDocumentBaseName(t('expenses.title'), from || to ? `${from || '…'}_${to || '…'}` : undefined),
    [t, from, to],
  )

  useEffect(() => {
    document.title = fileBaseName
  }, [fileBaseName])

  if (authLoading) {
    return <div className="p-8 text-center text-sm text-black/55">{t('common.loading')}</div>
  }
  if (!user) return <Navigate to="/login" replace />
  if (!hasPermission('expenses.view')) {
    return <div className="p-8 text-center text-sm text-danger">{t('expenses.noPermission')}</div>
  }
  if (summary.isLoading || expenses.isLoading) {
    return <div className="p-8 text-center text-sm text-black/55">{t('common.loading')}</div>
  }
  if (summary.error || expenses.error || !summary.data) {
    return <div className="p-8 text-center text-sm text-danger">{t('expenses.loadFailed')}</div>
  }

  const currencyCols = summary.data.currencies || []
  const rows = expenses.data || []

  return (
    <PrintDocumentShell
      hint={t('expenses.printPreviewHint')}
      fileName={fileBaseName}
      brandSelectable={false}
    >
      <div className="space-y-6 text-sm">
        <header className="border-b border-black/10 pb-3">
          <h1 className="text-xl font-bold">{t('expenses.title')}</h1>
          <p className="mt-1 text-black/60">
            {from || to
              ? `${t('settings.from')}: ${from || '—'} — ${t('settings.to')}: ${to || '—'}`
              : t('expenses.allPeriods')}
          </p>
        </header>

        <section>
          <h2 className="mb-2 text-base font-semibold">{t('expenses.summaryByType')}</h2>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-black/20 text-right">
                <th className="py-2 pe-2 font-semibold">{t('expenses.type')}</th>
                <th className="py-2 pe-2 font-semibold">{t('expenses.movementCount')}</th>
                {currencyCols.map((cur) => (
                  <th key={cur} className="py-2 pe-2 font-semibold">{cur}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {summary.data.rows.map((row) => (
                <tr key={`${row.expense_type_id ?? 'none'}-${row.type_name}`} className="border-b border-black/10">
                  <td className="py-2 pe-2">{row.type_name}</td>
                  <td className="py-2 pe-2 tabular-nums">{row.count}</td>
                  {currencyCols.map((cur) => (
                    <td key={cur} className="py-2 pe-2 tabular-nums font-medium">
                      {Number(row.amounts?.[cur] || 0) > 0 ? formatMoney(row.amounts[cur], cur) : '—'}
                    </td>
                  ))}
                </tr>
              ))}
              {summary.data.rows.length === 0 && (
                <tr>
                  <td colSpan={2 + currencyCols.length} className="py-4 text-center text-black/50">{t('expenses.empty')}</td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr className="border-t border-black/20 font-semibold">
                <td className="py-2 pe-2">{t('common.total')}</td>
                <td className="py-2 pe-2 tabular-nums">{summary.data.count}</td>
                {currencyCols.map((cur) => (
                  <td key={cur} className="py-2 pe-2 tabular-nums">
                    {formatMoney(summary.data.totals?.[cur] || 0, cur)}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </section>

        <section>
          <h2 className="mb-2 text-base font-semibold">{t('expenses.details')}</h2>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-black/20 text-right">
                <th className="py-2 pe-2 font-semibold">{t('common.number')}</th>
                <th className="py-2 pe-2 font-semibold">{t('common.date')}</th>
                <th className="py-2 pe-2 font-semibold">{t('expenses.type')}</th>
                <th className="py-2 pe-2 font-semibold">{t('common.amount')}</th>
                <th className="py-2 pe-2 font-semibold">{t('expenses.description')}</th>
                <th className="py-2 font-semibold">{t('common.status')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-black/10">
                  <td className="py-2 pe-2 font-mono text-xs">{row.expense_number}</td>
                  <td className="py-2 pe-2 tabular-nums whitespace-nowrap">{String(row.expense_date).slice(0, 10)}</td>
                  <td className="py-2 pe-2">{row.expense_type?.name || '—'}</td>
                  <td className="py-2 pe-2 tabular-nums">{formatMoney(row.amount, row.currency)}</td>
                  <td className="py-2 pe-2">{row.description || row.reference_number || '—'}</td>
                  <td className="py-2">{documentStatusLabel(row.status)}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-4 text-center text-black/50">{t('expenses.empty')}</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>
    </PrintDocumentShell>
  )
}
