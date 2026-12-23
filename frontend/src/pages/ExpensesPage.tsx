import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Printer } from 'lucide-react'
import api from '@/lib/api'
import { todayYmd, yearStartYmd } from '@/lib/dates'
import { documentStatusLabel } from '@/lib/statusLabels'
import { useAuth } from '@/context/AuthContext'
import { useListSearch } from '@/lib/useListSearch'
import { openPrintPopup } from '@/lib/printPopup'
import AttachmentPanel, { AttachmentIcon, PendingAttachmentField, uploadAttachment } from '@/components/AttachmentPanel'
import type { CurrencyOption } from '@/components/CurrencyFields'
import ExcelExportButton from '@/components/ExcelExportButton'
import {
  Button,
  EmptyState,
  Field,
  FormStack,
  ListSearchInput,
  Modal,
  Msg,
  NumericInput,
  PageHeader,
  Panel,
  TableActions,
  formatMoney,
  inputClass,
  useFormMessage,
} from '@/components/ui'

type ExpenseType = {
  id: number
  name: string
  account_id?: number | null
  is_active?: boolean
  sort_order?: number
  expenses_count?: number
  account?: { id: number; code: string; name: string } | null
}

type CashBox = { id: number; name: string; currency?: string; is_default?: boolean; code?: string }

type ExpenseRow = {
  id: number
  expense_number: string
  expense_date: string
  amount: number
  currency: string
  exchange_rate?: number
  base_amount?: number
  reference_number?: string | null
  description?: string | null
  status: string
  attachments_count?: number
  expense_type?: ExpenseType | null
  cash_box?: CashBox | null
  expense_type_id?: number
  cash_box_id?: number
}

type SummaryRow = {
  expense_type_id?: number | null
  type_name: string
  count: number
  amounts: Record<string, number>
  currencies: { currency: string; total: number }[]
}

type SummaryPayload = {
  from?: string | null
  to?: string | null
  currencies: string[]
  rows: SummaryRow[]
  totals: Record<string, number>
  count: number
}

const emptyForm = () => ({
  expense_date: todayYmd(),
  expense_type_id: '',
  cash_box_id: '',
  amount: '',
  currency: 'USD',
  exchange_rate: '1',
  reference_number: '',
  description: '',
  status: 'posted',
})

export default function ExpensesPage() {
  const { t } = useTranslation()
  const { hasPermission } = useAuth()
  const canManage = hasPermission('expenses.manage')
  const qc = useQueryClient()
  const msg = useFormMessage()
  const search = useListSearch()
  const [from, setFrom] = useState(yearStartYmd)
  const [to, setTo] = useState(todayYmd)
  const [modal, setModal] = useState<'create' | 'view' | 'types' | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [pendingAttachment, setPendingAttachment] = useState<File | null>(null)
  const [typeName, setTypeName] = useState('')
  const [editingId, setEditingId] = useState<number | null>(null)
  const [renamingTypeId, setRenamingTypeId] = useState<number | null>(null)
  const [renameValue, setRenameValue] = useState('')

  const listParams = useMemo(() => ({
    ...search.params,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  }), [search.params, from, to])

  const expenses = useQuery({
    queryKey: ['expenses', listParams],
    queryFn: async () => (await api.get('/expenses', { params: listParams })).data.data as ExpenseRow[],
  })
  const summary = useQuery({
    queryKey: ['expenses-summary', from, to],
    queryFn: async () =>
      (await api.get('/expenses/summary', { params: { from: from || undefined, to: to || undefined } })).data.data as SummaryPayload,
  })
  const types = useQuery({
    queryKey: ['expense-types'],
    queryFn: async () => (await api.get('/expense-types')).data.data as ExpenseType[],
  })
  const typesAll = useQuery({
    queryKey: ['expense-types', 'all'],
    queryFn: async () => (await api.get('/expense-types', { params: { include_inactive: 1 } })).data.data as ExpenseType[],
    enabled: modal === 'types',
  })
  const cashBoxes = useQuery({
    queryKey: ['cash-boxes'],
    queryFn: async () => (await api.get('/cash-boxes')).data.data as CashBox[],
    enabled: canManage,
  })
  const currencies = useQuery({
    queryKey: ['currencies'],
    queryFn: async () => (await api.get('/currencies')).data.data as { base_currency: string; currencies: CurrencyOption[] },
  })
  const detail = useQuery({
    queryKey: ['expenses', selectedId],
    queryFn: async () => (await api.get(`/expenses/${selectedId}`)).data.data as ExpenseRow,
    enabled: modal === 'view' && !!selectedId,
  })

  const currencyList = currencies.data?.currencies || []
  const baseCurrency = currencies.data?.base_currency || 'USD'
  const summaryCurrencies = summary.data?.currencies || []
  const boxesForCurrency = useMemo(
    () => (cashBoxes.data || []).filter((b) => (b.currency || 'USD').toUpperCase() === form.currency.toUpperCase()),
    [cashBoxes.data, form.currency],
  )

  useEffect(() => {
    if (!boxesForCurrency.length) return
    const ok = form.cash_box_id && boxesForCurrency.some((b) => String(b.id) === form.cash_box_id)
    if (ok) return
    const preferred = boxesForCurrency.find((b) => b.is_default) || boxesForCurrency[0]
    if (preferred) setForm((prev) => ({ ...prev, cash_box_id: String(preferred.id) }))
  }, [boxesForCurrency, form.cash_box_id])

  useEffect(() => {
    if (form.currency.toUpperCase() === baseCurrency.toUpperCase()) {
      if (form.exchange_rate !== '1') setForm((prev) => ({ ...prev, exchange_rate: '1' }))
      return
    }
    const row = currencyList.find((c) => c.code.toUpperCase() === form.currency.toUpperCase())
    const systemRate = row?.rate_to_base && row.rate_to_base > 0 ? String(row.rate_to_base) : ''
    if (systemRate && (!form.exchange_rate || form.exchange_rate === '1')) {
      setForm((prev) => ({ ...prev, exchange_rate: systemRate }))
    }
  }, [form.currency, form.exchange_rate, baseCurrency, currencyList])

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['expenses'] })
    void qc.invalidateQueries({ queryKey: ['expenses-summary'] })
    void qc.invalidateQueries({ queryKey: ['expense-types'] })
    void qc.invalidateQueries({ queryKey: ['cash-boxes'] })
  }

  const closeModal = () => {
    setModal(null)
    setSelectedId(null)
    setPendingAttachment(null)
    setTypeName('')
    setEditingId(null)
    setRenamingTypeId(null)
    setRenameValue('')
  }

  const openCreate = () => {
    setForm({
      ...emptyForm(),
      currency: baseCurrency || 'USD',
      expense_type_id: types.data?.[0] ? String(types.data[0].id) : '',
    })
    setPendingAttachment(null)
    setSelectedId(null)
    setEditingId(null)
    setModal('create')
  }

  const openEdit = (row: ExpenseRow) => {
    if (row.status === 'posted' && !window.confirm(t('expenses.confirmEditPosted'))) return
    setForm({
      expense_date: String(row.expense_date).slice(0, 10),
      expense_type_id: String(row.expense_type_id ?? row.expense_type?.id ?? ''),
      cash_box_id: String(row.cash_box_id ?? row.cash_box?.id ?? ''),
      amount: String(row.amount ?? ''),
      currency: row.currency,
      exchange_rate: String(row.exchange_rate ?? '1'),
      reference_number: row.reference_number || '',
      description: row.description || '',
      status: row.status === 'posted' ? 'posted' : 'draft',
    })
    setPendingAttachment(null)
    setSelectedId(null)
    setEditingId(row.id)
    setModal('create')
  }

  const openView = (row: ExpenseRow) => {
    setSelectedId(row.id)
    setModal('view')
  }

  const askDelete = (row: ExpenseRow) => {
    const ok = window.confirm(
      row.status === 'posted' ? t('expenses.confirmDeletePosted') : t('common.confirmDelete'),
    )
    if (ok) deleteExpense.mutate(row.id)
  }

  const printList = () => {
    const qs = new URLSearchParams()
    if (from) qs.set('from', from)
    if (to) qs.set('to', to)
    if (search.debouncedQ) qs.set('q', search.debouncedQ)
    const q = qs.toString()
    openPrintPopup(`/print/expenses${q ? `?${q}` : ''}`)
  }

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        expense_date: form.expense_date,
        expense_type_id: Number(form.expense_type_id),
        cash_box_id: Number(form.cash_box_id),
        amount: Number(form.amount),
        currency: form.currency,
        exchange_rate: form.exchange_rate ? Number(form.exchange_rate) : undefined,
        reference_number: form.reference_number.trim() || null,
        description: form.description.trim() || null,
        status: form.status,
      }
      const res = editingId ? await api.put(`/expenses/${editingId}`, body) : await api.post('/expenses', body)
      const id = res.data?.data?.id as number | undefined
      if (id && pendingAttachment) await uploadAttachment('expense', id, pendingAttachment)
      return res
    },
    onSuccess: () => {
      msg.setMessage(t('expenses.saved'))
      setPendingAttachment(null)
      invalidate()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const postExpense = useMutation({
    mutationFn: (id: number) => api.post(`/expenses/${id}/post`),
    onSuccess: () => { msg.setMessage(t('expenses.posted')); invalidate() },
    onError: msg.fromErr,
  })

  const deleteExpense = useMutation({
    mutationFn: (id: number) => api.delete(`/expenses/${id}`),
    onSuccess: () => { msg.setMessage(t('common.deleted')); invalidate(); closeModal() },
    onError: msg.fromErr,
  })

  const saveType = useMutation({
    mutationFn: () => api.post('/expense-types', { name: typeName.trim() }),
    onSuccess: () => {
      msg.setMessage(t('expenses.typeSaved'))
      setTypeName('')
      invalidate()
      void typesAll.refetch()
    },
    onError: msg.fromErr,
  })

  const renameType = useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) => api.put(`/expense-types/${id}`, { name }),
    onSuccess: () => {
      msg.setMessage(t('expenses.typeSaved'))
      setRenamingTypeId(null)
      setRenameValue('')
      invalidate()
      void typesAll.refetch()
    },
    onError: msg.fromErr,
  })

  const toggleType = useMutation({
    mutationFn: ({ id, is_active }: { id: number; is_active: boolean }) =>
      api.put(`/expense-types/${id}`, { is_active }),
    onSuccess: () => { invalidate(); void typesAll.refetch() },
    onError: msg.fromErr,
  })

  const rows = expenses.data || []
  const viewData = detail.data
  const summaryRows = summary.data?.rows || []

  return (
    <div className="page-layout">
      <PageHeader
        title={t('expenses.title')}
        subtitle={t('expenses.subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ListSearchInput
              value={search.q}
              onChange={search.setQ}
              placeholder={t('expenses.searchPlaceholder')}
            />
            <ExcelExportButton
              path="/exports/expenses"
              params={{ from, to, q: search.debouncedQ || undefined }}
              fileName={`expenses-${from || 'all'}-${to || 'all'}`}
            />
            <Button variant="secondary" onClick={printList}>
              <Printer size={16} /> {t('common.print')}
            </Button>
            {canManage && (
              <>
                <Button variant="secondary" onClick={() => setModal('types')}>{t('expenses.manageTypes')}</Button>
                <Button variant="primary" onClick={openCreate}>{t('common.add')}</Button>
              </>
            )}
          </div>
        }
      />
      <Msg message={msg.message} error={msg.error} />

      <Panel>
        <div className="print-hide flex flex-wrap gap-3 border-b border-black/5 px-4 py-3">
          <Field label={t('settings.from')}>
            <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t('settings.to')}>
            <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </div>
      </Panel>

      <Panel>
        <div className="border-b border-black/5 px-4 py-3">
          <h2 className="font-semibold">{t('expenses.summaryByType')}</h2>
          <p className="mt-1 text-xs text-black/55">
            {summary.data
              ? `${t('expenses.movementCount')}: ${summary.data.count}`
              : t('common.loading')}
          </p>
        </div>
        <div className="table-wrap">
          <table className="data-table text-sm">
            <thead>
              <tr>
                <th>{t('expenses.type')}</th>
                <th>{t('expenses.movementCount')}</th>
                {summaryCurrencies.map((cur) => (
                  <th key={cur}>{cur}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {summaryRows.map((row) => (
                <tr key={`${row.expense_type_id ?? 'none'}-${row.type_name}`}>
                  <td className="font-medium">{row.type_name}</td>
                  <td className="tabular-nums">{row.count}</td>
                  {summaryCurrencies.map((cur) => (
                    <td key={cur} className="tabular-nums font-medium">
                      {Number(row.amounts?.[cur] || 0) > 0
                        ? formatMoney(row.amounts[cur], cur)
                        : '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {summaryRows.length > 0 && summaryCurrencies.length > 0 && (
              <tfoot>
                <tr className="border-t border-black/10 font-semibold">
                  <td>{t('common.total')}</td>
                  <td className="tabular-nums">{summary.data?.count || 0}</td>
                  {summaryCurrencies.map((cur) => (
                    <td key={cur} className="tabular-nums">
                      {formatMoney(summary.data?.totals?.[cur] || 0, cur)}
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        {!summary.isLoading && summaryRows.length === 0 && (
          <EmptyState title={t('expenses.empty')} />
        )}
      </Panel>

      <Panel>
        <div className="border-b border-black/5 px-4 py-3 font-semibold">{t('expenses.details')}</div>
        <div className="table-wrap">
          <table className="data-table text-sm">
            <thead>
              <tr>
                <th>{t('common.number')}</th>
                <th>{t('common.date')}</th>
                <th>{t('expenses.type')}</th>
                <th>{t('expenses.reference')}</th>
                <th>{t('common.amount')}</th>
                <th>{t('expenses.description')}</th>
                <th>{t('common.status')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="cursor-pointer" onClick={() => openView(row)}>
                  <td className="font-mono text-xs">
                    <span className="inline-flex items-center gap-1">
                      {row.expense_number}
                      <AttachmentIcon count={row.attachments_count} />
                    </span>
                  </td>
                  <td className="tabular-nums whitespace-nowrap">{String(row.expense_date).slice(0, 10)}</td>
                  <td>{row.expense_type?.name || '—'}</td>
                  <td className="max-w-[8rem] truncate" title={row.reference_number || undefined}>{row.reference_number || '—'}</td>
                  <td className="tabular-nums font-medium">{formatMoney(row.amount, row.currency)}</td>
                  <td className="max-w-[12rem] truncate text-black/70" title={row.description || undefined}>{row.description || '—'}</td>
                  <td>{documentStatusLabel(row.status)}</td>
                  <td>
                    <TableActions>
                      {canManage && (
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openEdit(row) }}>
                          {t('common.edit')}
                        </button>
                      )}
                      {canManage && row.status === 'draft' && (
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); postExpense.mutate(row.id) }}>
                          {t('common.post')}
                        </button>
                      )}
                      {canManage && (
                        <button
                          type="button"
                          className="text-xs text-rose-600"
                          onClick={(e) => {
                            e.stopPropagation()
                            askDelete(row)
                          }}
                        >
                          {t('common.delete')}
                        </button>
                      )}
                    </TableActions>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!expenses.isLoading && rows.length === 0 && (
          <EmptyState title={search.debouncedQ ? t('common.noSearchResults') : t('expenses.empty')} />
        )}
      </Panel>

      <Modal
        open={modal === 'create'}
        onClose={closeModal}
        title={editingId ? t('expenses.edit') : t('expenses.add')}
        size="lg"
        footer={(
          <>
            <Button variant="secondary" onClick={closeModal}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" form="expense-form" disabled={save.isPending}>{t('common.save')}</Button>
          </>
        )}
      >
        <form
          id="expense-form"
          className="form-stack"
          onSubmit={(e) => { e.preventDefault(); save.mutate() }}
        >
          <FormStack>
            <div className="form-grid-2">
              <Field label={t('common.date')}>
                <input type="date" className={inputClass} value={form.expense_date} onChange={(e) => setForm({ ...form, expense_date: e.target.value })} required />
              </Field>
              <Field label={t('expenses.type')}>
                <select className={inputClass} value={form.expense_type_id} onChange={(e) => setForm({ ...form, expense_type_id: e.target.value })} required>
                  <option value="">—</option>
                  {(types.data || []).map((tp) => <option key={tp.id} value={tp.id}>{tp.name}</option>)}
                </select>
              </Field>
            </div>
            <div className="form-grid-3">
              <Field label={t('common.amount')}>
                <NumericInput value={form.amount} onChange={(v) => setForm({ ...form, amount: v })} required />
              </Field>
              <Field label={t('common.currency')}>
                <select
                  className={inputClass}
                  value={form.currency}
                  onChange={(e) => {
                    const code = e.target.value
                    const row = currencyList.find((c) => c.code.toUpperCase() === code.toUpperCase())
                    const nextRate = code.toUpperCase() === baseCurrency.toUpperCase()
                      ? '1'
                      : String(row?.rate_to_base && row.rate_to_base > 0 ? row.rate_to_base : '')
                    setForm({ ...form, currency: code, cash_box_id: '', exchange_rate: nextRate })
                  }}
                >
                  {(currencyList.length ? currencyList : [{ code: 'USD' }, { code: 'SYP' }, { code: 'TRY' }]).map((c) => (
                    <option key={c.code} value={c.code}>{c.code}</option>
                  ))}
                </select>
              </Field>
              <Field label={t('common.cashBox')}>
                <select className={inputClass} value={form.cash_box_id} onChange={(e) => setForm({ ...form, cash_box_id: e.target.value })} required>
                  <option value="">—</option>
                  {boxesForCurrency.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </Field>
            </div>
            {form.currency.toUpperCase() !== baseCurrency.toUpperCase() && (
              <Field label={t('common.exchangeRate')}>
                <NumericInput value={form.exchange_rate} onChange={(v) => setForm({ ...form, exchange_rate: v })} />
              </Field>
            )}
            <Field label={t('expenses.reference')}>
              <input className={inputClass} value={form.reference_number} onChange={(e) => setForm({ ...form, reference_number: e.target.value })} placeholder={t('expenses.referenceHint')} />
            </Field>
            <Field label={t('expenses.description')}>
              <textarea className={inputClass} rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder={t('expenses.descriptionHint')} />
            </Field>
            <Field label={t('common.status')}>
              <select className={inputClass} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option value="posted">{t('status.posted')}</option>
                <option value="draft">{t('status.draft')}</option>
              </select>
            </Field>
            <PendingAttachmentField file={pendingAttachment} onChange={setPendingAttachment} />
          </FormStack>
        </form>
      </Modal>

      <Modal
        open={modal === 'view'}
        onClose={closeModal}
        title={viewData?.expense_number || t('expenses.title')}
        size="lg"
        footer={(
          <>
            {canManage && viewData && (
              <>
                <Button variant="secondary" onClick={() => openEdit(viewData)}>{t('common.edit')}</Button>
                <Button variant="danger" disabled={deleteExpense.isPending} onClick={() => askDelete(viewData)}>
                  {t('common.delete')}
                </Button>
              </>
            )}
            <Button variant="secondary" onClick={closeModal}>{t('common.close')}</Button>
          </>
        )}
      >
        {detail.isLoading || !viewData ? (
          <p>{t('common.loading')}</p>
        ) : (
          <div className="space-y-3 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <p><b>{t('common.date')}:</b> {String(viewData.expense_date).slice(0, 10)}</p>
              <p><b>{t('common.status')}:</b> {documentStatusLabel(viewData.status)}</p>
              <p><b>{t('expenses.type')}:</b> {viewData.expense_type?.name || '—'}</p>
              <p><b>{t('common.amount')}:</b> {formatMoney(viewData.amount, viewData.currency)}</p>
              <p><b>{t('common.cashBox')}:</b> {viewData.cash_box?.name || '—'}</p>
              <p><b>{t('expenses.reference')}:</b> {viewData.reference_number || '—'}</p>
              {viewData.description ? (
                <p className="sm:col-span-2"><b>{t('expenses.description')}:</b> {viewData.description}</p>
              ) : null}
            </div>
            {selectedId && <AttachmentPanel attachableType="expense" attachableId={selectedId} canManage={canManage} />}
          </div>
        )}
      </Modal>

      <Modal
        open={modal === 'types'}
        onClose={closeModal}
        title={t('expenses.manageTypes')}
        size="md"
        footer={<Button variant="secondary" onClick={closeModal}>{t('common.close')}</Button>}
      >
        <div className="space-y-3">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (typeName.trim()) saveType.mutate()
            }}
          >
            <input className={inputClass} value={typeName} onChange={(e) => setTypeName(e.target.value)} placeholder={t('expenses.newType')} />
            <Button type="submit" variant="primary" disabled={!typeName.trim() || saveType.isPending}>{t('common.add')}</Button>
          </form>
          <div className="table-wrap">
            <table className="data-table text-sm">
              <thead>
                <tr>
                  <th>{t('expenses.type')}</th>
                  <th>{t('common.status')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(typesAll.data || []).map((tp) => (
                  <tr key={tp.id}>
                    <td>
                      {renamingTypeId === tp.id ? (
                        <form
                          className="flex gap-2"
                          onSubmit={(e) => {
                            e.preventDefault()
                            if (renameValue.trim()) renameType.mutate({ id: tp.id, name: renameValue.trim() })
                          }}
                        >
                          <input className={inputClass} value={renameValue} onChange={(e) => setRenameValue(e.target.value)} autoFocus />
                          <Button type="submit" variant="primary" disabled={!renameValue.trim() || renameType.isPending}>{t('common.save')}</Button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="text-start"
                          title={t('common.edit')}
                          onClick={() => { setRenamingTypeId(tp.id); setRenameValue(tp.name) }}
                        >
                          {tp.name}
                        </button>
                      )}
                    </td>
                    <td>{tp.is_active === false ? t('common.inactive') : t('common.active')}</td>
                    <td>
                      <button
                        type="button"
                        className="text-xs text-teal"
                        onClick={() => toggleType.mutate({ id: tp.id, is_active: tp.is_active === false })}
                      >
                        {tp.is_active === false ? t('expenses.activateType') : t('expenses.deactivateType')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Modal>
    </div>
  )
}
