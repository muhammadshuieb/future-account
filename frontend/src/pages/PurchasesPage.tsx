import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Printer } from 'lucide-react'
import api from '@/lib/api'
import { formatInvoiceDateTime, todayYmd } from '@/lib/dates'
import { openPrintPopup } from '@/lib/printPopup'
import { documentStatusLabel } from '@/lib/statusLabels'
import { PurchaseInvoicePrintView, type PurchaseInvoicePrintData } from '@/components/InvoicePrintView'
import { DocumentCurrencyFields, PaymentCurrencyFields, type CurrencyOption } from '@/components/CurrencyFields'
import PaymentTypeFields, { defaultCashBoxId, paymentTypeLabel } from '@/components/PaymentTypeFields'
import AttachmentPanel, { AttachmentIcon, PendingAttachmentField, uploadAttachment } from '@/components/AttachmentPanel'
import WhatsAppSendButton from '@/components/WhatsAppSendButton'
import ExcelExportButton from '@/components/ExcelExportButton'
import PdfExportButton from '@/components/PdfExportButton'
import { excelModuleForPurchasesTab } from '@/lib/excelExport'
import { buildDocumentBaseName } from '@/lib/documentFileName'
import { invoiceMessageDetails } from '@/lib/whatsappDraft'
import { Button, Field, FormSection, FormStack, ListSearchInput, Modal, Msg, NumericInput, PageHeader, Panel, TableActions, Tabs, formatMoney, formatQuantity, inputClass, useFormMessage } from '@/components/ui'
import { useListSearch } from '@/lib/useListSearch'
import { MatchedLinesBadge, productMatchesSearchTerm, type MatchedProductLine } from '@/lib/matchedLines'
import { useScrollToLastLine } from '@/lib/useScrollToLastLine'
import { useAuth } from '@/context/AuthContext'
import { formatProductUnit, unitFromProduct } from '@/lib/productUnit'
import ProductVariantSelect from '@/components/ProductVariantSelect'
import PurchaseInvoiceExcelImportButtons, { type PurchaseInvoiceLinesPreview } from '@/components/PurchaseInvoiceExcelImportButtons'

type ProductRow = { id: number; name: string; brand?: string; model?: string; cost_price: number; track_batch?: boolean; track_serial?: boolean; unit?: { name?: string; symbol?: string } }

type InvoiceLineDraft = {
  product_id: string
  quantity: string
  unit_cost: string
  batch_no: string
  serial_no: string
  unmatched_label?: string
  import_notes?: string
}

function emptyInvoiceLine(): InvoiceLineDraft {
  return { product_id: '', quantity: '10', unit_cost: '', batch_no: '', serial_no: '' }
}

function emptyReturnLine(): InvoiceLineDraft {
  return { product_id: '', quantity: '1', unit_cost: '', batch_no: '', serial_no: '' }
}

function isBlankInvoiceLine(line: InvoiceLineDraft): boolean {
  const defaultQty = emptyInvoiceLine().quantity
  return !line.product_id
    && !line.unit_cost
    && !line.unmatched_label
    && !line.import_notes
    && !line.batch_no
    && !line.serial_no
    && (line.quantity === defaultQty || line.quantity === '' || line.quantity === '1')
}

function purchaseLine(productId: string, qty: string, cost: string, batch: string, serial: string, taxRate: number) {
  return {
    product_id: Number(productId),
    quantity: Number(qty),
    unit_cost: cost ? Number(cost) : undefined,
    tax_rate: taxRate,
    batch_no: batch || undefined,
    serial_no: serial || undefined,
  }
}

export default function PurchasesPage() {
  const { t } = useTranslation()
  const { hasPermission } = useAuth()
  const canEditInvoices = hasPermission('purchases.invoices.edit')
  const canManagePurchases = hasPermission('purchases.manage')
  const [tab, setTab] = useState('invoices')
  const qc = useQueryClient()
  const msg = useFormMessage()
  const search = useListSearch()
  const [unsettledOnly, setUnsettledOnly] = useState(false)
  const [modal, setModal] = useState<'create' | 'view' | 'edit' | 'pay' | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [selectedRow, setSelectedRow] = useState<Record<string, unknown> | null>(null)
  const [payForm, setPayForm] = useState({ amount: '', cash_box_id: '', payment_date: todayYmd(), notes: '' })

  const invoiceListParams = {
    ...search.params,
    ...(unsettledOnly ? { unsettled: 1, sort: 'remaining_desc' } : {}),
  }

  const requests = useQuery({
    queryKey: ['purchase-requests', search.debouncedQ],
    queryFn: async () => (await api.get('/purchase-requests', { params: search.params })).data.data,
    enabled: tab === 'requests',
  })
  const orders = useQuery({
    queryKey: ['purchase-orders', search.debouncedQ],
    queryFn: async () => (await api.get('/purchase-orders', { params: search.params })).data.data,
    enabled: tab === 'orders',
  })
  const invoices = useQuery({
    queryKey: ['purchase-invoices', search.debouncedQ, unsettledOnly],
    queryFn: async () => (await api.get('/purchase-invoices', { params: invoiceListParams })).data.data,
  })
  const returns = useQuery({
    queryKey: ['purchase-returns', search.debouncedQ],
    queryFn: async () => (await api.get('/purchase-returns', { params: search.params })).data.data,
    enabled: tab === 'returns' || !!search.debouncedQ,
  })
  const payments = useQuery({
    queryKey: ['supplier-payments', search.debouncedQ],
    queryFn: async () => (await api.get('/supplier-payments', { params: search.params })).data.data,
    enabled: tab === 'payments',
  })
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: async () => (await api.get('/suppliers')).data.data })
  const products = useQuery({ queryKey: ['products'], queryFn: async () => (await api.get('/products')).data.data as ProductRow[] })
  const warehouses = useQuery({ queryKey: ['warehouses'], queryFn: async () => (await api.get('/warehouses')).data.data })
  const settings = useQuery({ queryKey: ['settings'], queryFn: async () => (await api.get('/settings')).data.data as { key: string; value: string }[] })
  const defaultWarehouseId = settings.data?.find((s) => s.key === 'default_warehouse_id')?.value || ''
  const taxEnabled = !['0', 'false', 'no', 'off'].includes(String(settings.data?.find((s) => s.key === 'tax_enabled')?.value ?? '0').toLowerCase())
  const defaultTaxRate = taxEnabled ? Number(settings.data?.find((s) => s.key === 'tax_rate')?.value ?? 15) || 0 : 0
  const [applyPurchaseTax, setApplyPurchaseTax] = useState(false)
  const [purchaseTaxRate, setPurchaseTaxRate] = useState('')
  const [pendingAttachment, setPendingAttachment] = useState<File | null>(null)
  const [catalogExtra, setCatalogExtra] = useState<ProductRow[]>([])
  const [importNotice, setImportNotice] = useState<{ imported: number; unmatched: number; errors: { row: number; message: string }[] } | null>(null)
  const productCatalog = useMemo(() => {
    const map = new Map<number, ProductRow>()
    for (const p of products.data || []) map.set(p.id, p)
    for (const p of catalogExtra) {
      if (!map.has(p.id)) map.set(p.id, p)
    }
    return [...map.values()]
  }, [products.data, catalogExtra])
  const cashBoxes = useQuery({
    queryKey: ['cash-boxes'],
    queryFn: async () => (await api.get('/cash-boxes')).data.data as { id: number; name: string; currency?: string; is_default?: boolean; code?: string }[],
    enabled: tab === 'payments' || tab === 'invoices',
  })
  const currencies = useQuery({
    queryKey: ['currencies'],
    queryFn: async () => (await api.get('/currencies')).data.data as { base_currency: string; currencies: CurrencyOption[] },
  })
  const currencyList = currencies.data?.currencies || []
  const baseCurrency = currencies.data?.base_currency || 'USD'

  const base = { supplier_id: '', warehouse_id: '', product_id: '', quantity: '10', unit_cost: '', batch_no: '', serial_no: '', currency: 'USD', exchange_rate: '1' }

  const [req, setReq] = useState({ request_date: todayYmd(), required_date: '', ...base })
  const [po, setPo] = useState({ order_date: todayYmd(), ...base })
  const [inv, setInv] = useState({
    invoice_date: todayYmd(),
    status: 'posted',
    payment_type: 'credit',
    paid_amount: '',
    cash_box_id: '',
    notes: '',
    discount_amount: '',
    customs_amount: '',
    transport_fees: '',
    fines_amount: '',
    other_fees: '',
    supplier_id: '',
    warehouse_id: '',
    currency: 'USD',
    exchange_rate: '1',
    lines: [emptyInvoiceLine()] as InvoiceLineDraft[],
  })
  const invLinesScroll = useScrollToLastLine(inv.lines.length)
  const [ret, setRet] = useState({
    return_date: todayYmd(),
    supplier_id: '',
    warehouse_id: '',
    purchase_invoice_id: '',
    currency: 'USD',
    exchange_rate: '1',
    notes: '',
    status: 'posted',
    customs_amount: '',
    transport_fees: '',
    fines_amount: '',
    other_fees: '',
    lines: [emptyReturnLine()] as InvoiceLineDraft[],
  })
  const retLinesScroll = useScrollToLastLine(ret.lines.length)
  const [pay, setPay] = useState({
    payment_date: todayYmd(),
    supplier_id: '',
    purchase_invoice_id: '',
    cash_box_id: '',
    amount: '',
    base_amount: '',
    currency: 'USD',
    exchange_rate: '1',
    method: 'cash',
    status: 'posted',
    notes: '',
  })

  const invalidate = () => {
    for (const key of ['purchase-requests', 'purchase-orders', 'purchase-invoices', 'purchase-returns', 'supplier-payments', 'stock-levels', 'cash-boxes', 'suppliers'] as const) {
      void qc.invalidateQueries({ queryKey: [key] })
    }
  }
  const closeModal = () => {
    setModal(null)
    setSelectedId(null)
    setSelectedRow(null)
    setPendingAttachment(null)
    setCatalogExtra([])
    setImportNotice(null)
    setPayForm({ amount: '', cash_box_id: '', payment_date: todayYmd(), notes: '' })
  }

  const invoiceRemaining = (invRow: { total?: number; paid_amount?: number }) =>
    Math.max(0, Math.round((Number(invRow.total || 0) - Number(invRow.paid_amount || 0)) * 100) / 100)

  const canPayInvoice = (invRow: { status?: string; total?: number; paid_amount?: number }) =>
    invRow.status === 'posted' && invoiceRemaining(invRow) > 0

  const openPayRemaining = (invRow: {
    id: number
    total?: number
    paid_amount?: number
    status?: string
    invoice_number?: string
    currency?: string
    cash_box_id?: number | null
    supplier?: { name?: string; phone?: string }
  }) => {
    if (!canPayInvoice(invRow)) return
    const boxes = cashBoxes.data || []
    const cur = (invRow.currency || baseCurrency || 'USD').toUpperCase()
    const matched = boxes.filter((c) => (c.currency || 'USD').toUpperCase() === cur)
    const invoiceBoxOk = invRow.cash_box_id
      && matched.some((c) => Number(c.id) === Number(invRow.cash_box_id))
    const defaultBox = invoiceBoxOk
      ? String(invRow.cash_box_id)
      : defaultCashBoxId(matched, cur)
    setSelectedId(invRow.id)
    setSelectedRow(invRow as unknown as Record<string, unknown>)
    setPayForm({
      amount: String(invoiceRemaining(invRow)),
      cash_box_id: defaultBox,
      payment_date: todayYmd(),
      notes: '',
    })
    setModal('pay')
  }

  useEffect(() => {
    if (taxEnabled && !purchaseTaxRate) setPurchaseTaxRate(String(defaultTaxRate))
  }, [taxEnabled, defaultTaxRate, purchaseTaxRate])

  useEffect(() => {
    const boxes = cashBoxes.data || []
    if (boxes.length === 0) return
    const cur = (pay.currency || 'USD').toUpperCase()
    const matched = boxes.filter((c) => (c.currency || 'USD').toUpperCase() === cur)
    const selectedOk = pay.cash_box_id && matched.some((c) => String(c.id) === String(pay.cash_box_id))
    if (selectedOk) return
    const id = defaultCashBoxId(matched, cur)
    if (id !== pay.cash_box_id) setPay((prev) => ({ ...prev, cash_box_id: id }))
  }, [cashBoxes.data, pay.cash_box_id, pay.currency])

  const effectiveTaxRate = taxEnabled && applyPurchaseTax ? (Number(purchaseTaxRate) || defaultTaxRate) : 0

  function round2(n: number) {
    return Math.round(n * 100) / 100
  }

  const invoiceExtrasSum = round2(
    (Number(inv.customs_amount) || 0)
    + (Number(inv.transport_fees) || 0)
    + (Number(inv.fines_amount) || 0)
    + (Number(inv.other_fees) || 0),
  )
  const invoiceLineSub = round2(
    inv.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_cost) || 0), 0),
  )
  const invoiceDiscount = Math.max(0, Number(inv.discount_amount) || 0)
  const invoiceTaxAmt = round2(invoiceLineSub * effectiveTaxRate / 100)
  const invoiceEstTotal = round2(invoiceLineSub - invoiceDiscount + invoiceTaxAmt + invoiceExtrasSum)
  const retLineSub = round2(
    ret.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_cost) || 0), 0),
  )
  const retExtrasSum = round2(
    (Number(ret.customs_amount) || 0)
    + (Number(ret.transport_fees) || 0)
    + (Number(ret.fines_amount) || 0)
    + (Number(ret.other_fees) || 0),
  )
  const retEstTotal = round2(retLineSub + retExtrasSum)

  const updateInvLine = (index: number, patch: Partial<InvoiceLineDraft>) => {
    setInv((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }))
  }

  const addInvLine = () => {
    invLinesScroll.markPending()
    setInv((prev) => ({ ...prev, lines: [...prev.lines, emptyInvoiceLine()] }))
  }

  const mapImportedLines = (result: PurchaseInvoiceLinesPreview): InvoiceLineDraft[] => {
    const extras: ProductRow[] = []
    const newLines: InvoiceLineDraft[] = result.lines.map((line) => {
      if (line.product_id) {
        extras.push({
          id: line.product_id,
          name: line.product_name || line.sku || '',
          brand: line.brand || undefined,
          model: line.model || undefined,
          cost_price: Number(line.unit_cost) || 0,
        })
      }
      const labelParts = [line.product_code, line.product_name, line.brand, line.model].filter(Boolean)
      return {
        product_id: line.product_id ? String(line.product_id) : '',
        quantity: line.quantity != null ? String(line.quantity) : '1',
        unit_cost: line.unit_cost != null ? String(line.unit_cost) : '',
        batch_no: '',
        serial_no: '',
        unmatched_label: line.matched ? undefined : (labelParts.join(' / ') || t('purchases.importUnknownProduct')),
        import_notes: line.notes || undefined,
      }
    })
    if (extras.length) {
      setCatalogExtra((prev) => {
        const map = new Map(prev.map((p) => [p.id, p]))
        for (const p of extras) map.set(p.id, p)
        return [...map.values()]
      })
    }
    return newLines
  }

  const applyImportedLines = (result: PurchaseInvoiceLinesPreview) => {
    const newLines = mapImportedLines(result)
    invLinesScroll.markPending()
    setInv((prev) => {
      const keep = prev.lines.filter((l) => !isBlankInvoiceLine(l))
      return {
        ...prev,
        lines: keep.length ? [...keep, ...newLines] : (newLines.length ? newLines : [emptyInvoiceLine()]),
      }
    })
    setImportNotice({
      imported: result.lines.length,
      unmatched: result.unmatched,
      errors: result.errors || [],
    })
  }

  const applyImportedReturnLines = (result: PurchaseInvoiceLinesPreview) => {
    const newLines = mapImportedLines(result)
    retLinesScroll.markPending()
    setRet((prev) => {
      const keep = prev.lines.filter((l) => !isBlankInvoiceLine(l))
      return {
        ...prev,
        lines: keep.length ? [...keep, ...newLines] : (newLines.length ? newLines : [emptyReturnLine()]),
      }
    })
    setImportNotice({
      imported: result.lines.length,
      unmatched: result.unmatched,
      errors: result.errors || [],
    })
  }

  const removeInvLine = (index: number) => {
    setInv((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const updateRetLine = (index: number, patch: Partial<InvoiceLineDraft>) => {
    setRet((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }))
  }

  const addRetLine = () => {
    retLinesScroll.markPending()
    setRet((prev) => ({ ...prev, lines: [...prev.lines, emptyReturnLine()] }))
  }

  const removeRetLine = (index: number) => {
    setRet((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const purchaseDeletePath = (rowTab: string, id: number) => {
    if (rowTab === 'requests') return `/purchase-requests/${id}`
    if (rowTab === 'orders') return `/purchase-orders/${id}`
    if (rowTab === 'invoices') return `/purchase-invoices/${id}`
    if (rowTab === 'returns') return `/purchase-returns/${id}`
    return `/supplier-payments/${id}`
  }

  const canDeletePurchase = (rowTab: string, status: string) => {
    if (rowTab === 'requests' || rowTab === 'orders') return status !== 'converted'
    return status === 'draft'
  }

  const deleteDoc = useMutation({
    mutationFn: ({ path }: { path: string }) => api.delete(path),
    onSuccess: () => {
      msg.setMessage(t('common.deleted'))
      invalidate()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const askDelete = (rowTab: string, id: number, status: string) => {
    if (!canDeletePurchase(rowTab, status)) return
    if (!window.confirm(t('common.confirmDelete'))) return
    deleteDoc.mutate({ path: purchaseDeletePath(rowTab, id) })
  }
  const openCreate = () => {
    setSelectedId(null)
    setSelectedRow(null)
    setImportNotice(null)
    setCatalogExtra([])
    setInv({
      invoice_date: todayYmd(),
      status: 'posted',
      payment_type: 'credit',
      paid_amount: '',
      cash_box_id: '',
      notes: '',
      discount_amount: '',
      customs_amount: '',
      transport_fees: '',
      fines_amount: '',
      other_fees: '',
      supplier_id: '',
      warehouse_id: defaultWarehouseId || '',
      currency: 'USD',
      exchange_rate: '1',
      lines: [emptyInvoiceLine()],
    })
    if (defaultWarehouseId) {
      setReq((prev) => (prev.warehouse_id ? prev : { ...prev, warehouse_id: defaultWarehouseId }))
      setPo((prev) => (prev.warehouse_id ? prev : { ...prev, warehouse_id: defaultWarehouseId }))
    }
    setRet({
      return_date: todayYmd(),
      supplier_id: '',
      warehouse_id: defaultWarehouseId || '',
      purchase_invoice_id: '',
      currency: baseCurrency || 'USD',
      exchange_rate: '1',
      notes: '',
      status: 'posted',
      customs_amount: '',
      transport_fees: '',
      fines_amount: '',
      other_fees: '',
      lines: [emptyReturnLine()],
    })
    setPay({
      payment_date: todayYmd(),
      supplier_id: '',
      purchase_invoice_id: '',
      cash_box_id: '',
      amount: '',
      base_amount: '',
      currency: baseCurrency || 'USD',
      exchange_rate: '1',
      method: 'cash',
      status: 'posted',
      notes: '',
    })
    setModal('create')
  }
  const openRow = (row: Record<string, unknown> & { id: number }, editable = false) => {
    setImportNotice(null)
    setCatalogExtra([])
    setSelectedId(row.id)
    setSelectedRow(row)
    setModal(editable ? 'edit' : 'view')
  }
  const printInvoice = (id: number) => openPrintPopup(`/print/purchase-invoices/${id}`)

  const saveReq = useMutation({
    mutationFn: () => api.post('/purchase-requests', {
      request_date: req.request_date,
      required_date: req.required_date || undefined,
      supplier_id: Number(req.supplier_id) || undefined,
      warehouse_id: Number(req.warehouse_id) || undefined,
      currency: req.currency,
      exchange_rate: req.exchange_rate ? Number(req.exchange_rate) : undefined,
      lines: [purchaseLine(req.product_id, req.quantity, req.unit_cost, req.batch_no, req.serial_no, defaultTaxRate)],
    }),
    onSuccess: () => { msg.setMessage(t('purchases.requestSaved')); invalidate(); closeModal() },
    onError: msg.fromErr,
  })

  const savePo = useMutation({
    mutationFn: () => api.post('/purchase-orders', {
      order_date: po.order_date,
      supplier_id: Number(po.supplier_id),
      warehouse_id: Number(po.warehouse_id) || undefined,
      currency: po.currency,
      exchange_rate: po.exchange_rate ? Number(po.exchange_rate) : undefined,
      lines: [purchaseLine(po.product_id, po.quantity, po.unit_cost, po.batch_no, po.serial_no, defaultTaxRate)],
    }),
    onSuccess: () => { msg.setMessage(t('purchases.orderSaved')); invalidate(); closeModal() },
    onError: msg.fromErr,
  })

  const saveInv = useMutation({
    mutationFn: async () => {
      const unmatched = inv.lines.filter((l) => !l.product_id && l.unmatched_label)
      if (unmatched.length > 0) {
        throw { response: { data: { message: t('purchases.importBlockedUnmatched') } } }
      }
      const filledLines = inv.lines.filter((l) => l.product_id)
      if (filledLines.length === 0) {
        throw { response: { data: { message: t('common.linesRequired') } } }
      }
      const body = {
        invoice_date: inv.invoice_date,
        supplier_id: Number(inv.supplier_id),
        warehouse_id: Number(inv.warehouse_id),
        cash_box_id: inv.cash_box_id ? Number(inv.cash_box_id) : null,
        currency: inv.currency,
        exchange_rate: inv.exchange_rate ? Number(inv.exchange_rate) : undefined,
        payment_type: inv.payment_type || 'credit',
        paid_amount: inv.payment_type === 'partial' ? Number(inv.paid_amount) : undefined,
        status: inv.status,
        notes: inv.notes || null,
        discount_amount: inv.discount_amount ? Number(inv.discount_amount) : 0,
        customs_amount: inv.customs_amount ? Number(inv.customs_amount) : 0,
        transport_fees: inv.transport_fees ? Number(inv.transport_fees) : 0,
        fines_amount: inv.fines_amount ? Number(inv.fines_amount) : 0,
        other_fees: inv.other_fees ? Number(inv.other_fees) : 0,
        lines: filledLines.map((l) => purchaseLine(l.product_id, l.quantity, l.unit_cost, l.batch_no, l.serial_no, effectiveTaxRate)),
      }
      const res = modal === 'edit' && selectedId
        ? await api.put(`/purchase-invoices/${selectedId}`, body)
        : await api.post('/purchase-invoices', body)
      const id = res.data?.data?.id as number | undefined
      if (id && pendingAttachment) await uploadAttachment('purchase_invoice', id, pendingAttachment)
      return res
    },
    onSuccess: () => {
      msg.setMessage(modal === 'edit' ? t('purchases.invoiceUpdated') : t('purchases.invoicePosted'))
      setPendingAttachment(null)
      invalidate()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const saveRet = useMutation({
    mutationFn: () => {
      if (ret.lines.some((l) => l.unmatched_label && !l.product_id)) {
        throw { response: { data: { message: t('purchases.importBlockedUnmatched') } } }
      }
      const filledLines = ret.lines.filter((l) => l.product_id)
      if (filledLines.length === 0 && retExtrasSum <= 0) {
        throw { response: { data: { message: t('purchases.returnLinesOrFeesRequired') } } }
      }
      return api.post('/purchase-returns', {
        return_date: ret.return_date,
        supplier_id: Number(ret.supplier_id),
        warehouse_id: Number(ret.warehouse_id) || undefined,
        purchase_invoice_id: ret.purchase_invoice_id ? Number(ret.purchase_invoice_id) : null,
        currency: ret.currency,
        exchange_rate: ret.exchange_rate ? Number(ret.exchange_rate) : undefined,
        notes: ret.notes || null,
        status: ret.status,
        customs_amount: ret.customs_amount ? Number(ret.customs_amount) : 0,
        transport_fees: ret.transport_fees ? Number(ret.transport_fees) : 0,
        fines_amount: ret.fines_amount ? Number(ret.fines_amount) : 0,
        other_fees: ret.other_fees ? Number(ret.other_fees) : 0,
        lines: filledLines.map((l) => ({
          product_id: Number(l.product_id),
          quantity: Number(l.quantity),
          unit_cost: Number(l.unit_cost),
          batch_no: l.batch_no || undefined,
          serial_no: l.serial_no || undefined,
        })),
      })
    },
    onSuccess: () => { msg.setMessage(t('purchases.returnPosted')); invalidate(); closeModal() },
    onError: msg.fromErr,
  })

  type InvoiceReturnSource = {
    supplier_id?: number
    supplier?: { id?: number }
    warehouse_id?: number
    warehouse?: { id?: number }
    currency?: string
    exchange_rate?: number | string
    customs_amount?: number | string
    transport_fees?: number | string
    fines_amount?: number | string
    other_fees?: number | string
    lines?: {
      product_id?: number
      product?: { id?: number }
      quantity?: number
      unit_cost?: number
      line_total?: number
      tax_rate?: number
      batch_no?: string
      serial_no?: string
    }[]
    items?: {
      product_id?: number
      product?: { id?: number }
      quantity?: number
      unit_cost?: number
      line_total?: number
      tax_rate?: number
      batch_no?: string
      serial_no?: string
    }[]
  }

  function moneyField(v: number | string | null | undefined): string {
    if (v === null || v === undefined || v === '') return ''
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? String(n) : ''
  }

  /** Match invoice line_total when legacy unit_cost was rounded to 2 decimals. */
  function returnUnitCostFromInvoiceLine(line: {
    quantity?: number
    unit_cost?: number
    line_total?: number
    tax_rate?: number
  }): string {
    const qty = Number(line.quantity) || 0
    const stored = Number(line.unit_cost)
    const lineTotal = Number(line.line_total)
    const taxRate = Number(line.tax_rate) || 0
    if (
      qty > 0
      && Number.isFinite(lineTotal)
      && taxRate <= 0
      && Number.isFinite(stored)
      && Math.abs(round2(qty * stored) - round2(lineTotal)) > 0.001
    ) {
      const derived = lineTotal / qty
      const fixed = derived.toFixed(6).replace(/\.?0+$/, '')
      return fixed || String(derived)
    }
    return line.unit_cost != null && line.unit_cost !== undefined ? String(line.unit_cost) : ''
  }

  async function loadPurchaseReturnFromInvoice(invoiceId: string, opts?: { includeFees?: boolean }) {
    if (!invoiceId) return
    const includeFees = opts?.includeFees ?? true
    try {
      const res = await api.get(`/purchase-invoices/${invoiceId}`)
      const d = res.data.data as InvoiceReturnSource
      const items = d.lines || d.items || []
      setRet((prev) => ({
        ...prev,
        supplier_id: String(d.supplier_id || d.supplier?.id || prev.supplier_id),
        warehouse_id: String(d.warehouse_id || d.warehouse?.id || prev.warehouse_id),
        currency: d.currency || prev.currency,
        exchange_rate: d.exchange_rate != null && d.exchange_rate !== ''
          ? String(d.exchange_rate)
          : prev.exchange_rate,
        customs_amount: includeFees ? moneyField(d.customs_amount) : prev.customs_amount,
        transport_fees: includeFees ? moneyField(d.transport_fees) : prev.transport_fees,
        fines_amount: includeFees ? moneyField(d.fines_amount) : prev.fines_amount,
        other_fees: includeFees ? moneyField(d.other_fees) : prev.other_fees,
        lines: items.length
          ? items.map((line) => ({
              product_id: String(line.product_id || line.product?.id || ''),
              quantity: String(line.quantity || 1),
              unit_cost: returnUnitCostFromInvoiceLine(line),
              batch_no: line.batch_no || '',
              serial_no: line.serial_no || '',
            }))
          : [emptyReturnLine()],
      }))
    } catch {
      // Keep manual lines if invoice detail cannot be loaded.
    }
  }

  async function loadPurchaseReturnLinesFromInvoice(invoiceId: string) {
    return loadPurchaseReturnFromInvoice(invoiceId, { includeFees: true })
  }

  async function returnFullInvoice() {
    if (!ret.purchase_invoice_id) {
      msg.setError(t('purchases.selectInvoiceForFullReturn'))
      return
    }
    msg.setError('')
    await loadPurchaseReturnFromInvoice(ret.purchase_invoice_id, { includeFees: true })
    msg.setMessage(t('purchases.fullInvoiceLoaded'))
  }

  const fullReturnInvoice = useMutation({
    mutationFn: async (payload: { invoiceId: number; return_date?: string }) => {
      return api.post(`/purchase-invoices/${payload.invoiceId}/full-return`, {
        return_date: payload.return_date || todayYmd(),
      })
    },
    onSuccess: (res) => {
      const number = res.data?.data?.return_number as string | undefined
      msg.setMessage(number ? t('purchases.fullReturnPosted', { number }) : t('purchases.returnPosted'))
      invalidate()
      closeModal()
      setTab('returns')
    },
    onError: msg.fromErr,
  })

  function confirmFullReturn(invoiceId: number, invoiceNumber?: string, returnDate?: string) {
    const label = invoiceNumber || String(invoiceId)
    if (!window.confirm(t('purchases.confirmFullReturn', { number: label }))) return
    fullReturnInvoice.mutate({ invoiceId, return_date: returnDate })
  }

  /** Open create-return form prefilled from a posted purchase invoice. */
  async function openReturnFromInvoice(invoice: {
    id: number
    invoice_number?: string
    supplier_id?: number
    supplier?: { id?: number; name?: string; phone?: string }
    warehouse_id?: number
    currency?: string
    exchange_rate?: number | string
  }) {
    setImportNotice(null)
    setCatalogExtra([])
    setSelectedId(null)
    setSelectedRow(null)
    setTab('returns')
    setRet({
      return_date: todayYmd(),
      supplier_id: String(invoice.supplier_id || invoice.supplier?.id || ''),
      warehouse_id: String(invoice.warehouse_id || defaultWarehouseId || ''),
      purchase_invoice_id: String(invoice.id),
      currency: invoice.currency || baseCurrency || 'USD',
      exchange_rate: invoice.exchange_rate != null && invoice.exchange_rate !== ''
        ? String(invoice.exchange_rate)
        : '1',
      notes: '',
      status: 'posted',
      customs_amount: '',
      transport_fees: '',
      fines_amount: '',
      other_fees: '',
      lines: [emptyReturnLine()],
    })
    setModal('create')
    await loadPurchaseReturnFromInvoice(String(invoice.id), { includeFees: true })
    msg.setMessage(t('purchases.returnFromInvoiceReady', { number: invoice.invoice_number || String(invoice.id) }))
  }

  const convertReq = useMutation({
    mutationFn: (id: number) => api.post(`/purchase-requests/${id}/convert-to-order`),
    onSuccess: () => { msg.setMessage(t('purchases.convertedToOrder')); invalidate() },
    onError: msg.fromErr,
  })

  const updateReq = useMutation({
    mutationFn: (id: number) => api.put(`/purchase-requests/${id}`, {
      request_date: req.request_date,
      required_date: req.required_date || undefined,
      supplier_id: Number(req.supplier_id) || undefined,
      warehouse_id: Number(req.warehouse_id) || undefined,
      currency: req.currency,
      exchange_rate: req.exchange_rate ? Number(req.exchange_rate) : undefined,
      lines: [purchaseLine(req.product_id, req.quantity, req.unit_cost, req.batch_no, req.serial_no, defaultTaxRate)],
    }),
    onSuccess: () => { msg.setMessage(t('purchases.requestUpdated')); invalidate(); closeModal() },
    onError: msg.fromErr,
  })

  const convertPo = useMutation({
    mutationFn: (id: number) => api.post(`/purchase-orders/${id}/convert-to-invoice`, { status: 'posted' }),
    onSuccess: () => { msg.setMessage(t('purchases.convertedToInvoice')); invalidate() },
    onError: msg.fromErr,
  })

  const payRemaining = useMutation({
    mutationFn: () => api.post(`/purchase-invoices/${selectedId}/pay-remaining`, {
      payment_date: payForm.payment_date,
      amount: Number(payForm.amount),
      cash_box_id: payForm.cash_box_id ? Number(payForm.cash_box_id) : undefined,
      method: 'cash',
      notes: payForm.notes.trim() || undefined,
    }),
    onSuccess: () => {
      msg.setMessage(t('purchases.payRemainingSaved'))
      invalidate()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const savePay = useMutation({
    mutationFn: () => api.post('/supplier-payments', {
      payment_date: pay.payment_date,
      supplier_id: Number(pay.supplier_id),
      purchase_invoice_id: pay.purchase_invoice_id ? Number(pay.purchase_invoice_id) : null,
      cash_box_id: pay.cash_box_id ? Number(pay.cash_box_id) : null,
      method: pay.method,
      status: pay.status,
      amount: Number(pay.amount),
      currency: pay.currency,
      exchange_rate: pay.exchange_rate ? Number(pay.exchange_rate) : undefined,
      base_amount: pay.base_amount ? Number(pay.base_amount) : undefined,
      notes: pay.notes.trim() || null,
    }),
    onSuccess: () => {
      msg.setMessage(t('purchases.paymentPosted'))
      for (const key of ['supplier-payments', 'purchase-invoices', 'cash-boxes', 'suppliers'] as const) {
        void qc.invalidateQueries({ queryKey: [key] })
      }
      closeModal()
    },
    onError: msg.fromErr,
  })

  const applyInvoiceCurrency = <T extends { currency: string; exchange_rate: string }>(
    invoiceId: string,
    setState: Dispatch<SetStateAction<T>>,
  ) => {
    const row = (invoices.data || []).find((i: { id: number }) => String(i.id) === invoiceId) as
      | { currency?: string; exchange_rate?: number | string }
      | undefined
    if (!row) return
    setState((prev) => ({
      ...prev,
      currency: row.currency || prev.currency || baseCurrency,
      exchange_rate: row.exchange_rate != null && row.exchange_rate !== ''
        ? String(row.exchange_rate)
        : prev.exchange_rate,
    }))
  }

  const supplierFields = <T extends { supplier_id: string; warehouse_id?: string }>(state: T, setState: Dispatch<SetStateAction<T>>, warehouse = true) => (
    <>
      <Field label={t('common.supplier')}>
        <select className={inputClass} value={state.supplier_id} onChange={(e) => setState({ ...state, supplier_id: e.target.value })} required>
          <option value="">—</option>
          {(suppliers.data || []).map((s: { id: number; name: string }) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </Field>
      {warehouse && (
        <Field label={t('common.warehouse')}>
          <select className={inputClass} value={state.warehouse_id} onChange={(e) => setState({ ...state, warehouse_id: e.target.value })} required>
            <option value="">—</option>
            {(warehouses.data || []).map((w: { id: number; name: string }) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </Field>
      )}
    </>
  )

  const productFields = <T extends { product_id: string; quantity: string; unit_cost: string; batch_no: string; serial_no: string }>(
    state: T,
    setState: Dispatch<SetStateAction<T>>,
  ) => {
    const product = (products.data || []).find((p) => String(p.id) === state.product_id)
    return (
      <>
        <ProductVariantSelect
          products={products.data || []}
          value={state.product_id}
          onChange={(productId) => setState((prev) => ({ ...prev, product_id: productId }))}
        />
        <div className="form-grid-3">
          {state.product_id && (
            <Field label={t('common.unit')}>
              <input className={`${inputClass} bg-black/5`} readOnly value={formatProductUnit(product?.unit)} />
            </Field>
          )}
          <Field label={t('common.quantity')} hint={t('common.quantityUnit')}>
            <NumericInput value={state.quantity} onChange={(v) => setState((prev) => ({ ...prev, quantity: v }))} />
          </Field>
          <Field label={t('common.cost')}>
            <NumericInput value={state.unit_cost} onChange={(v) => setState((prev) => ({ ...prev, unit_cost: v }))} />
          </Field>
        </div>
        {product?.track_batch && (
          <Field label={t('common.batch')}>
            <input className={inputClass} value={state.batch_no} onChange={(e) => setState({ ...state, batch_no: e.target.value })} required />
          </Field>
        )}
        {product?.track_serial && (
          <Field label={t('common.serial')}>
            <input className={inputClass} value={state.serial_no} onChange={(e) => setState({ ...state, serial_no: e.target.value })} required />
          </Field>
        )}
      </>
    )
  }

  const invoiceLinesEditor = (
    <FormSection
      title={t('common.lines')}
      actions={
        <PurchaseInvoiceExcelImportButtons
          onImported={(result) => {
            msg.setError('')
            applyImportedLines(result)
          }}
          onError={(message) => msg.setError(message)}
        />
      }
    >
      {importNotice && tab === 'invoices' && (
        <div className="rounded-lg border border-teal/25 bg-teal/5 px-3 py-2 text-xs text-teal">
          <p>{t('purchases.importSummary', { imported: importNotice.imported })}</p>
          {importNotice.unmatched > 0 && (
            <p className="mt-1 text-amber-800">{t('purchases.importUnmatchedCount', { count: importNotice.unmatched })}</p>
          )}
          {importNotice.errors.map((err) => (
            <p key={err.row} className="mt-1 text-rose-700">{t('purchases.importRowError', { row: err.row, message: err.message })}</p>
          ))}
        </div>
      )}
      {inv.lines.map((line, index) => {
        const product = productCatalog.find((p) => String(p.id) === line.product_id)
        const lineTotal = round2((Number(line.quantity) || 0) * (Number(line.unit_cost) || 0))
        const unmatched = Boolean(line.unmatched_label && !line.product_id)
        return (
          <div
            key={index}
            className={`form-line-card${unmatched ? ' border-amber-400' : ''}`}
            ref={index === inv.lines.length - 1 ? invLinesScroll.setLastLineRef : undefined}
          >
            <div className="form-line-card-header">
              <span>{t('common.lineN', { n: index + 1 })}</span>
              {inv.lines.length > 1 && (
                <button type="button" className="text-xs text-rose-600" onClick={() => removeInvLine(index)}>
                  {t('common.removeLine')}
                </button>
              )}
            </div>
            {unmatched && (
              <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {t('purchases.importUnmatchedLine', { label: line.unmatched_label })}
              </p>
            )}
            {line.import_notes && (
              <p className="text-xs text-black/55">{t('purchases.importLineNotes', { notes: line.import_notes })}</p>
            )}
            <ProductVariantSelect
              products={productCatalog}
              value={line.product_id}
              onChange={(productId) => {
                const selected = productCatalog.find((p) => String(p.id) === productId)
                const productChanged = productId !== line.product_id
                updateInvLine(index, {
                  product_id: productId,
                  unmatched_label: productId ? undefined : line.unmatched_label,
                  unit_cost: productChanged && selected
                    ? (line.unmatched_label && line.unit_cost ? line.unit_cost : String(selected.cost_price))
                    : line.unit_cost,
                  serial_no: selected?.track_serial ? line.serial_no : '',
                  batch_no: selected?.track_batch ? line.batch_no : '',
                })
              }}
            />
            <div className="form-grid-4">
              {line.product_id && (
                <Field label={t('common.unit')}>
                  <input className={`${inputClass} bg-black/5`} readOnly value={formatProductUnit(product?.unit)} />
                </Field>
              )}
              <Field label={t('common.quantity')} hint={t('common.quantityUnit')}>
                <NumericInput value={line.quantity} onChange={(v) => updateInvLine(index, { quantity: v })} />
              </Field>
              <Field label={t('common.cost')}>
                <NumericInput value={line.unit_cost} onChange={(v) => updateInvLine(index, { unit_cost: v })} />
              </Field>
              <Field label={t('common.total')}>
                <input className={`${inputClass} bg-black/5 tabular-nums`} readOnly value={formatQuantity(lineTotal)} />
              </Field>
            </div>
            {product?.track_batch && (
              <Field label={t('common.batch')}>
                <input className={inputClass} value={line.batch_no} onChange={(e) => updateInvLine(index, { batch_no: e.target.value })} required />
              </Field>
            )}
            {product?.track_serial && (
              <Field label={t('common.serial')}>
                <input className={inputClass} value={line.serial_no} onChange={(e) => updateInvLine(index, { serial_no: e.target.value })} required />
              </Field>
            )}
          </div>
        )
      })}
      <div className="flex justify-end">
        <Button type="button" variant="secondary" onClick={addInvLine}>{t('common.addLine')}</Button>
      </div>
      <div className="rounded-lg border border-black/10 bg-white px-3 py-2 text-sm">
        <p>
          <span className="text-black/55">{t('common.subtotal')}: </span>
          <span className="tabular-nums">{formatMoney(invoiceLineSub, inv.currency)}</span>
        </p>
        {invoiceDiscount > 0 && (
          <p>
            <span className="text-black/55">{t('common.discount')}: </span>
            <span className="tabular-nums">-{formatMoney(invoiceDiscount, inv.currency)}</span>
          </p>
        )}
        {invoiceExtrasSum > 0 && (
          <p>
            <span className="text-black/55">{t('purchases.extrasTotal')}: </span>
            <span className="tabular-nums">{formatMoney(invoiceExtrasSum, inv.currency)}</span>
          </p>
        )}
        {invoiceTaxAmt > 0 && (
          <p>
            <span className="text-black/55">{t('common.tax')}: </span>
            <span className="tabular-nums">{formatMoney(invoiceTaxAmt, inv.currency)}</span>
          </p>
        )}
        <p className="font-bold">
          {t('common.total')}: <span className="tabular-nums">{formatMoney(invoiceEstTotal, inv.currency)}</span>
        </p>
      </div>
    </FormSection>
  )

  const returnLinesEditor = (
    <FormSection
      title={t('common.lines')}
      actions={
        <PurchaseInvoiceExcelImportButtons
          templatePath="/imports/purchase-returns/lines/template"
          previewPath="/imports/purchase-returns/lines/preview"
          fileName="purchase-return-lines-template.xlsx"
          onImported={(result) => {
            msg.setError('')
            applyImportedReturnLines(result)
          }}
          onError={(message) => msg.setError(message)}
        />
      }
    >
      {importNotice && tab === 'returns' && (
        <div className="rounded-lg border border-teal/25 bg-teal/5 px-3 py-2 text-xs text-teal">
          <p>{t('purchases.importReturnSummary', { imported: importNotice.imported })}</p>
          {importNotice.unmatched > 0 && (
            <p className="mt-1 text-amber-800">{t('purchases.importUnmatchedCount', { count: importNotice.unmatched })}</p>
          )}
          {importNotice.errors.map((err) => (
            <p key={err.row} className="mt-1 text-rose-700">{t('purchases.importRowError', { row: err.row, message: err.message })}</p>
          ))}
        </div>
      )}
      {ret.lines.map((line, index) => {
        const product = productCatalog.find((p) => String(p.id) === line.product_id)
        const lineTotal = round2((Number(line.quantity) || 0) * (Number(line.unit_cost) || 0))
        const unmatched = Boolean(line.unmatched_label && !line.product_id)
        return (
          <div
            key={index}
            className={`form-line-card${unmatched ? ' border-amber-400' : ''}`}
            ref={index === ret.lines.length - 1 ? retLinesScroll.setLastLineRef : undefined}
          >
            <div className="form-line-card-header">
              <span>{t('common.lineN', { n: index + 1 })}</span>
              {ret.lines.length > 1 && (
                <button type="button" className="text-xs text-rose-600" onClick={() => removeRetLine(index)}>
                  {t('common.removeLine')}
                </button>
              )}
            </div>
            {unmatched && (
              <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {t('purchases.importUnmatchedLine', { label: line.unmatched_label })}
              </p>
            )}
            {line.import_notes && (
              <p className="text-xs text-black/55">{t('purchases.importLineNotes', { notes: line.import_notes })}</p>
            )}
            <ProductVariantSelect
              products={productCatalog}
              value={line.product_id}
              onChange={(productId) => {
                const selected = productCatalog.find((p) => String(p.id) === productId)
                const productChanged = productId !== line.product_id
                updateRetLine(index, {
                  product_id: productId,
                  unmatched_label: productId ? undefined : line.unmatched_label,
                  unit_cost: productChanged && selected
                    ? (line.unmatched_label && line.unit_cost ? line.unit_cost : String(selected.cost_price))
                    : line.unit_cost,
                  serial_no: selected?.track_serial ? line.serial_no : '',
                  batch_no: selected?.track_batch ? line.batch_no : '',
                })
              }}
            />
            <div className="form-grid-4">
              {line.product_id && (
                <Field label={t('common.unit')}>
                  <input className={`${inputClass} bg-black/5`} readOnly value={formatProductUnit(product?.unit)} />
                </Field>
              )}
              <Field label={t('common.quantity')} hint={t('common.quantityUnit')}>
                <NumericInput value={line.quantity} onChange={(v) => updateRetLine(index, { quantity: v })} />
              </Field>
              <Field label={t('common.cost')}>
                <NumericInput value={line.unit_cost} onChange={(v) => updateRetLine(index, { unit_cost: v })} />
              </Field>
              <Field label={t('common.total')}>
                <input className={`${inputClass} bg-black/5 tabular-nums`} readOnly value={formatQuantity(lineTotal)} />
              </Field>
            </div>
            {product?.track_batch && (
              <Field label={t('common.batch')}>
                <input className={inputClass} value={line.batch_no} onChange={(e) => updateRetLine(index, { batch_no: e.target.value })} required />
              </Field>
            )}
            {product?.track_serial && (
              <Field label={t('common.serial')}>
                <input className={inputClass} value={line.serial_no} onChange={(e) => updateRetLine(index, { serial_no: e.target.value })} required />
              </Field>
            )}
          </div>
        )
      })}
      <div className="flex justify-end">
        <Button type="button" variant="secondary" onClick={addRetLine}>{t('common.addLine')}</Button>
      </div>
      <div className="rounded-lg border border-black/10 bg-white px-3 py-2 text-sm">
        <p>
          <span className="text-black/55">{t('common.subtotal')}: </span>
          <span className="tabular-nums">{formatMoney(retLineSub, ret.currency)}</span>
        </p>
        {retExtrasSum > 0 && (
          <p>
            <span className="text-black/55">{t('purchases.extrasTotal')}: </span>
            <span className="tabular-nums">{formatMoney(retExtrasSum, ret.currency)}</span>
          </p>
        )}
        <p className="font-bold">
          {t('common.total')}: <span className="tabular-nums">{formatMoney(retEstTotal, ret.currency)}</span>
        </p>
      </div>
    </FormSection>
  )

  const detailPath = tab === 'requests' ? 'purchase-requests' : tab === 'orders' ? 'purchase-orders' : tab === 'invoices' ? 'purchase-invoices' : tab === 'returns' ? 'purchase-returns' : 'supplier-payments'
  const hasDetailEndpoint = tab !== 'payments'
  const detail = useQuery({
    queryKey: ['purchase-detail', tab, selectedId],
    enabled: !!selectedId && modal !== null && hasDetailEndpoint,
    queryFn: async () => (await api.get(`/${detailPath}/${selectedId}`)).data.data,
  })

  useEffect(() => {
    if (modal !== 'edit' || !detail.data) return
    const data = detail.data
    if (tab === 'invoices') {
      const items = (data.lines || data.items || []) as {
        product_id?: number
        product?: { id?: number }
        quantity?: number
        unit_cost?: number
        batch_no?: string
        serial_no?: string
      }[]
      setInv({
        invoice_date: String(data.invoice_date || '').slice(0, 10),
        status: String(data.status || 'posted'),
        payment_type: String(data.payment_type || 'credit'),
        paid_amount: data.payment_type === 'partial' ? String(data.paid_amount ?? '') : '',
        cash_box_id: data.cash_box_id ? String(data.cash_box_id) : '',
        notes: String(data.notes || ''),
        discount_amount: data.discount_amount != null && Number(data.discount_amount) > 0 ? String(data.discount_amount) : '',
        customs_amount: data.customs_amount != null && Number(data.customs_amount) > 0 ? String(data.customs_amount) : '',
        transport_fees: data.transport_fees != null && Number(data.transport_fees) > 0 ? String(data.transport_fees) : '',
        fines_amount: data.fines_amount != null && Number(data.fines_amount) > 0 ? String(data.fines_amount) : '',
        other_fees: data.other_fees != null && Number(data.other_fees) > 0 ? String(data.other_fees) : '',
        supplier_id: String(data.supplier_id || data.supplier?.id || ''),
        warehouse_id: String(data.warehouse_id || data.warehouse?.id || ''),
        currency: data.currency || 'USD',
        exchange_rate: String(data.exchange_rate || '1'),
        lines: items.length
          ? items.map((line) => ({
              product_id: String(line.product_id || line.product?.id || ''),
              quantity: String(line.quantity || 1),
              unit_cost: String(line.unit_cost || ''),
              batch_no: line.batch_no || '',
              serial_no: line.serial_no || '',
            }))
          : [emptyInvoiceLine()],
      })
      return
    }
    const line = data.items?.[0] || data.lines?.[0] || {}
    setReq({
      request_date: String(data.request_date || '').slice(0, 10),
      required_date: String(data.required_date || '').slice(0, 10),
      supplier_id: String(data.supplier_id || data.supplier?.id || ''),
      warehouse_id: String(data.warehouse_id || data.warehouse?.id || ''),
      product_id: String(line.product_id || line.product?.id || ''),
      quantity: String(line.quantity || 1),
      unit_cost: String(line.unit_cost || ''),
      batch_no: line.batch_no || '',
      serial_no: line.serial_no || '',
      currency: data.currency || 'USD',
      exchange_rate: String(data.exchange_rate || ''),
    })
  }, [detail.data, modal, tab])

  const summary = (data: Record<string, any>) => {
    if (tab === 'invoices' && data.invoice_number) {
      return (
        <div className="form-stack">
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            {data.payment_type && (
              <p><b>{t('common.paymentType')}:</b> {paymentTypeLabel(String(data.payment_type), t)}</p>
            )}
            {data.paid_amount != null && (
              <p><b>{t('common.paidAmount')}:</b> {String(data.paid_amount)} / {String(data.total)} — {t('common.remainingAmount')}: {String(Number(data.total || 0) - Number(data.paid_amount || 0))}</p>
            )}
            {data.discount_amount != null && Number(data.discount_amount) > 0 && (
              <p><b>{t('common.discount')}:</b> {String(data.discount_amount)}</p>
            )}
            {data.tax_amount != null && Number(data.tax_amount) > 0 && (
              <p><b>{t('common.tax')}:</b> {String(data.tax_amount)}</p>
            )}
            {Number(data.customs_amount) > 0 && (
              <p><b>{t('purchases.customs')}:</b> {String(data.customs_amount)}</p>
            )}
            {Number(data.transport_fees) > 0 && (
              <p><b>{t('purchases.transportFees')}:</b> {String(data.transport_fees)}</p>
            )}
            {Number(data.fines_amount) > 0 && (
              <p><b>{t('purchases.fines')}:</b> {String(data.fines_amount)}</p>
            )}
            {Number(data.other_fees) > 0 && (
              <p><b>{t('purchases.otherFees')}:</b> {String(data.other_fees)}</p>
            )}
          </div>
          <div className="rounded-lg border border-black/10 bg-white p-4">
            <PurchaseInvoicePrintView invoice={data as PurchaseInvoicePrintData} />
          </div>
          {selectedId && <AttachmentPanel attachableType="purchase_invoice" attachableId={selectedId} />}
        </div>
      )
    }
    const linkedInvoice = data.invoice as { invoice_number?: string } | undefined
    const lines = ((data.items || data.lines) || []) as {
      product?: { name?: string; brand?: string; model?: string; unit?: { name?: string; symbol?: string } }
      quantity?: number
      line_total?: number
      serial_no?: string
    }[]

    return (
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <p><b>{t('common.number')}:</b> {data.request_number || data.order_number || data.invoice_number || data.return_number || data.payment_number || '—'}</p>
          <p><b>{t('common.status')}:</b> {documentStatusLabel(data.status)}</p>
          {data.return_date != null && (
            <p><b>{t('common.date')}:</b> {String(data.return_date).slice(0, 10)}</p>
          )}
          <p><b>{t('common.supplier')}:</b> {data.supplier?.name || '—'}</p>
          {(tab === 'returns' || data.warehouse?.name) && (
            <p><b>{t('common.warehouse')}:</b> {data.warehouse?.name || '—'}</p>
          )}
          {tab === 'returns' && (
            <p><b>{t('purchases.linkedInvoice')}:</b> {linkedInvoice?.invoice_number || '—'}</p>
          )}
          <p><b>{t('common.currency')}:</b> {data.currency || baseCurrency}</p>
          {data.exchange_rate != null && (data.currency || baseCurrency) !== baseCurrency && (
            <p><b>{t('common.exchangeRate')}:</b> {data.exchange_rate}</p>
          )}
          {Number(data.customs_amount) > 0 && (
            <p><b>{t('purchases.shippingFees')}:</b> {formatMoney(data.customs_amount, data.currency || baseCurrency)}</p>
          )}
          {Number(data.transport_fees) > 0 && (
            <p><b>{t('purchases.transportFees')}:</b> {formatMoney(data.transport_fees, data.currency || baseCurrency)}</p>
          )}
          {Number(data.fines_amount) > 0 && (
            <p><b>{t('purchases.fines')}:</b> {formatMoney(data.fines_amount, data.currency || baseCurrency)}</p>
          )}
          {Number(data.other_fees) > 0 && (
            <p><b>{t('purchases.otherFees')}:</b> {formatMoney(data.other_fees, data.currency || baseCurrency)}</p>
          )}
          {tab === 'returns' && Number(data.applied_amount) > 0 && (
            <p><b>{t('purchases.appliedAmount')}:</b> {formatMoney(data.applied_amount, data.currency || baseCurrency)}</p>
          )}
          {tab === 'returns' && Number(data.refund_amount) > 0 && (
            <p><b>{t('purchases.refundAmount')}:</b> {formatMoney(data.refund_amount, data.currency || baseCurrency)}</p>
          )}
          <p><b>{t('common.total')}:</b> {formatMoney(data.total || data.amount, data.currency || baseCurrency)}</p>
          {data.notes ? (
            <p className="sm:col-span-2"><b>{t('common.notes')}:</b> {String(data.notes)}</p>
          ) : null}
        </div>
        {tab === 'payments' && selectedId && (
          <AttachmentPanel attachableType="supplier_payment" attachableId={selectedId} />
        )}
        {lines.length > 0 && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  {search.debouncedQ ? <th>#</th> : null}
                  <th>{t('common.product')}</th>
                  <th>{t('warehouse.brand')}</th>
                  <th>{t('warehouse.model')}</th>
                  <th>{t('common.unit')}</th>
                  <th title={t('common.quantityUnit')}>{t('common.quantity')}</th>
                  {lines.some((l) => l.serial_no) && <th>{t('common.serial')}</th>}
                  <th>{t('common.total')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => {
                  const isMatch = !!search.debouncedQ && productMatchesSearchTerm(line.product, search.debouncedQ)
                  return (
                  <tr key={index} className={isMatch ? 'bg-amber-100/90 ring-1 ring-inset ring-amber-300' : undefined}>
                    {search.debouncedQ ? (
                      <td className={`tabular-nums text-xs ${isMatch ? 'font-bold text-amber-900' : 'text-black/40'}`}>{index + 1}</td>
                    ) : null}
                    <td>{line.product?.name || '—'}{isMatch ? <span className="ms-1 text-[10px] font-semibold text-amber-800">★</span> : null}</td>
                    <td>{line.product?.brand || '—'}</td>
                    <td>{line.product?.model || '—'}</td>
                    <td>{unitFromProduct(line.product)}</td>
                    <td className="tabular-nums">{formatQuantity(line.quantity)}</td>
                    {lines.some((l) => l.serial_no) && (
                      <td className="font-mono text-xs">{line.serial_no || '—'}</td>
                    )}
                    <td>{line.line_total}</td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  const tabs = [
    { id: 'requests', label: t('purchases.requests') },
    { id: 'orders', label: t('purchases.orders') },
    { id: 'invoices', label: t('purchases.invoices') },
    { id: 'returns', label: t('purchases.returns') },
    { id: 'payments', label: t('purchases.payments') },
  ]

  return (
    <div className="page-layout">
      <PageHeader
        title={t('purchases.title')}
        subtitle={t('purchases.subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ListSearchInput
              value={search.q}
              onChange={search.setQ}
              placeholder={t('common.searchDocsPlaceholder')}
            />
            {tab === 'invoices' && (
              <select
                className={`${inputClass} w-auto min-w-[10rem]`}
                value={unsettledOnly ? 'unsettled' : 'all'}
                onChange={(e) => setUnsettledOnly(e.target.value === 'unsettled')}
                aria-label={t('purchases.filterSettlement')}
              >
                <option value="all">{t('purchases.filterAllInvoices')}</option>
                <option value="unsettled">{t('purchases.filterUnsettled')}</option>
              </select>
            )}
            <ExcelExportButton path={`/exports/${excelModuleForPurchasesTab(tab)}`} />
            {tab === 'invoices' && (
              <PdfExportButton
                label={t('common.exportPdfAll')}
                fileName="purchase-invoices"
                printPaths={(invoices.data || []).map((i: { id: number }) => `/print/purchase-invoices/${i.id}`)}
                disabled={!(invoices.data || []).length}
              />
            )}
            <Button variant="primary" onClick={openCreate}>{t('common.add')}</Button>
          </div>
        }
      />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      <Msg message={msg.message} error={msg.error} />

      {tab === 'requests' && (
        <Panel>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.supplier')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(requests.data || []).map((r: { id: number; request_number: string; total: number; status: string; currency?: string; matched_lines?: MatchedProductLine[]; supplier?: { name: string } }) => (
                  <tr key={r.id} className={`cursor-pointer${r.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(r, r.status !== 'converted')}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {r.request_number}
                        <MatchedLinesBadge lines={r.matched_lines} />
                      </span>
                    </td>
                    <td>{r.supplier?.name || '—'}</td>
                    <td>{r.currency || 'USD'}</td>
                    <td>{r.total}</td>
                    <td>{documentStatusLabel(r.status)}</td>
                    <td>
                      <TableActions>
                      {r.status !== 'converted' && <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); convertReq.mutate(r.id) }}>{t('purchases.convertToOrder')}</button>}
                      {canDeletePurchase('requests', r.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('requests', r.id, r.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeleteConverted')}>{t('common.delete')}</span>}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
        </Panel>
      )}

      {tab === 'orders' && (
        <Panel>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.supplier')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(orders.data || []).map((o: { id: number; order_number: string; total: number; status: string; currency?: string; matched_lines?: MatchedProductLine[]; supplier?: { name: string } }) => (
                  <tr key={o.id} className={`cursor-pointer${o.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(o)}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {o.order_number}
                        <MatchedLinesBadge lines={o.matched_lines} />
                      </span>
                    </td>
                    <td>{o.supplier?.name}</td>
                    <td>{o.currency || 'USD'}</td>
                    <td>{o.total}</td>
                    <td>{documentStatusLabel(o.status)}</td>
                    <td>
                      <TableActions>
                      {o.status !== 'converted' && <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); convertPo.mutate(o.id) }}>{t('purchases.convertToInvoice')}</button>}
                      {canDeletePurchase('orders', o.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('orders', o.id, o.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeleteConverted')}>{t('common.delete')}</span>}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
        </Panel>
      )}

      {tab === 'invoices' && (
        <>
        <Panel>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.dateTime')}</th><th>{t('common.supplier')}</th><th>ملاحظات</th><th>{t('common.paymentType')}</th><th>{t('common.currency')}</th><th>{t('common.discount')}</th><th>{t('common.total')}</th>{taxEnabled && <th>{t('common.tax')}</th>}<th>{t('common.paidAmount')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(invoices.data || []).map((i: { id: number; invoice_number: string; invoice_date?: string; created_at?: string; total: number; tax_amount?: number; paid_amount?: number; discount_amount?: number; payment_type?: string; status: string; currency?: string; notes?: string | null; attachments_count?: number; matched_lines?: MatchedProductLine[]; supplier?: { name: string; phone?: string } }) => (
                  <tr key={i.id} className={`cursor-pointer${i.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(i)}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {i.invoice_number}
                        <AttachmentIcon count={i.attachments_count} />
                        <MatchedLinesBadge lines={i.matched_lines} />
                      </span>
                    </td>
                    <td className="whitespace-nowrap text-xs tabular-nums">{formatInvoiceDateTime(i.invoice_date, i.created_at)}</td>
                    <td>{i.supplier?.name}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={i.notes || undefined}>{i.notes || '—'}</td>
                    <td>{paymentTypeLabel(i.payment_type, t)}</td>
                    <td>{i.currency || 'USD'}</td>
                    <td className="tabular-nums">{Number(i.discount_amount || 0) > 0 ? formatMoney(i.discount_amount, i.currency || 'USD') : '—'}</td>
                    <td className="tabular-nums font-medium">{formatMoney(i.total, i.currency || 'USD')}</td>
                    {taxEnabled && <td className="tabular-nums">{formatMoney(i.tax_amount ?? 0, i.currency || 'USD')}</td>}
                    <td className="tabular-nums">{formatMoney(i.paid_amount ?? 0, i.currency || 'USD')}</td>
                    <td>{documentStatusLabel(i.status)}</td>
                    <td>
                      <TableActions>
                      {canEditInvoices && (
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openRow(i, true) }}>{t('common.edit')}</button>
                      )}
                      <button type="button" className="text-xs text-teal print-hide" onClick={(e) => { e.stopPropagation(); printInvoice(i.id) }}>{t('common.print')}</button>
                      <span className="print-hide">
                        <PdfExportButton
                          compact
                          printPath={`/print/purchase-invoices/${i.id}`}
                          fileName={buildDocumentBaseName(t('documents.purchaseInvoice'), i.supplier?.name)}
                        />
                      </span>
                      <span className="print-hide">
                        <WhatsAppSendButton
                          compact
                          defaultPhone={i.supplier?.phone}
                          printPath={`/print/purchase-invoices/${i.id}`}
                          fileName={buildDocumentBaseName(t('documents.purchaseInvoice'), i.supplier?.name)}
                          documentLabel={t('documents.purchaseInvoice')}
                          messageDetails={invoiceMessageDetails(t, {
                            partnerName: i.supplier?.name,
                            partnerKind: 'supplier',
                            documentNumber: i.invoice_number,
                          })}
                        />
                      </span>
                      {canPayInvoice(i) && (
                        <button
                          type="button"
                          className="text-xs text-teal"
                          onClick={(e) => { e.stopPropagation(); openPayRemaining(i) }}
                        >
                          {t('purchases.payRemaining')}
                        </button>
                      )}
                      {canManagePurchases && i.status === 'posted' && (
                        <>
                          <button
                            type="button"
                            className="text-xs text-teal"
                            onClick={(e) => {
                              e.stopPropagation()
                              void openReturnFromInvoice(i)
                            }}
                          >
                            {t('purchases.createReturnFromInvoice')}
                          </button>
                          <button
                            type="button"
                            className="text-xs text-amber-800"
                            disabled={fullReturnInvoice.isPending}
                            onClick={(e) => {
                              e.stopPropagation()
                              confirmFullReturn(i.id, i.invoice_number)
                            }}
                          >
                            {t('purchases.returnFullInvoice')}
                          </button>
                        </>
                      )}
                      {canDeletePurchase('invoices', i.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('invoices', i.id, i.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
        </Panel>
        {!!search.debouncedQ && (returns.data || []).length > 0 && (
          <Panel>
            <p className="mb-2 text-xs font-semibold text-teal">{t('common.matchingReturns')}</p>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.supplier')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(returns.data || []).map((r: { id: number; return_number: string; total: number; status: string; currency?: string; supplier?: { name: string } }) => (
                  <tr key={r.id} className="cursor-pointer" onClick={() => { setTab('returns'); openRow(r) }}>
                    <td className="font-mono text-xs">{r.return_number}</td>
                    <td>{r.supplier?.name}</td>
                    <td>{r.currency || 'USD'}</td>
                    <td>{r.total}</td>
                    <td>{documentStatusLabel(r.status)}</td>
                    <td>
                      <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); setTab('returns'); openRow(r) }}>{t('common.view')}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
        </>
      )}

      {tab === 'returns' && (
        <Panel>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.supplier')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(returns.data || []).map((r: { id: number; return_number: string; total: number; status: string; currency?: string; supplier?: { name: string } }) => (
                  <tr key={r.id} className="cursor-pointer" onClick={() => openRow(r)}>
                    <td className="font-mono text-xs">{r.return_number}</td>
                    <td>{r.supplier?.name}</td>
                    <td>{r.currency || 'USD'}</td>
                    <td>{r.total}</td>
                    <td>{documentStatusLabel(r.status)}</td>
                    <td>
                      {canDeletePurchase('returns', r.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('returns', r.id, r.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
        </Panel>
      )}

      {tab === 'payments' && (
        <Panel>
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.supplier')}</th><th>{t('common.currency')}</th><th>{t('common.amount')}</th><th>{t('common.notes')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(payments.data || []).map((p: { id: number; payment_number: string; amount: number; status: string; currency?: string; notes?: string | null; supplier?: { name: string } }) => (
                  <tr key={p.id} className="cursor-pointer" onClick={() => openRow(p)}>
                    <td className="font-mono text-xs">{p.payment_number}</td>
                    <td>{p.supplier?.name}</td>
                    <td>{p.currency || 'USD'}</td>
                    <td>{p.amount}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={p.notes || undefined}>{p.notes || '—'}</td>
                    <td>{documentStatusLabel(p.status)}</td>
                    <td>
                      {canDeletePurchase('payments', p.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('payments', p.id, p.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
        </Panel>
      )}
      <Modal
        open={modal !== null}
        onClose={closeModal}
        title={
          modal === 'create' ? t('common.add')
            : modal === 'edit' ? t('common.edit')
              : modal === 'pay' ? t('purchases.payRemaining')
                : t('common.view')
        }
        size={(tab === 'invoices' || tab === 'returns') && (modal === 'view' || modal === 'create' || modal === 'edit') ? 'xl' : 'lg'}
        footer={
          modal === 'pay' ? (
            <>
              <Button variant="secondary" onClick={closeModal}>{t('common.cancel')}</Button>
              <Button variant="primary" type="submit" form="purchase-pay-form" disabled={payRemaining.isPending}>
                {t('purchases.payAndClose')}
              </Button>
            </>
          ) : modal !== 'view' ? (
            <><Button variant="secondary" onClick={closeModal}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="purchase-form">{t('common.save')}</Button></>
          ) : (
            <>
              {tab === 'invoices' && selectedId && (
                <>
                  {canEditInvoices && (
                    <Button variant="secondary" onClick={() => openRow((detail.data || selectedRow || { id: selectedId }) as Record<string, unknown> & { id: number }, true)}>
                      {t('common.edit')}
                    </Button>
                  )}
                  {canPayInvoice({
                    status: String((detail.data as { status?: string } | undefined)?.status || selectedRow?.status || ''),
                    total: Number((detail.data as { total?: number } | undefined)?.total ?? selectedRow?.total ?? 0),
                    paid_amount: Number((detail.data as { paid_amount?: number } | undefined)?.paid_amount ?? selectedRow?.paid_amount ?? 0),
                  }) && (
                    <Button
                      variant="primary"
                      onClick={() => {
                        const src = (detail.data || selectedRow || {}) as Record<string, unknown>
                        openPayRemaining({
                          id: selectedId,
                          total: Number(src.total ?? 0),
                          paid_amount: Number(src.paid_amount ?? 0),
                          status: String(src.status || ''),
                          invoice_number: src.invoice_number as string | undefined,
                          cash_box_id: src.cash_box_id as number | null | undefined,
                          supplier: src.supplier as { name?: string; phone?: string } | undefined,
                        })
                      }}
                    >
                      {t('purchases.payRemaining')}
                    </Button>
                  )}
                  {canManagePurchases
                    && String((detail.data as { status?: string } | undefined)?.status || selectedRow?.status || '') === 'posted'
                    && (
                    <>
                      <Button
                        variant="primary"
                        onClick={() => {
                          const src = (detail.data || selectedRow || {}) as {
                            id?: number
                            invoice_number?: string
                            supplier_id?: number
                            supplier?: { id?: number }
                            warehouse_id?: number
                            currency?: string
                            exchange_rate?: number | string
                          }
                          void openReturnFromInvoice({
                            id: selectedId,
                            invoice_number: src.invoice_number,
                            supplier_id: src.supplier_id,
                            supplier: src.supplier,
                            warehouse_id: src.warehouse_id,
                            currency: src.currency,
                            exchange_rate: src.exchange_rate,
                          })
                        }}
                      >
                        {t('purchases.createReturnFromInvoice')}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={fullReturnInvoice.isPending}
                        onClick={() => {
                          const number = (detail.data as { invoice_number?: string } | undefined)?.invoice_number
                            || (selectedRow as { invoice_number?: string } | null)?.invoice_number
                          confirmFullReturn(selectedId, number)
                        }}
                      >
                        {fullReturnInvoice.isPending ? t('common.loading') : t('purchases.returnFullInvoice')}
                      </Button>
                    </>
                  )}
                  <Button variant="secondary" onClick={() => printInvoice(selectedId)}><Printer size={16} /> {t('common.print')}</Button>
                  <PdfExportButton
                    printPath={`/print/purchase-invoices/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.purchaseInvoice'),
                      (detail.data as { supplier?: { name?: string } } | undefined)?.supplier?.name
                        || (selectedRow as { supplier?: { name?: string } } | null)?.supplier?.name,
                    )}
                  />
                  <WhatsAppSendButton
                    defaultPhone={(detail.data as { supplier?: { phone?: string } } | undefined)?.supplier?.phone
                      || (selectedRow as { supplier?: { phone?: string } } | null)?.supplier?.phone}
                    printPath={`/print/purchase-invoices/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.purchaseInvoice'),
                      (detail.data as { supplier?: { name?: string } } | undefined)?.supplier?.name
                        || (selectedRow as { supplier?: { name?: string } } | null)?.supplier?.name,
                    )}
                    documentLabel={t('documents.purchaseInvoice')}
                    messageDetails={invoiceMessageDetails(t, {
                      partnerName:
                        (detail.data as { supplier?: { name?: string } } | undefined)?.supplier?.name
                        || (selectedRow as { supplier?: { name?: string } } | null)?.supplier?.name,
                      partnerKind: 'supplier',
                      documentNumber:
                        (detail.data as { invoice_number?: string } | undefined)?.invoice_number
                        || (selectedRow as { invoice_number?: string } | null)?.invoice_number,
                    })}
                  />
                </>
              )}
              {selectedId && selectedRow && canDeletePurchase(tab, String(selectedRow.status || '')) && (
                <Button variant="danger" disabled={deleteDoc.isPending} onClick={() => askDelete(tab, selectedId, String(selectedRow.status || ''))}>{t('common.delete')}</Button>
              )}
              <Button variant="secondary" onClick={closeModal}>{t('common.close')}</Button>
            </>
          )
        }
      >
        {modal === 'pay' ? (
          <form
            id="purchase-pay-form"
            className="form-stack"
            onSubmit={(e) => { e.preventDefault(); payRemaining.mutate() }}
          >
            <p className="text-sm text-black/70">
              {(selectedRow as { invoice_number?: string } | null)?.invoice_number
                ? `${t('common.invoice')}: ${(selectedRow as { invoice_number?: string }).invoice_number}`
                : null}
              {(selectedRow as { supplier?: { name?: string } } | null)?.supplier?.name
                ? ` — ${(selectedRow as { supplier?: { name?: string } }).supplier?.name}`
                : null}
            </p>
            <p className="text-xs leading-relaxed text-black/55">{t('purchases.payRemainingHint')}</p>
            <div className="form-grid-2">
              <Field label={t('common.remainingAmount')}>
                <input
                  className={inputClass}
                  readOnly
                  value={String(invoiceRemaining({
                    total: Number(selectedRow?.total || 0),
                    paid_amount: Number(selectedRow?.paid_amount || 0),
                  }))}
                />
              </Field>
              <Field label={t('common.paymentDate')} hint={t('common.manualDateHint')}>
                <input
                  type="date"
                  className={inputClass}
                  value={payForm.payment_date}
                  onChange={(e) => setPayForm({ ...payForm, payment_date: e.target.value })}
                  required
                />
              </Field>
              <Field label={t('common.amount')}>
                <NumericInput
                  className={inputClass}
                  value={payForm.amount}
                  onChange={(v) => setPayForm({ ...payForm, amount: v })}
                />
              </Field>
              <Field label={t('common.cashBox')}>
                <select
                  className={inputClass}
                  value={payForm.cash_box_id}
                  onChange={(e) => setPayForm({ ...payForm, cash_box_id: e.target.value })}
                >
                  <option value="">—</option>
                  {(cashBoxes.data || []).filter((c) => {
                    const cur = String((selectedRow as { currency?: string } | null)?.currency || baseCurrency || 'USD').toUpperCase()
                    return (c.currency || 'USD').toUpperCase() === cur
                  }).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.currency ? ` (${c.currency})` : ''}{c.is_default ? ` — ${t('common.mainCashBox')}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label={t('common.notes')}>
              <textarea
                className={inputClass}
                rows={2}
                value={payForm.notes}
                onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
                placeholder={t('purchases.paymentNotesPlaceholder')}
              />
            </Field>
          </form>
        ) : modal === 'view' ? (detail.isLoading ? <p>{t('common.loading')}</p> : summary(detail.data || selectedRow || {})) : (
          <form id="purchase-form" className="form-stack" onSubmit={(e) => { e.preventDefault(); if (tab === 'requests') modal === 'edit' && selectedId ? updateReq.mutate(selectedId) : saveReq.mutate(); else if (tab === 'orders') savePo.mutate(); else if (tab === 'invoices') saveInv.mutate(); else if (tab === 'returns') saveRet.mutate(); else savePay.mutate() }}>
            {tab === 'requests' && (
              <FormStack>
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={req.request_date} onChange={(e) => setReq({ ...req, request_date: e.target.value })} /></Field>
                  {supplierFields(req, setReq)}
                </div>
                <DocumentCurrencyFields state={req} setState={setReq} currencies={currencyList} baseCurrency={baseCurrency} />
                {productFields(req, setReq)}
              </FormStack>
            )}
            {tab === 'orders' && (
              <FormStack>
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={po.order_date} onChange={(e) => setPo({ ...po, order_date: e.target.value })} /></Field>
                  {supplierFields(po, setPo)}
                </div>
                <DocumentCurrencyFields state={po} setState={setPo} currencies={currencyList} baseCurrency={baseCurrency} />
                {productFields(po, setPo)}
              </FormStack>
            )}
            {tab === 'invoices' && (
              <FormStack>
                {modal === 'edit' && (
                  <p className="rounded-lg border border-teal/20 bg-teal/5 px-3 py-2 text-xs text-teal">
                    {t('purchases.safeEditNotice')}
                  </p>
                )}
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={inv.invoice_date} onChange={(e) => setInv({ ...inv, invoice_date: e.target.value })} /></Field>
                  {supplierFields(inv, setInv)}
                </div>
                <DocumentCurrencyFields state={inv} setState={setInv} currencies={currencyList} baseCurrency={baseCurrency} showBasePreview documentTotal={invoiceEstTotal} />
                {invoiceLinesEditor}
                <FormSection title={t('purchases.costExtrasHint')}>
                  <div className="form-grid-2">
                    <Field label={t('purchases.customs')}><NumericInput value={inv.customs_amount} onChange={(v) => setInv((prev) => ({ ...prev, customs_amount: v }))} /></Field>
                    <Field label={t('purchases.transportFees')}><NumericInput value={inv.transport_fees} onChange={(v) => setInv((prev) => ({ ...prev, transport_fees: v }))} /></Field>
                    <Field label={t('purchases.fines')}><NumericInput value={inv.fines_amount} onChange={(v) => setInv((prev) => ({ ...prev, fines_amount: v }))} /></Field>
                    <Field label={t('purchases.otherFees')}><NumericInput value={inv.other_fees} onChange={(v) => setInv((prev) => ({ ...prev, other_fees: v }))} /></Field>
                  </div>
                  {invoiceExtrasSum > 0 && (
                    <p className="text-xs text-black/55">{t('purchases.extrasTotal')}: <span className="tabular-nums font-medium text-black/80">{formatMoney(invoiceExtrasSum, inv.currency)}</span></p>
                  )}
                </FormSection>
                <div className="form-grid-2">
                  <Field label={t('common.discount')}>
                    <NumericInput value={inv.discount_amount} onChange={(v) => setInv((prev) => ({ ...prev, discount_amount: v }))} />
                  </Field>
                  <Field label="ملاحظات"><textarea className={inputClass} rows={2} value={inv.notes} onChange={(e) => setInv({ ...inv, notes: e.target.value })} placeholder="ملاحظات اختيارية على الفاتورة" /></Field>
                </div>
                <PaymentTypeFields state={inv} setState={setInv} cashBoxes={cashBoxes.data || []} documentCurrency={inv.currency} estimatedTotal={invoiceEstTotal} showTaxToggle={taxEnabled} applyTax={applyPurchaseTax} onApplyTaxChange={setApplyPurchaseTax} taxRate={purchaseTaxRate} onTaxRateChange={setPurchaseTaxRate} partner="supplier" />
                <PendingAttachmentField file={pendingAttachment} onChange={setPendingAttachment} />
              </FormStack>
            )}
            {tab === 'returns' && (
              <FormStack>
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={ret.return_date} onChange={(e) => setRet({ ...ret, return_date: e.target.value })} /></Field>
                  {supplierFields(ret, setRet)}
                  <Field label={t('common.invoice')}>
                    <select
                      className={inputClass}
                      value={ret.purchase_invoice_id}
                      onChange={(e) => {
                        const id = e.target.value
                        setRet((prev) => ({
                          ...prev,
                          purchase_invoice_id: id,
                          ...(id ? {} : {
                            customs_amount: '',
                            transport_fees: '',
                            fines_amount: '',
                            other_fees: '',
                            lines: [emptyReturnLine()],
                          }),
                        }))
                        applyInvoiceCurrency(id, setRet)
                        if (id) void loadPurchaseReturnLinesFromInvoice(id)
                      }}
                    >
                      <option value="">—</option>
                      {(invoices.data || []).map((i: { id: number; invoice_number: string }) => <option key={i.id} value={i.id}>{i.invoice_number}</option>)}
                    </select>
                  </Field>
                </div>
                {ret.purchase_invoice_id ? (
                  <div className="flex flex-col items-end gap-2">
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => void returnFullInvoice()}
                      >
                        {t('purchases.loadFullInvoice')}
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        disabled={fullReturnInvoice.isPending}
                        onClick={() => {
                          const invMeta = (invoices.data || []).find(
                            (i: { id: number; invoice_number: string }) => String(i.id) === String(ret.purchase_invoice_id),
                          ) as { id: number; invoice_number: string } | undefined
                          confirmFullReturn(
                            Number(ret.purchase_invoice_id),
                            invMeta?.invoice_number,
                            ret.return_date,
                          )
                        }}
                      >
                        {fullReturnInvoice.isPending ? t('common.loading') : t('purchases.returnFullInvoiceNow')}
                      </Button>
                    </div>
                    <p className="max-w-xl text-right text-xs text-black/55">{t('purchases.returnFullInvoiceHint')}</p>
                  </div>
                ) : null}
                <DocumentCurrencyFields state={ret} setState={setRet} currencies={currencyList} baseCurrency={baseCurrency} />
                {returnLinesEditor}
                <FormSection title={t('purchases.returnFees')}>
                  <p className="text-xs text-black/55">{t('purchases.returnFeesHint')}</p>
                  <div className="form-grid-4">
                    <Field label={t('purchases.shippingFees')}>
                      <NumericInput value={ret.customs_amount} onChange={(v) => setRet((prev) => ({ ...prev, customs_amount: v }))} />
                    </Field>
                    <Field label={t('purchases.transportFees')}>
                      <NumericInput value={ret.transport_fees} onChange={(v) => setRet((prev) => ({ ...prev, transport_fees: v }))} />
                    </Field>
                    <Field label={t('purchases.fines')}>
                      <NumericInput value={ret.fines_amount} onChange={(v) => setRet((prev) => ({ ...prev, fines_amount: v }))} />
                    </Field>
                    <Field label={t('purchases.otherFees')}>
                      <NumericInput value={ret.other_fees} onChange={(v) => setRet((prev) => ({ ...prev, other_fees: v }))} />
                    </Field>
                  </div>
                </FormSection>
                <Field label={t('common.notes')}>
                  <textarea
                    className={inputClass}
                    rows={2}
                    value={ret.notes}
                    onChange={(e) => setRet({ ...ret, notes: e.target.value })}
                    placeholder={t('purchases.returnNotesPlaceholder')}
                  />
                </Field>
              </FormStack>
            )}
            {tab === 'payments' && (
              <FormStack>
                <p className="text-xs leading-relaxed text-black/55">{t('common.supplierPaymentHint')}</p>
                <div className="form-grid-3">
                  <Field label={t('common.paymentDate')} hint={t('common.manualDateHint')}>
                    <input
                      type="date"
                      className={inputClass}
                      value={pay.payment_date}
                      onChange={(e) => setPay({ ...pay, payment_date: e.target.value })}
                      required
                    />
                  </Field>
                  {supplierFields(pay, setPay, false)}
                  <Field label={t('common.invoice')}>
                    <select className={inputClass} value={pay.purchase_invoice_id} onChange={(e) => { const id = e.target.value; setPay({ ...pay, purchase_invoice_id: id }); applyInvoiceCurrency(id, setPay) }}>
                      <option value="">—</option>
                      {(invoices.data || []).map((i: { id: number; invoice_number: string }) => <option key={i.id} value={i.id}>{i.invoice_number}</option>)}
                    </select>
                  </Field>
                  <Field label={t('common.cashBox')}>
                    <select className={inputClass} value={pay.cash_box_id} onChange={(e) => setPay({ ...pay, cash_box_id: e.target.value })}>
                      <option value="">—</option>
                      {(cashBoxes.data || []).filter((c) => !pay.currency || (c.currency || 'USD').toUpperCase() === (pay.currency || 'USD').toUpperCase()).map((c: { id: number; name: string; currency?: string; is_default?: boolean }) => (
                        <option key={c.id} value={c.id}>{c.name}{c.currency ? ` (${c.currency})` : ''}{c.is_default ? ` — ${t('common.mainCashBox')}` : ''}</option>
                      ))}
                    </select>
                  </Field>
                </div>
                <PaymentCurrencyFields state={pay} setState={setPay} currencies={currencyList} baseCurrency={baseCurrency} />
                <Field label={t('common.notes')}>
                  <textarea
                    className={inputClass}
                    rows={2}
                    value={pay.notes}
                    onChange={(e) => setPay({ ...pay, notes: e.target.value })}
                    placeholder={t('purchases.paymentNotesPlaceholder')}
                  />
                </Field>
              </FormStack>
            )}
          </form>
        )}
      </Modal>
    </div>
  )
}
