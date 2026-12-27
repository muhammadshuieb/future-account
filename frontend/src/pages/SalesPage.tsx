import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Printer } from 'lucide-react'
import api from '@/lib/api'
import { formatInvoiceDateTime, todayYmd } from '@/lib/dates'
import { openPrintPopup } from '@/lib/printPopup'
import { documentStatusLabel } from '@/lib/statusLabels'
import { useQueryTab } from '@/lib/useQueryTab'
import BarcodeScanInput from '@/components/BarcodeScanInput'
import { DocumentCurrencyFields, PaymentCurrencyFields, type CurrencyOption } from '@/components/CurrencyFields'
import { defaultCashBoxId, paymentTypeLabel } from '@/components/PaymentTypeFields'
import MultiCurrencyPaymentFields, {
  splitInDocumentCurrency,
  type PaymentSplitDraft,
} from '@/components/MultiCurrencyPaymentFields'
import AttachmentPanel, { AttachmentIcon, PendingAttachmentField, uploadAttachment } from '@/components/AttachmentPanel'
import WhatsAppSendButton from '@/components/WhatsAppSendButton'
import ExcelExportButton from '@/components/ExcelExportButton'
import PdfExportButton from '@/components/PdfExportButton'
import PurchaseInvoiceExcelImportButtons, { type PurchaseInvoiceLinesPreview } from '@/components/PurchaseInvoiceExcelImportButtons'
import ProductVariantSelect from '@/components/ProductVariantSelect'
import PrintInvoiceLineFields, { type PrintInvoiceLineDraft } from '@/components/PrintInvoiceLineFields'
import { excelModuleForSalesTab } from '@/lib/excelExport'
import { buildDocumentBaseName, buildDocumentFileName } from '@/lib/documentFileName'
import { invoiceMessageDetails } from '@/lib/whatsappDraft'
import { Button, EmptyState, Field, FormSection, FormStack, ListSearchInput, Modal, Msg, NumericInput, PageHeader, Panel, TableActions, Tabs, formatMoney, formatQuantity, inputClass, unitPriceInputValue, useFormMessage } from '@/components/ui'
import { useListSearch } from '@/lib/useListSearch'
import { MatchedLinesBadge, productMatchesSearchTerm, type MatchedProductLine } from '@/lib/matchedLines'
import { useAuth } from '@/context/AuthContext'
import { formatProductUnit, unitFromProduct } from '@/lib/productUnit'
import { describeMatches, matchScannedProduct } from '@/lib/productScanMatch'
import { useScrollToLastLine } from '@/lib/useScrollToLastLine'

const SALES_TABS = ['quotes', 'orders', 'invoices', 'returns', 'receipts'] as const

type ProductRow = { id: number; name: string; sku?: string; barcode?: string; brand?: string; model?: string; sale_price: number; track_batch?: boolean; track_serial?: boolean; unit?: { name?: string; symbol?: string } }

type StockLocation = { warehouse_id: number; warehouse_name: string; batch_no: string; quantity: number }

type StockInfo = {
  available_qty: number
  on_hand_qty?: number
  allow_negative_stock?: boolean
  warehouse_id: number
  warehouse_name?: string
  breakdown: StockLocation[]
  track_batch?: boolean
}

type InvoiceLineDraft = {
  product_id: string
  quantity: string
  unit_price: string
  batch_no: string
  serial_no: string
  unmatched_label?: string
  import_notes?: string
}

type QuoteLineDraft = PrintInvoiceLineDraft

function emptyInvoiceLine(): InvoiceLineDraft {
  return { product_id: '', quantity: '1', unit_price: '', batch_no: '', serial_no: '' }
}

function emptyQuoteLine(): QuoteLineDraft {
  return { product_id: '', product_name: '', brand: '', model: '', quantity: '1', unit_price: '' }
}

function linePayload(productId: string, qty: string, price: string, _batch: string, serial: string, taxRate: number) {
  return {
    product_id: Number(productId),
    quantity: Number(qty),
    // Keep explicit 0; only omit when the field is blank (backend falls back to sale_price).
    unit_price: price !== '' ? Number(price) : undefined,
    tax_rate: taxRate,
    serial_no: serial || undefined,
  }
}

function quoteLinePayload(line: QuoteLineDraft, taxRate: number) {
  return {
    product_id: line.product_id ? Number(line.product_id) : undefined,
    product_name: line.product_name.trim(),
    brand: line.brand.trim() || undefined,
    model: line.model.trim() || undefined,
    quantity: Number(line.quantity),
    unit_price: line.unit_price !== '' ? Number(line.unit_price) : undefined,
    tax_rate: taxRate,
  }
}

async function fetchStockInfo(productId: string, warehouseId: string, batchNo?: string): Promise<StockInfo | null> {
  if (!productId || !warehouseId) return null
  try {
    const params: Record<string, string> = { warehouse_id: warehouseId }
    if (batchNo) params.batch_no = batchNo
    const res = await api.get(`/products/${productId}/stock`, { params })
    return res.data.data as StockInfo
  } catch {
    return null
  }
}

export default function SalesPage() {
  const { t } = useTranslation()
  const { hasPermission } = useAuth()
  const canManageSales = hasPermission('sales.manage')
  const canViewSales = canManageSales || hasPermission('sales.view')
  const canEditInvoices = hasPermission('sales.invoices.edit')
  const canEditOrders = canManageSales || hasPermission('sales.orders.edit')
  const ordersOnly = canEditOrders && !canViewSales
  const canEditOrderStatus = (status: string) => status !== 'converted' && status !== 'cancelled'
  const [tab, setTab] = useQueryTab(SALES_TABS, ordersOnly ? 'orders' : 'invoices')
  const canCreateCurrentTab = tab !== 'orders' || canEditOrders
  const qc = useQueryClient()
  const msg = useFormMessage()
  const search = useListSearch()
  const [unsettledOnly, setUnsettledOnly] = useState(false)
  const [modal, setModal] = useState<'create' | 'view' | 'edit' | 'collect' | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [selectedRow, setSelectedRow] = useState<Record<string, unknown> | null>(null)
  const [collectForm, setCollectForm] = useState({
    receipt_date: todayYmd(),
    notes: '',
    payments: [] as PaymentSplitDraft[],
  })

  useEffect(() => {
    if (ordersOnly && tab !== 'orders') setTab('orders')
  }, [ordersOnly, tab, setTab])

  const invoiceListParams = {
    ...search.params,
    ...(unsettledOnly ? { unsettled: 1, sort: 'remaining_desc' } : {}),
  }

  const quotes = useQuery({
    queryKey: ['sales-quotes', search.debouncedQ],
    queryFn: async () => (await api.get('/sales-quotes', { params: search.params })).data.data,
    enabled: canViewSales && tab === 'quotes',
  })
  const orders = useQuery({
    queryKey: ['sales-orders', search.debouncedQ],
    queryFn: async () => (await api.get('/sales-orders', { params: search.params })).data.data,
    enabled: (canViewSales || canEditOrders) && tab === 'orders',
  })
  const invoices = useQuery({
    queryKey: ['sales-invoices', search.debouncedQ, unsettledOnly],
    queryFn: async () => (await api.get('/sales-invoices', { params: invoiceListParams })).data.data,
    enabled: canViewSales && (tab === 'invoices' || !!search.debouncedQ),
  })
  const returns = useQuery({
    queryKey: ['sales-returns', search.debouncedQ],
    queryFn: async () => (await api.get('/sales-returns', { params: search.params })).data.data,
    // Fetch on returns tab, and also while searching so matches appear under invoices.
    enabled: canViewSales && (tab === 'returns' || !!search.debouncedQ),
  })
  const receipts = useQuery({
    queryKey: ['receipts', search.debouncedQ],
    queryFn: async () => (await api.get('/receipts', { params: search.params })).data.data,
    enabled: canViewSales && tab === 'receipts',
  })
  const customers = useQuery({
    queryKey: ['customers'],
    queryFn: async () => (await api.get('/customers')).data.data,
    enabled: canViewSales || canEditOrders,
  })
  const products = useQuery({
    queryKey: ['products'],
    queryFn: async () => (await api.get('/products')).data.data as ProductRow[],
    enabled: canViewSales || canEditOrders,
  })
  const warehouses = useQuery({
    queryKey: ['warehouses'],
    queryFn: async () => (await api.get('/warehouses')).data.data as { id: number; name: string; branch_id?: number | null }[],
    enabled: canViewSales || canEditOrders,
  })
  const branches = useQuery({
    queryKey: ['branches'],
    queryFn: async () => (await api.get('/branches')).data.data as { id: number; name: string; code?: string; is_main?: boolean; is_active?: boolean }[],
    enabled: canViewSales || canEditOrders,
  })
  const activeBranches = (branches.data || []).filter((b) => b.is_active !== false)
  const settings = useQuery({ queryKey: ['settings'], queryFn: async () => (await api.get('/settings')).data.data as { key: string; value: string }[] })
  const defaultWarehouseId = settings.data?.find((s) => s.key === 'default_warehouse_id')?.value || ''
  const defaultBranchId = settings.data?.find((s) => s.key === 'default_branch_id')?.value
    || String(activeBranches.find((b) => b.is_main)?.id || activeBranches[0]?.id || '')
  const taxEnabled = !['0', 'false', 'no', 'off'].includes(String(settings.data?.find((s) => s.key === 'tax_enabled')?.value ?? '0').toLowerCase())
  const defaultTaxRate = taxEnabled ? Number(settings.data?.find((s) => s.key === 'tax_rate')?.value ?? 15) || 0 : 0
  const allowNegativeStock = !['0', 'false', 'no', 'off'].includes(
    String(settings.data?.find((s) => s.key === 'allow_negative_stock')?.value ?? '0').toLowerCase(),
  )
  const cashBoxes = useQuery({
    queryKey: ['cash-boxes'],
    queryFn: async () => (await api.get('/cash-boxes')).data.data as { id: number; name: string; currency?: string; is_default?: boolean; code?: string }[],
    enabled: (canViewSales || canEditOrders) && (tab === 'receipts' || tab === 'invoices' || tab === 'orders'),
  })
  const [pendingAttachment, setPendingAttachment] = useState<File | null>(null)
  const currencies = useQuery({
    queryKey: ['currencies'],
    queryFn: async () => (await api.get('/currencies')).data.data as { base_currency: string; currencies: CurrencyOption[] },
  })
  const currencyList = currencies.data?.currencies || []
  const baseCurrency = currencies.data?.base_currency || 'USD'

  const [quote, setQuote] = useState({
    quote_date: todayYmd(),
    valid_until: '',
    customer_id: '',
    warehouse_id: '',
    currency: 'USD',
    exchange_rate: '1',
    lines: [emptyQuoteLine()] as QuoteLineDraft[],
  })
  const [order, setOrder] = useState({
    order_date: todayYmd(),
    customer_id: '',
    warehouse_id: '',
    branch_id: '',
    payment_type: 'credit',
    paid_amount: '',
    cash_box_id: '',
    payments: [] as PaymentSplitDraft[],
    discount_amount: '',
    notes: '',
    currency: 'USD',
    exchange_rate: '1',
    lines: [emptyInvoiceLine()] as InvoiceLineDraft[],
  })
  const [catalogExtra, setCatalogExtra] = useState<ProductRow[]>([])
  const [importNotice, setImportNotice] = useState<{
    imported: number
    unmatched: number
    errors: { row: number; message: string }[]
  } | null>(null)
  const productCatalog = useMemo(() => {
    const base = products.data || []
    if (!catalogExtra.length) return base
    const map = new Map(base.map((p) => [p.id, p]))
    for (const p of catalogExtra) map.set(p.id, { ...map.get(p.id), ...p, sale_price: p.sale_price ?? map.get(p.id)?.sale_price ?? 0 })
    return [...map.values()]
  }, [products.data, catalogExtra])
  const [inv, setInv] = useState({
    invoice_date: todayYmd(),
    status: 'posted',
    payment_type: 'credit',
    paid_amount: '',
    cash_box_id: '',
    payments: [] as PaymentSplitDraft[],
    discount_amount: '',
    notes: '',
    customer_id: '',
    warehouse_id: '',
    branch_id: '',
    currency: 'USD',
    exchange_rate: '1',
    lines: [emptyInvoiceLine()] as InvoiceLineDraft[],
  })
  const [ret, setRet] = useState({
    return_date: todayYmd(),
    customer_id: '',
    warehouse_id: '',
    sales_invoice_id: '',
    currency: 'USD',
    exchange_rate: '1',
    notes: '',
    status: 'posted',
    lines: [emptyInvoiceLine()] as InvoiceLineDraft[],
  })
  const retLinesScroll = useScrollToLastLine(ret.lines.length)
  const [rc, setRc] = useState({
    receipt_date: todayYmd(),
    customer_id: '',
    sales_invoice_id: '',
    cash_box_id: '',
    amount: '',
    base_amount: '',
    currency: 'USD',
    exchange_rate: '1',
    method: 'cash',
    status: 'posted',
    notes: '',
  })

  useEffect(() => {
    const boxes = cashBoxes.data || []
    if (boxes.length === 0) return
    const cur = (rc.currency || baseCurrency).toUpperCase()
    const matched = boxes.filter((c) => (c.currency || 'USD').toUpperCase() === cur)
    const selectedOk = rc.cash_box_id && matched.some((c) => String(c.id) === String(rc.cash_box_id))
    if (selectedOk) return
    const id = defaultCashBoxId(matched, cur)
    if (id !== rc.cash_box_id) setRc((prev) => ({ ...prev, cash_box_id: id }))
  }, [cashBoxes.data, rc.cash_box_id, rc.currency, baseCurrency])
  const skipStockAutofill = useRef(false)
  const invLinesScroll = useScrollToLastLine(inv.lines.length)
  const quoteLinesScroll = useScrollToLastLine(quote.lines.length)

  const invHasSerialProduct = inv.lines.some((line) =>
    productCatalog.find((p) => String(p.id) === line.product_id)?.track_serial,
  )
  const orderLinesScroll = useScrollToLastLine(order.lines.length)

  const applyStockToInvoiceLine = useCallback(async (index: number, productId: string, warehouseId: string) => {
    const info = await fetchStockInfo(productId, warehouseId)
    if (info === null) return
    const canOversell = allowNegativeStock || !!info.allow_negative_stock
    if (canOversell && info.available_qty <= 0) return
    setInv((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, quantity: String(info.available_qty) } : line)),
    }))
  }, [allowNegativeStock])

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

  const removeInvLine = (index: number) => {
    setInv((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const updateOrderLine = (index: number, patch: Partial<InvoiceLineDraft>) => {
    setOrder((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }))
  }

  const addOrderLine = () => {
    orderLinesScroll.markPending()
    setOrder((prev) => ({ ...prev, lines: [...prev.lines, emptyInvoiceLine()] }))
  }

  const removeOrderLine = (index: number) => {
    setOrder((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const applyStockToOrderLine = useCallback(async (index: number, productId: string, warehouseId: string) => {
    const info = await fetchStockInfo(productId, warehouseId)
    if (info === null) return
    const canOversell = allowNegativeStock || !!info.allow_negative_stock
    if (canOversell && info.available_qty <= 0) return
    setOrder((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, quantity: String(info.available_qty) } : line)),
    }))
  }, [allowNegativeStock])

  function mapImportedSalesLines(result: PurchaseInvoiceLinesPreview): InvoiceLineDraft[] {
    const extras: ProductRow[] = []
    const newLines = result.lines.map((line) => {
      if (line.product_id) {
        extras.push({
          id: line.product_id,
          name: line.product_name || line.sku || '',
          brand: line.brand || undefined,
          model: line.model || undefined,
          sale_price: Number(line.unit_price) || 0,
          sku: line.sku || undefined,
        })
      }
      const labelParts = [line.product_code, line.product_name, line.brand, line.model].filter(Boolean)
      return {
        product_id: line.product_id ? String(line.product_id) : '',
        quantity: line.quantity != null ? String(line.quantity) : '1',
        unit_price: line.unit_price != null ? unitPriceInputValue(line.unit_price) : '',
        batch_no: '',
        serial_no: '',
        unmatched_label: line.matched ? undefined : (labelParts.join(' / ') || t('sales.importUnknownProduct')),
        import_notes: line.notes || line.warning || undefined,
      }
    })
    if (extras.length) {
      setCatalogExtra((prev) => {
        const map = new Map(prev.map((p) => [p.id, p]))
        for (const p of extras) map.set(p.id, { ...map.get(p.id), ...p })
        return [...map.values()]
      })
    }
    return newLines
  }

  function applyImportedInvoiceLines(result: PurchaseInvoiceLinesPreview) {
    const newLines = mapImportedSalesLines(result)
    setInv((prev) => {
      const keep = prev.lines.filter((l) => l.product_id || l.unmatched_label)
      return { ...prev, lines: keep.length ? [...keep, ...newLines] : (newLines.length ? newLines : [emptyInvoiceLine()]) }
    })
    setImportNotice({ imported: result.imported, unmatched: result.unmatched, errors: result.errors || [] })
  }

  function applyImportedOrderLines(result: PurchaseInvoiceLinesPreview) {
    const newLines = mapImportedSalesLines(result)
    setOrder((prev) => {
      const keep = prev.lines.filter((l) => l.product_id || l.unmatched_label)
      return { ...prev, lines: keep.length ? [...keep, ...newLines] : (newLines.length ? newLines : [emptyInvoiceLine()]) }
    })
    setImportNotice({ imported: result.imported, unmatched: result.unmatched, errors: result.errors || [] })
  }

  const updateRetLine = (index: number, patch: Partial<InvoiceLineDraft>) => {
    setRet((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }))
  }

  const addRetLine = () => {
    retLinesScroll.markPending()
    setRet((prev) => ({ ...prev, lines: [...prev.lines, emptyInvoiceLine()] }))
  }

  const removeRetLine = (index: number) => {
    setRet((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const updateQuoteLine = (index: number, patch: Partial<QuoteLineDraft>) => {
    setQuote((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }))
  }

  const addQuoteLine = () => {
    quoteLinesScroll.markPending()
    setQuote((prev) => ({ ...prev, lines: [...prev.lines, emptyQuoteLine()] }))
  }

  const removeQuoteLine = (index: number) => {
    setQuote((prev) => ({
      ...prev,
      lines: prev.lines.length <= 1 ? prev.lines : prev.lines.filter((_, i) => i !== index),
    }))
  }

  const applyStockToQuoteLine = useCallback(async (index: number, productId: string, warehouseId: string) => {
    const info = await fetchStockInfo(productId, warehouseId)
    if (info === null) return
    const canOversell = allowNegativeStock || !!info.allow_negative_stock
    if (canOversell && info.available_qty <= 0) return
    setQuote((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, quantity: String(info.available_qty) } : line)),
    }))
  }, [allowNegativeStock])

  async function handleBarcodeScan(code: string, target: 'inv' | 'order' | 'quote' | 'ret' = 'inv') {
    try {
      const res = await api.get(`/products?barcode=${encodeURIComponent(code)}`)
      const rows = res.data.data as ProductRow[]
      const { product: found, ambiguous } = matchScannedProduct(rows, code)
      if (!found) {
        msg.setError(ambiguous.length
          ? t('sales.barcodeMultiple', { count: ambiguous.length, matches: describeMatches(ambiguous) })
          : t('sales.barcodeNotFound'))
        return
      }
      const patch = { product_id: String(found.id), unit_price: String(found.sale_price) }
      const quotePatch: Partial<QuoteLineDraft> = {
        product_id: String(found.id),
        product_name: found.name || '',
        brand: found.brand || '',
        model: found.model || '',
        unit_price: String(found.sale_price),
      }
      if (target === 'inv') {
        setInv((prev) => {
          const emptyIdx = prev.lines.findIndex((l) => !l.product_id)
          if (emptyIdx < 0) invLinesScroll.markPending()
          const lines = emptyIdx >= 0
            ? prev.lines.map((line, i) => (i === emptyIdx ? { ...line, ...patch } : line))
            : [...prev.lines, { ...emptyInvoiceLine(), ...patch }]
          const targetIdx = emptyIdx >= 0 ? emptyIdx : lines.length - 1
          if (prev.warehouse_id && !skipStockAutofill.current) {
            void applyStockToInvoiceLine(targetIdx, String(found.id), prev.warehouse_id)
          }
          return { ...prev, lines }
        })
      } else if (target === 'ret') {
        setRet((prev) => {
          const emptyIdx = prev.lines.findIndex((l) => !l.product_id)
          if (emptyIdx < 0) retLinesScroll.markPending()
          const lines = emptyIdx >= 0
            ? prev.lines.map((line, i) => (i === emptyIdx ? { ...line, ...patch } : line))
            : [...prev.lines, { ...emptyInvoiceLine(), ...patch }]
          return { ...prev, lines }
        })
      } else if (target === 'order') {
        setOrder((prev) => {
          const emptyIdx = prev.lines.findIndex((l) => !l.product_id)
          if (emptyIdx < 0) orderLinesScroll.markPending()
          const lines = emptyIdx >= 0
            ? prev.lines.map((line, i) => (i === emptyIdx ? { ...line, ...patch } : line))
            : [...prev.lines, { ...emptyInvoiceLine(), ...patch }]
          const targetIdx = emptyIdx >= 0 ? emptyIdx : lines.length - 1
          if (prev.warehouse_id && !skipStockAutofill.current) {
            void applyStockToOrderLine(targetIdx, String(found.id), prev.warehouse_id)
          }
          return { ...prev, lines }
        })
      } else {
        setQuote((prev) => {
          const emptyIdx = prev.lines.findIndex((l) => !l.product_id && !l.product_name.trim())
          if (emptyIdx < 0) quoteLinesScroll.markPending()
          const lines = emptyIdx >= 0
            ? prev.lines.map((line, i) => (i === emptyIdx ? { ...line, ...quotePatch } : line))
            : [...prev.lines, { ...emptyQuoteLine(), ...quotePatch }]
          const targetIdx = emptyIdx >= 0 ? emptyIdx : lines.length - 1
          if (prev.warehouse_id && !skipStockAutofill.current) {
            void applyStockToQuoteLine(targetIdx, String(found.id), prev.warehouse_id)
          }
          return { ...prev, lines }
        })
      }
      msg.setMessage(t('sales.barcodeFound', { name: found.name }))
    } catch {
      msg.setError(t('sales.barcodeSearchFailed'))
    }
  }

  const invalidateSales = () => {
    for (const key of ['sales-quotes', 'sales-orders', 'sales-invoices', 'sales-returns', 'receipts', 'stock-levels', 'cash-boxes', 'customers'] as const) {
      void qc.invalidateQueries({ queryKey: [key] })
    }
  }
  const closeModal = () => {
    setImportNotice(null)
    setModal(null)
    setSelectedId(null)
    setSelectedRow(null)
    setPendingAttachment(null)
    setCollectForm({ receipt_date: todayYmd(), notes: '', payments: [] })
  }

  const invoiceRemaining = (invRow: { total?: number; paid_amount?: number }) =>
    Math.max(0, Math.round((Number(invRow.total || 0) - Number(invRow.paid_amount || 0)) * 100) / 100)

  const canCollectInvoice = (invRow: { status?: string; total?: number; paid_amount?: number }) =>
    invRow.status === 'posted' && invoiceRemaining(invRow) > 0

  const openCollect = (invRow: {
    id: number
    total?: number
    paid_amount?: number
    status?: string
    invoice_number?: string
    currency?: string
    exchange_rate?: number | string
    customer?: { name?: string; phone?: string }
    cash_box_id?: number | null
  }) => {
    if (!canCollectInvoice(invRow)) return
    const boxes = cashBoxes.data || []
    const cur = (invRow.currency || baseCurrency || 'USD').toUpperCase()
    const remaining = invoiceRemaining(invRow)
    const matched = boxes.filter((c) => (c.currency || 'USD').toUpperCase() === cur)
    const invoiceBoxOk = invRow.cash_box_id
      && matched.some((c) => Number(c.id) === Number(invRow.cash_box_id))
    const defaultBox = invoiceBoxOk
      ? String(invRow.cash_box_id)
      : defaultCashBoxId(matched, cur)
    const rate = cur === (baseCurrency || 'USD').toUpperCase()
      ? '1'
      : String(invRow.exchange_rate && Number(invRow.exchange_rate) > 0 ? invRow.exchange_rate : '')
    const baseAmt = cur === (baseCurrency || 'USD').toUpperCase()
      ? remaining
      : (Number(rate) > 0 ? Math.round(remaining * Number(rate) * 100) / 100 : 0)
    setSelectedId(invRow.id)
    setSelectedRow(invRow as unknown as Record<string, unknown>)
    setCollectForm({
      receipt_date: todayYmd(),
      notes: '',
      payments: [{
        amount: String(remaining),
        base_amount: baseAmt > 0 ? String(baseAmt) : '',
        currency: cur,
        exchange_rate: rate,
        cash_box_id: defaultBox,
      }],
    })
    setModal('collect')
  }

  const salesDeletePath = (rowTab: string, id: number) => {
    if (rowTab === 'quotes') return `/sales-quotes/${id}`
    if (rowTab === 'orders') return `/sales-orders/${id}`
    if (rowTab === 'invoices') return `/sales-invoices/${id}`
    if (rowTab === 'returns') return `/sales-returns/${id}`
    return `/receipts/${id}`
  }

  const canDeleteSales = (rowTab: string, status: string) => {
    if (rowTab === 'quotes') return status !== 'converted'
    if (rowTab === 'orders') return status === 'draft'
    return status === 'draft'
  }

  const deleteDoc = useMutation({
    mutationFn: ({ path }: { path: string }) => api.delete(path),
    onSuccess: () => {
      msg.setMessage(t('common.deleted'))
      invalidateSales()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const askDelete = (rowTab: string, id: number, status: string) => {
    if (!canDeleteSales(rowTab, status)) return
    if (!window.confirm(t('common.confirmDelete'))) return
    deleteDoc.mutate({ path: salesDeletePath(rowTab, id) })
  }
  const openCreate = () => {
    setSelectedId(null)
    setSelectedRow(null)
    skipStockAutofill.current = false
    setInv({
      invoice_date: todayYmd(),
      status: 'posted',
      payment_type: 'credit',
      paid_amount: '',
      cash_box_id: '',
      payments: [],
      discount_amount: '',
      notes: '',
      customer_id: '',
      warehouse_id: defaultWarehouseId || '',
      branch_id: defaultBranchId || '',
      currency: 'USD',
      exchange_rate: '1',
      lines: [emptyInvoiceLine()],
    })
    setCatalogExtra([])
    setImportNotice(null)
    setOrder({
      order_date: todayYmd(),
      customer_id: '',
      warehouse_id: defaultWarehouseId || '',
      branch_id: defaultBranchId || '',
      payment_type: 'credit',
      paid_amount: '',
      cash_box_id: '',
      payments: [],
      discount_amount: '',
      notes: '',
      currency: baseCurrency || 'USD',
      exchange_rate: '1',
      lines: [emptyInvoiceLine()],
    })
    if (defaultWarehouseId) {
      setQuote((prev) => (prev.warehouse_id ? prev : { ...prev, warehouse_id: defaultWarehouseId }))
    }
    setQuote((prev) => ({
      ...prev,
      quote_date: todayYmd(),
      valid_until: '',
      customer_id: '',
      currency: baseCurrency || 'USD',
      exchange_rate: '1',
      lines: [emptyQuoteLine()],
    }))
    setRet({
      return_date: todayYmd(),
      customer_id: '',
      warehouse_id: defaultWarehouseId || '',
      sales_invoice_id: '',
      currency: baseCurrency || 'USD',
      exchange_rate: '1',
      notes: '',
      status: 'posted',
      lines: [emptyInvoiceLine()],
    })
    setRc({
      receipt_date: todayYmd(),
      customer_id: '',
      sales_invoice_id: '',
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
    setSelectedId(row.id)
    setSelectedRow(row)
    setModal(editable ? 'edit' : 'view')
  }
  const printInvoice = (id: number) => openPrintPopup(`/print/sales-invoices/${id}`)
  const printOrder = (id: number) => openPrintPopup(`/print/sales-orders/${id}`)
  const orderCustomerName = (row?: { customer?: { name?: string } } | null) =>
    (detail.data as { customer?: { name?: string } } | undefined)?.customer?.name
    || row?.customer?.name
  const orderCustomerPhone = (row?: { customer?: { phone?: string } } | null) =>
    (detail.data as { customer?: { phone?: string } } | undefined)?.customer?.phone
    || row?.customer?.phone

  const saveQuote = useMutation({
    mutationFn: () => {
      const filledLines = quote.lines.filter((l) => l.product_name.trim())
      if (filledLines.length === 0) {
        throw { response: { data: { message: t('common.linesRequired') } } }
      }
      return api.post('/sales-quotes', {
        quote_date: quote.quote_date,
        valid_until: quote.valid_until || undefined,
        customer_id: quote.customer_id ? Number(quote.customer_id) : null,
        warehouse_id: Number(quote.warehouse_id) || undefined,
        currency: quote.currency,
        exchange_rate: quote.exchange_rate ? Number(quote.exchange_rate) : undefined,
        lines: filledLines.map((l) => quoteLinePayload(l, defaultTaxRate)),
      })
    },
    onSuccess: () => { msg.setMessage(t('sales.quoteSaved')); invalidateSales(); closeModal() },
    onError: msg.fromErr,
  })

  const orderPayload = () => {
    if (order.lines.some((l) => l.unmatched_label && !l.product_id)) {
      throw { response: { data: { message: t('sales.importBlockedUnmatched') } } }
    }
    const filledLines = order.lines.filter((l) => l.product_id)
    if (filledLines.length === 0) {
      throw { response: { data: { message: t('common.linesRequired') } } }
    }
    const discountAmt = Math.max(0, Number(order.discount_amount) || 0)
    const paymentLines = (order.payment_type === 'cash' || order.payment_type === 'partial')
      ? order.payments
        .filter((p) => Number(p.amount) > 0)
        .map((p) => ({
          amount: Number(p.amount),
          currency: p.currency,
          exchange_rate: p.exchange_rate ? Number(p.exchange_rate) : undefined,
          base_amount: p.base_amount ? Number(p.base_amount) : undefined,
          cash_box_id: p.cash_box_id ? Number(p.cash_box_id) : undefined,
        }))
      : []
    const usePayments = paymentLines.length > 0
    return {
      order_date: order.order_date,
      customer_id: Number(order.customer_id),
      warehouse_id: Number(order.warehouse_id) || undefined,
      branch_id: order.branch_id ? Number(order.branch_id) : null,
      cash_box_id: order.cash_box_id ? Number(order.cash_box_id) : (paymentLines[0]?.cash_box_id ?? null),
      currency: order.currency,
      exchange_rate: order.exchange_rate ? Number(order.exchange_rate) : undefined,
      payment_type: order.payment_type || 'credit',
      paid_amount: !usePayments && order.payment_type === 'partial' ? Number(order.paid_amount) : undefined,
      payments: usePayments ? paymentLines : undefined,
      discount_amount: discountAmt > 0 ? discountAmt : 0,
      notes: order.notes || null,
      lines: filledLines.map((l) => linePayload(l.product_id, l.quantity, l.unit_price, l.batch_no, l.serial_no, defaultTaxRate)),
    }
  }

  const saveOrder = useMutation({
    mutationFn: async () => {
      const res = await api.post('/sales-orders', orderPayload())
      const id = res.data?.data?.id as number | undefined
      if (id && pendingAttachment) await uploadAttachment('sales_order', id, pendingAttachment)
      return res
    },
    onSuccess: () => {
      msg.setMessage(t('sales.orderSaved'))
      setPendingAttachment(null)
      invalidateSales()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const updateOrder = useMutation({
    mutationFn: async (id: number) => {
      const res = await api.put(`/sales-orders/${id}`, orderPayload())
      if (pendingAttachment) await uploadAttachment('sales_order', id, pendingAttachment)
      return res
    },
    onSuccess: () => {
      msg.setMessage(t('sales.orderUpdated'))
      setPendingAttachment(null)
      invalidateSales()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const saveInv = useMutation({
    mutationFn: async () => {
      if (inv.lines.some((l) => l.unmatched_label && !l.product_id)) {
        throw { response: { data: { message: t('sales.importBlockedUnmatched') } } }
      }
      const filledLines = inv.lines.filter((l) => l.product_id)
      if (filledLines.length === 0) {
        throw { response: { data: { message: t('common.linesRequired') } } }
      }
      const lineSub = filledLines.reduce(
        (sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0),
        0,
      )
      const discountAmt = Math.max(0, Number(inv.discount_amount) || 0)
      const taxAmt = taxEnabled ? round2(lineSub * defaultTaxRate / 100) : 0
      const estTotal = round2(lineSub - discountAmt + taxAmt)
      const paymentLines = (inv.payment_type === 'cash' || inv.payment_type === 'partial')
        ? inv.payments
          .filter((p) => Number(p.amount) > 0)
          .map((p) => ({
            amount: Number(p.amount),
            currency: p.currency,
            exchange_rate: p.exchange_rate ? Number(p.exchange_rate) : undefined,
            base_amount: p.base_amount ? Number(p.base_amount) : undefined,
            cash_box_id: p.cash_box_id ? Number(p.cash_box_id) : undefined,
          }))
        : []
      // Cash with a single same-currency line and empty amount → legacy full-total cash.
      const usePayments = paymentLines.length > 0
      const body = {
        invoice_date: inv.invoice_date,
        customer_id: Number(inv.customer_id),
        warehouse_id: Number(inv.warehouse_id),
        branch_id: inv.branch_id ? Number(inv.branch_id) : null,
        cash_box_id: inv.cash_box_id ? Number(inv.cash_box_id) : (paymentLines[0]?.cash_box_id ?? null),
        currency: inv.currency,
        exchange_rate: inv.exchange_rate ? Number(inv.exchange_rate) : undefined,
        payment_type: inv.payment_type || 'credit',
        paid_amount: !usePayments && inv.payment_type === 'partial' ? Number(inv.paid_amount) : undefined,
        payments: usePayments ? paymentLines : undefined,
        discount_amount: discountAmt > 0 ? discountAmt : 0,
        status: inv.status,
        notes: inv.notes || null,
        lines: filledLines.map((l) => linePayload(l.product_id, l.quantity, l.unit_price, l.batch_no, l.serial_no, defaultTaxRate)),
      }
      const res = modal === 'edit' && selectedId
        ? await api.put(`/sales-invoices/${selectedId}`, body)
        : await api.post('/sales-invoices', body)
      const id = res.data?.data?.id as number | undefined
      if (id && pendingAttachment) await uploadAttachment('sales_invoice', id, pendingAttachment)
      return { res, estTotal }
    },
    onSuccess: () => {
      msg.setMessage(modal === 'edit' ? t('sales.invoiceUpdated') : t('sales.invoicePosted'))
      setPendingAttachment(null)
      invalidateSales()
      closeModal()
    },
    onError: msg.fromErr,
  })

  function round2(n: number) {
    return Math.round(n * 100) / 100
  }

  const orderLineSub = round2(
    order.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0),
  )
  const orderDiscount = Math.max(0, Number(order.discount_amount) || 0)
  const orderTax = taxEnabled ? round2(orderLineSub * defaultTaxRate / 100) : 0
  const orderEstimatedTotal = round2(orderLineSub - orderDiscount + orderTax)
  const invLineSub = round2(
    inv.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0),
  )
  const invDiscount = Math.max(0, Number(inv.discount_amount) || 0)
  const invTax = taxEnabled ? round2(invLineSub * defaultTaxRate / 100) : 0
  const invEstimatedTotal = round2(invLineSub - invDiscount + invTax)

  const saveRet = useMutation({
    mutationFn: () => {
      const filledLines = ret.lines.filter((l) => l.product_id)
      if (filledLines.length === 0) {
        throw { response: { data: { message: t('common.linesRequired') } } }
      }
      return api.post('/sales-returns', {
        return_date: ret.return_date,
        customer_id: Number(ret.customer_id),
        warehouse_id: Number(ret.warehouse_id) || undefined,
        sales_invoice_id: ret.sales_invoice_id ? Number(ret.sales_invoice_id) : null,
        currency: ret.currency,
        exchange_rate: ret.exchange_rate ? Number(ret.exchange_rate) : undefined,
        notes: ret.notes || null,
        status: ret.status,
        lines: filledLines.map((l) => ({
          product_id: Number(l.product_id),
          quantity: Number(l.quantity),
          unit_price: Number(l.unit_price),
          batch_no: l.batch_no || undefined,
          serial_no: l.serial_no || undefined,
        })),
      })
    },
    onSuccess: () => { msg.setMessage(t('sales.returnPosted')); invalidateSales(); closeModal() },
    onError: msg.fromErr,
  })

  async function loadSalesReturnLinesFromInvoice(invoiceId: string) {
    if (!invoiceId) return
    try {
      const res = await api.get(`/sales-invoices/${invoiceId}`)
      const d = res.data.data as {
        customer_id?: number
        customer?: { id?: number }
        warehouse_id?: number
        warehouse?: { id?: number }
        currency?: string
        exchange_rate?: number | string
        lines?: {
          product_id?: number
          product?: { id?: number }
          quantity?: number
          unit_price?: number
          batch_no?: string
          serial_no?: string
        }[]
        items?: {
          product_id?: number
          product?: { id?: number }
          quantity?: number
          unit_price?: number
          batch_no?: string
          serial_no?: string
        }[]
      }
      const items = d.lines || d.items || []
      setRet((prev) => ({
        ...prev,
        customer_id: String(d.customer_id || d.customer?.id || prev.customer_id),
        warehouse_id: String(d.warehouse_id || d.warehouse?.id || prev.warehouse_id),
        currency: d.currency || prev.currency,
        exchange_rate: d.exchange_rate != null && d.exchange_rate !== ''
          ? String(d.exchange_rate)
          : prev.exchange_rate,
        lines: items.length
          ? items.map((line) => ({
              product_id: String(line.product_id || line.product?.id || ''),
              quantity: String(line.quantity || 1),
              unit_price: unitPriceInputValue(line.unit_price),
              batch_no: line.batch_no || '',
              serial_no: line.serial_no || '',
            }))
          : [emptyInvoiceLine()],
      }))
    } catch {
      // Keep manual lines if invoice detail cannot be loaded.
    }
  }

  const retLineSub = round2(
    ret.lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0),
  )

  const convertQuote = useMutation({
    mutationFn: (id: number) => api.post(`/sales-quotes/${id}/convert-to-order`),
    onSuccess: () => { msg.setMessage(t('sales.convertedToOrder')); invalidateSales() },
    onError: msg.fromErr,
  })

  const updateQuote = useMutation({
    mutationFn: (id: number) => {
      const filledLines = quote.lines.filter((l) => l.product_name.trim())
      if (filledLines.length === 0) {
        throw { response: { data: { message: t('common.linesRequired') } } }
      }
      return api.put(`/sales-quotes/${id}`, {
        quote_date: quote.quote_date,
        valid_until: quote.valid_until || undefined,
        customer_id: quote.customer_id ? Number(quote.customer_id) : null,
        warehouse_id: Number(quote.warehouse_id) || undefined,
        currency: quote.currency,
        exchange_rate: quote.exchange_rate ? Number(quote.exchange_rate) : undefined,
        lines: filledLines.map((l) => quoteLinePayload(l, defaultTaxRate)),
      })
    },
    onSuccess: () => { msg.setMessage(t('sales.quoteUpdated')); invalidateSales(); closeModal() },
    onError: msg.fromErr,
  })

  const convertOrder = useMutation({
    mutationFn: (id: number) => api.post(`/sales-orders/${id}/convert-to-invoice`, { status: 'posted' }),
    onSuccess: () => { msg.setMessage(t('sales.convertedToInvoice')); invalidateSales() },
    onError: msg.fromErr,
  })

  const collectRemaining = useMutation({
    mutationFn: () => {
      const payments = collectForm.payments
        .filter((p) => Number(p.amount) > 0)
        .map((p) => ({
          amount: Number(p.amount),
          currency: p.currency,
          exchange_rate: p.exchange_rate ? Number(p.exchange_rate) : undefined,
          base_amount: p.base_amount ? Number(p.base_amount) : undefined,
          cash_box_id: p.cash_box_id ? Number(p.cash_box_id) : undefined,
        }))
      if (payments.length === 0) {
        throw { response: { data: { message: t('common.paidAmount') } } }
      }
      const notes = collectForm.notes.trim() || undefined
      // Single payment → flat fields (keeps older clients/tests happy); multi → payments[].
      if (payments.length === 1) {
        const p = payments[0]
        return api.post(`/sales-invoices/${selectedId}/collect`, {
          receipt_date: collectForm.receipt_date,
          amount: p.amount,
          currency: p.currency,
          exchange_rate: p.exchange_rate,
          base_amount: p.base_amount,
          cash_box_id: p.cash_box_id,
          method: 'cash',
          notes,
        })
      }
      return api.post(`/sales-invoices/${selectedId}/collect`, {
        receipt_date: collectForm.receipt_date,
        method: 'cash',
        notes,
        payments,
      })
    },
    onSuccess: () => {
      msg.setMessage(t('sales.collectSaved'))
      invalidateSales()
      closeModal()
    },
    onError: msg.fromErr,
  })

  const saveRc = useMutation({
    mutationFn: () => api.post('/receipts', {
      receipt_date: rc.receipt_date,
      customer_id: Number(rc.customer_id),
      sales_invoice_id: rc.sales_invoice_id ? Number(rc.sales_invoice_id) : null,
      cash_box_id: rc.cash_box_id ? Number(rc.cash_box_id) : null,
      method: rc.method,
      status: rc.status,
      amount: Number(rc.amount),
      currency: rc.currency,
      exchange_rate: rc.exchange_rate ? Number(rc.exchange_rate) : undefined,
      base_amount: rc.base_amount ? Number(rc.base_amount) : undefined,
      notes: rc.notes.trim() || null,
    }),
    onSuccess: () => {
      msg.setMessage(t('sales.receiptSaved'))
      for (const key of ['receipts', 'sales-invoices', 'cash-boxes', 'customers'] as const) {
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

  const detailPath = tab === 'quotes' ? 'sales-quotes' : tab === 'orders' ? 'sales-orders' : tab === 'invoices' ? 'sales-invoices' : tab === 'returns' ? 'sales-returns' : 'receipts'
  const hasDetailEndpoint = tab !== 'receipts'
  const detail = useQuery({
    queryKey: ['sales-detail', tab, selectedId],
    enabled: !!selectedId && modal !== null && hasDetailEndpoint,
    queryFn: async () => (await api.get(`/${detailPath}/${selectedId}`)).data.data,
  })

  useEffect(() => {
    if (modal !== 'edit' || !detail.data) return
    skipStockAutofill.current = true
    const d = detail.data
    if (tab === 'quotes') {
      const items = (d.items || d.lines || []) as {
        product_id?: number | null
        product_name?: string | null
        brand?: string | null
        model?: string | null
        product?: { id?: number; name?: string; brand?: string; model?: string }
        quantity?: number
        unit_price?: number
      }[]
      setQuote({
        quote_date: String(d.quote_date || '').slice(0, 10),
        valid_until: String(d.valid_until || '').slice(0, 10),
        customer_id: String(d.customer_id || d.customer?.id || ''),
        warehouse_id: String(d.warehouse_id || d.warehouse?.id || ''),
        currency: d.currency || 'USD',
        exchange_rate: String(d.exchange_rate || ''),
        lines: items.length
          ? items.map((line) => ({
              product_id: line.product_id ? String(line.product_id) : '',
              product_name: line.product_name || line.product?.name || '',
              brand: line.brand || line.product?.brand || '',
              model: line.model || line.product?.model || '',
              quantity: String(line.quantity || 1),
              unit_price: unitPriceInputValue(line.unit_price),
            }))
          : [emptyQuoteLine()],
      })
      return
    }
    if (tab === 'orders') {
      const items = (d.items || d.lines || []) as {
        product_id?: number
        product?: { id?: number }
        quantity?: number
        unit_price?: number
        batch_no?: string
        serial_no?: string
      }[]
      const editCur = String(d.currency || baseCurrency || 'USD')
      const editRate = String(d.exchange_rate || '1')
      const splits = Array.isArray(d.payment_splits) ? d.payment_splits as {
        amount?: number
        base_amount?: number
        currency?: string
        exchange_rate?: number
        cash_box_id?: number
      }[] : []
      const paymentDrafts: PaymentSplitDraft[] = splits.length
        ? splits.map((s) => ({
          amount: String(s.amount ?? ''),
          base_amount: String(s.base_amount ?? ''),
          currency: String(s.currency || editCur),
          exchange_rate: String(s.exchange_rate ?? editRate),
          cash_box_id: s.cash_box_id ? String(s.cash_box_id) : '',
        }))
        : (d.payment_type === 'cash' || d.payment_type === 'partial')
          ? [{
            amount: d.payment_type === 'partial' ? String(d.paid_amount ?? '') : '',
            base_amount: '',
            currency: editCur,
            exchange_rate: editRate,
            cash_box_id: d.cash_box_id ? String(d.cash_box_id) : '',
          }]
          : []
      setOrder({
        order_date: String(d.order_date || '').slice(0, 10),
        customer_id: String(d.customer_id || d.customer?.id || ''),
        warehouse_id: String(d.warehouse_id || d.warehouse?.id || ''),
        branch_id: String(d.branch_id || d.branch?.id || ''),
        payment_type: String(d.payment_type || 'credit'),
        paid_amount: d.payment_type === 'partial' ? String(d.paid_amount ?? '') : '',
        cash_box_id: d.cash_box_id ? String(d.cash_box_id) : '',
        payments: paymentDrafts,
        discount_amount: d.discount_amount != null && Number(d.discount_amount) > 0 ? String(d.discount_amount) : '',
        notes: String(d.notes || ''),
        currency: editCur,
        exchange_rate: editRate,
        lines: items.length
          ? items.map((line) => ({
              product_id: String(line.product_id || line.product?.id || ''),
              quantity: String(line.quantity || 1),
              unit_price: unitPriceInputValue(line.unit_price),
              batch_no: line.batch_no || '',
              serial_no: line.serial_no || '',
            }))
          : [emptyInvoiceLine()],
      })
      return
    }
    if (tab === 'invoices') {
      const items = (d.lines || d.items || []) as {
        product_id?: number
        product?: { id?: number }
        quantity?: number
        unit_price?: number
        batch_no?: string
        serial_no?: string
      }[]
      const editCur = String(d.currency || baseCurrency || 'USD')
      const editRate = String(d.exchange_rate || '1')
      const splits = Array.isArray(d.payment_splits) ? d.payment_splits as {
        amount?: number
        base_amount?: number
        currency?: string
        exchange_rate?: number
        cash_box_id?: number
      }[] : []
      const paymentDrafts: PaymentSplitDraft[] = splits.length
        ? splits.map((s) => ({
          amount: String(s.amount ?? ''),
          base_amount: String(s.base_amount ?? ''),
          currency: String(s.currency || editCur),
          exchange_rate: String(s.exchange_rate ?? editRate),
          cash_box_id: s.cash_box_id ? String(s.cash_box_id) : '',
        }))
        : (d.payment_type === 'cash' || d.payment_type === 'partial')
          ? [{
            amount: d.payment_type === 'partial' ? String(d.paid_amount ?? '') : '',
            base_amount: '',
            currency: editCur,
            exchange_rate: editRate,
            cash_box_id: d.cash_box_id ? String(d.cash_box_id) : '',
          }]
          : []
      setInv({
        invoice_date: String(d.invoice_date || '').slice(0, 10),
        status: String(d.status || 'posted'),
        payment_type: String(d.payment_type || 'credit'),
        paid_amount: d.payment_type === 'partial' ? String(d.paid_amount ?? '') : '',
        cash_box_id: d.cash_box_id ? String(d.cash_box_id) : '',
        payments: paymentDrafts,
        discount_amount: d.discount_amount != null && Number(d.discount_amount) > 0 ? String(d.discount_amount) : '',
        notes: String(d.notes || ''),
        customer_id: String(d.customer_id || d.customer?.id || ''),
        warehouse_id: String(d.warehouse_id || d.warehouse?.id || ''),
        branch_id: String(d.branch_id || d.branch?.id || ''),
        currency: editCur,
        exchange_rate: editRate,
        lines: items.length
          ? items.map((line) => ({
              product_id: String(line.product_id || line.product?.id || ''),
              quantity: String(line.quantity || 1),
              unit_price: unitPriceInputValue(line.unit_price),
              batch_no: line.batch_no || '',
              serial_no: line.serial_no || '',
            }))
          : [emptyInvoiceLine()],
      })
    }
  }, [detail.data, modal, tab, baseCurrency])

  const tabs = ordersOnly
    ? [{ id: 'orders', label: t('sales.orders') }]
    : [
        { id: 'quotes', label: t('sales.quotes') },
        { id: 'orders', label: t('sales.orders') },
        { id: 'invoices', label: t('sales.invoices') },
        { id: 'returns', label: t('sales.returns') },
        { id: 'receipts', label: t('sales.receipts') },
      ]

  const salesImportButtons = (kind: 'orders' | 'invoices') => (
    <PurchaseInvoiceExcelImportButtons
      i18nPrefix="sales"
      hintKey="sales.importModelHint"
      templatePath={kind === 'orders' ? '/imports/sales-orders/lines/template' : '/imports/sales-invoices/lines/template'}
      previewPath={kind === 'orders' ? '/imports/sales-orders/lines/preview' : '/imports/sales-invoices/lines/preview'}
      fileName="sales-lines-template.xlsx"
      onImported={(result) => {
        msg.setError('')
        if (kind === 'orders') applyImportedOrderLines(result)
        else applyImportedInvoiceLines(result)
        msg.setMessage(t('sales.importSummary', { imported: result.imported }))
      }}
      onError={(message) => msg.setError(message)}
    />
  )

  const importNoticeBanner = importNotice ? (
    <div className="rounded-lg border border-teal/25 bg-teal/5 px-3 py-2 text-xs text-teal">
      <p>{t('sales.importSummary', { imported: importNotice.imported })}</p>
      {importNotice.unmatched > 0 && (
        <p className="mt-1 text-amber-800">{t('sales.importUnmatchedCount', { count: importNotice.unmatched })}</p>
      )}
      {importNotice.errors.map((err) => (
        <p key={err.row} className="mt-1 text-rose-700">{t('sales.importRowError', { row: err.row, message: err.message })}</p>
      ))}
    </div>
  ) : null

  const invoiceLinesEditor = (
    <FormSection title={t('common.lines')} actions={salesImportButtons('invoices')}>
      <BarcodeScanInput
        label={t('sales.scanBarcode')}
        hint={t('sales.scanBarcodeHint')}
        onScan={(code) => void handleBarcodeScan(code, 'inv')}
        compact
      />
      {importNoticeBanner}
      {inv.lines.map((line, index) => {
        const product = productCatalog.find((p) => String(p.id) === line.product_id)
        const lineTotal = round2((Number(line.quantity) || 0) * (Number(line.unit_price) || 0))
        const unmatched = Boolean(line.unmatched_label && !line.product_id)
        return (
          <div
            key={index}
            className={`form-line-card ${unmatched ? 'border-amber-300 bg-amber-50/40' : ''}`}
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
              <p className="mb-2 text-xs text-amber-800">{t('sales.importUnmatchedLine')}: {line.unmatched_label}</p>
            )}
            {line.import_notes && <p className="mb-2 text-xs text-black/50">{line.import_notes}</p>}
            <ProductVariantSelect
              products={productCatalog}
              value={line.product_id}
              onChange={(productId) => {
                const selected = productCatalog.find((p) => String(p.id) === productId)
                const productChanged = productId !== line.product_id
                updateInvLine(index, {
                  product_id: productId,
                  // Keep custom price when only re-selecting; update price when product changes.
                  unit_price: productChanged && selected ? String(selected.sale_price) : line.unit_price,
                  serial_no: selected?.track_serial ? line.serial_no : '',
                  batch_no: selected?.track_batch ? line.batch_no : '',
                  unmatched_label: undefined,
                })
                // Never auto-overwrite quantity while editing an existing invoice.
                if (productId && inv.warehouse_id && !skipStockAutofill.current && modal !== 'edit') {
                  void applyStockToInvoiceLine(index, productId, inv.warehouse_id)
                }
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
                {line.product_id && inv.warehouse_id && (
                  <div className="mt-1 text-xs text-black/55">
                    <LineStockHint
                      productId={Number(line.product_id)}
                      warehouseId={Number(inv.warehouse_id)}
                      quantity={Number(line.quantity) || 0}
                      allowNegativeStock={allowNegativeStock}
                    />
                  </div>
                )}
              </Field>
              <Field label={t('common.price')}>
                <NumericInput value={line.unit_price} onChange={(v) => updateInvLine(index, { unit_price: v })} />
              </Field>
              <Field label={t('common.total')}>
                <input className={`${inputClass} bg-black/5 tabular-nums`} readOnly value={formatQuantity(lineTotal)} />
              </Field>
            </div>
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
          <span className="tabular-nums">{formatMoney(invLineSub, inv.currency)}</span>
        </p>
        {invDiscount > 0 && (
          <p>
            <span className="text-black/55">{t('common.discount')}: </span>
            <span className="tabular-nums">{formatMoney(invDiscount, inv.currency)}</span>
          </p>
        )}
        {invTax > 0 && (
          <p>
            <span className="text-black/55">{t('common.tax')}: </span>
            <span className="tabular-nums">{formatMoney(invTax, inv.currency)}</span>
          </p>
        )}
        <p className="font-bold">
          {t('common.total')}: <span className="tabular-nums">{formatMoney(invEstimatedTotal, inv.currency)}</span>
        </p>
      </div>
    </FormSection>
  )

  const orderLinesEditor = (
    <FormSection title={t('common.lines')} actions={salesImportButtons('orders')}>
      <BarcodeScanInput
        label={t('sales.scanBarcode')}
        hint={t('sales.scanBarcodeHint')}
        onScan={(code) => void handleBarcodeScan(code, 'order')}
        compact
      />
      {importNoticeBanner}
      {order.lines.map((line, index) => {
        const product = productCatalog.find((p) => String(p.id) === line.product_id)
        const lineTotal = round2((Number(line.quantity) || 0) * (Number(line.unit_price) || 0))
        const unmatched = Boolean(line.unmatched_label && !line.product_id)
        return (
          <div
            key={index}
            className={`form-line-card ${unmatched ? 'border-amber-300 bg-amber-50/40' : ''}`}
            ref={index === order.lines.length - 1 ? orderLinesScroll.setLastLineRef : undefined}
          >
            <div className="form-line-card-header">
              <span>{t('common.lineN', { n: index + 1 })}</span>
              {order.lines.length > 1 && (
                <button type="button" className="text-xs text-rose-600" onClick={() => removeOrderLine(index)}>
                  {t('common.removeLine')}
                </button>
              )}
            </div>
            {unmatched && (
              <p className="mb-2 text-xs text-amber-800">{t('sales.importUnmatchedLine')}: {line.unmatched_label}</p>
            )}
            {line.import_notes && <p className="mb-2 text-xs text-black/50">{line.import_notes}</p>}
            <ProductVariantSelect
              products={productCatalog}
              value={line.product_id}
              onChange={(productId) => {
                const selected = productCatalog.find((p) => String(p.id) === productId)
                const productChanged = productId !== line.product_id
                updateOrderLine(index, {
                  product_id: productId,
                  unit_price: productChanged && selected ? String(selected.sale_price) : line.unit_price,
                  serial_no: selected?.track_serial ? line.serial_no : '',
                  batch_no: selected?.track_batch ? line.batch_no : '',
                  unmatched_label: undefined,
                })
                if (productId && order.warehouse_id && !skipStockAutofill.current) {
                  void applyStockToOrderLine(index, productId, order.warehouse_id)
                }
              }}
            />
            <div className="form-grid-4">
              {line.product_id && (
                <Field label={t('common.unit')}>
                  <input className={`${inputClass} bg-black/5`} readOnly value={formatProductUnit(product?.unit)} />
                </Field>
              )}
              <Field label={t('common.quantity')} hint={t('common.quantityUnit')}>
                <NumericInput value={line.quantity} onChange={(v) => updateOrderLine(index, { quantity: v })} />
                {line.product_id && order.warehouse_id && (
                  <div className="mt-1 text-xs text-black/55">
                    <LineStockHint
                      productId={Number(line.product_id)}
                      warehouseId={Number(order.warehouse_id)}
                      quantity={Number(line.quantity) || 0}
                      allowNegativeStock={allowNegativeStock}
                    />
                  </div>
                )}
              </Field>
              <Field label={t('common.price')}>
                <NumericInput value={line.unit_price} onChange={(v) => updateOrderLine(index, { unit_price: v })} />
              </Field>
              <Field label={t('common.total')}>
                <input className={`${inputClass} bg-black/5 tabular-nums`} readOnly value={formatQuantity(lineTotal)} />
              </Field>
            </div>
            {product?.track_serial && (
              <Field label={t('common.serial')}>
                <input className={inputClass} value={line.serial_no} onChange={(e) => updateOrderLine(index, { serial_no: e.target.value })} required />
              </Field>
            )}
          </div>
        )
      })}
      <div className="flex justify-end">
        <Button type="button" variant="secondary" onClick={addOrderLine}>{t('common.addLine')}</Button>
      </div>
      <div className="space-y-1 rounded-lg border border-black/10 bg-white px-3 py-2 text-sm">
        <p>
          <span className="text-black/55">{t('common.subtotal')}: </span>
          <span className="tabular-nums">{formatMoney(orderLineSub, order.currency)}</span>
        </p>
        {orderDiscount > 0 && (
          <p>
            <span className="text-black/55">{t('common.discount')}: </span>
            <span className="tabular-nums">{formatMoney(orderDiscount, order.currency)}</span>
          </p>
        )}
        {orderTax > 0 && (
          <p>
            <span className="text-black/55">{t('common.tax')}: </span>
            <span className="tabular-nums">{formatMoney(orderTax, order.currency)}</span>
          </p>
        )}
        <p className="font-bold">
          {t('common.total')}: <span className="tabular-nums">{formatMoney(orderEstimatedTotal, order.currency)}</span>
        </p>
      </div>
    </FormSection>
  )

  const quoteLinesEditor = (
    <FormSection title={t('common.lines')}>
      <BarcodeScanInput
        label={t('sales.scanBarcode')}
        hint={t('sales.scanBarcodeHint')}
        onScan={(code) => void handleBarcodeScan(code, 'quote')}
        compact
      />
      {quote.lines.map((line, index) => {
        const product = (products.data || []).find((p) => String(p.id) === line.product_id)
        const lineTotal = Math.round(((Number(line.quantity) || 0) * (Number(line.unit_price) || 0)) * 100) / 100
        return (
          <div
            key={index}
            className="form-line-card"
            ref={index === quote.lines.length - 1 ? quoteLinesScroll.setLastLineRef : undefined}
          >
            <div className="form-line-card-header">
              <span>{t('common.lineN', { n: index + 1 })}</span>
              {quote.lines.length > 1 && (
                <button type="button" className="text-xs text-rose-600" onClick={() => removeQuoteLine(index)}>
                  {t('common.removeLine')}
                </button>
              )}
            </div>
            <PrintInvoiceLineFields
              products={products.data || []}
              line={line}
              lineIndex={index}
              hintNs="quotes"
              onChange={(next) => updateQuoteLine(index, next)}
            />
            <div className="form-grid-3">
              {line.product_id && (
                <Field label={t('common.unit')}>
                  <input className={`${inputClass} bg-black/5`} readOnly value={formatProductUnit(product?.unit)} />
                </Field>
              )}
              <Field label={t('common.quantity')} hint={t('common.quantityUnit')}>
                <NumericInput value={line.quantity} onChange={(v) => updateQuoteLine(index, { quantity: v })} />
                {line.product_id && quote.warehouse_id && (
                  <div className="mt-1 text-xs text-black/55">
                    <LineStockHint
                      productId={Number(line.product_id)}
                      warehouseId={Number(quote.warehouse_id)}
                      quantity={Number(line.quantity) || 0}
                      allowNegativeStock={allowNegativeStock}
                    />
                  </div>
                )}
              </Field>
              <Field label={t('common.price')} hint={t('quotes.priceHint')}>
                <NumericInput value={line.unit_price} onChange={(v) => updateQuoteLine(index, { unit_price: v })} />
              </Field>
            </div>
            <p className="text-xs text-black/55">
              {t('common.total')}: <span className="tabular-nums font-medium">{formatQuantity(lineTotal)}</span>
            </p>
          </div>
        )
      })}
      <div className="flex justify-end">
        <Button type="button" variant="secondary" onClick={addQuoteLine}>{t('common.addLine')}</Button>
      </div>
    </FormSection>
  )

  const returnLinesEditor = (
    <FormSection title={t('common.lines')}>
      <BarcodeScanInput
        label={t('sales.scanBarcode')}
        hint={t('sales.scanBarcodeHint')}
        onScan={(code) => void handleBarcodeScan(code, 'ret')}
        compact
      />
      {ret.lines.map((line, index) => {
        const product = (products.data || []).find((p) => String(p.id) === line.product_id)
        const lineTotal = round2((Number(line.quantity) || 0) * (Number(line.unit_price) || 0))
        return (
          <div
            key={index}
            className="form-line-card"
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
            <ProductVariantSelect
              products={products.data || []}
              value={line.product_id}
              onChange={(productId) => {
                const selected = (products.data || []).find((p) => String(p.id) === productId)
                const productChanged = productId !== line.product_id
                updateRetLine(index, {
                  product_id: productId,
                  unit_price: productChanged && selected ? String(selected.sale_price) : line.unit_price,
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
              <Field label={t('common.price')}>
                <NumericInput value={line.unit_price} onChange={(v) => updateRetLine(index, { unit_price: v })} />
              </Field>
              <Field label={t('common.total')}>
                <input className={`${inputClass} bg-black/5 tabular-nums`} readOnly value={formatQuantity(lineTotal)} />
              </Field>
            </div>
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
        <p className="font-bold">
          {t('common.total')}: <span className="tabular-nums">{formatMoney(retLineSub, ret.currency)}</span>
        </p>
      </div>
    </FormSection>
  )

  const customerFields = <T extends { customer_id: string; warehouse_id?: string; product_id?: string }>(
    state: T,
    setState: Dispatch<SetStateAction<T>>,
    warehouse = true,
    onWarehouseChange?: (warehouseId: string, productId?: string) => void,
  ) => (
    <>
      <Field label={t('common.customer')}>
        <select className={inputClass} value={state.customer_id} onChange={(e) => setState({ ...state, customer_id: e.target.value })} required>
          <option value="">—</option>
          {(customers.data || []).map((c: { id: number; name: string }) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </Field>
      {warehouse && (
        <Field label={t('common.warehouse')}>
          <select
            className={inputClass}
            value={state.warehouse_id}
            onChange={(e) => {
              const warehouseId = e.target.value
              setState({ ...state, warehouse_id: warehouseId })
              onWarehouseChange?.(warehouseId, state.product_id)
            }}
            required
          >
            <option value="">—</option>
            {(warehouses.data || []).map((w: { id: number; name: string }) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </Field>
      )}
    </>
  )

  const summary = (data: Record<string, unknown>) => {
    const warehouseName = (data.warehouse as { name?: string } | undefined)?.name
    const branchName = (data.branch as { name?: string } | undefined)?.name
    const linkedInvoice = (data.invoice as { invoice_number?: string } | undefined)?.invoice_number
    const lines = ((data.items || data.lines) as {
      product?: { id?: number; name?: string; brand?: string; model?: string; unit?: { name?: string; symbol?: string } }
      product_id?: number
      quantity?: number
      unit_price?: number
      line_total?: number
      batch_no?: string
      serial_no?: string
    }[] | undefined) || []
    const showUnitPrice = tab === 'returns' || lines.some((l) => l.unit_price != null)

    return (
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <p><b>{t('common.number')}:</b> {String(data.quote_number || data.order_number || data.invoice_number || data.return_number || data.receipt_number || '—')}</p>
          <p><b>{t('common.status')}:</b> {documentStatusLabel(String(data.status || ''))}</p>
          {tab === 'invoices' && (data.invoice_date != null || data.created_at != null) && (
            <p><b>{t('common.dateTime')}:</b> {formatInvoiceDateTime(
              data.invoice_date != null ? String(data.invoice_date) : undefined,
              data.created_at != null ? String(data.created_at) : undefined,
            )}</p>
          )}
          {tab === 'returns' && data.return_date != null && (
            <p><b>{t('common.date')}:</b> {String(data.return_date).slice(0, 10)}</p>
          )}
          <p><b>{t('common.customer')}:</b> {(data.customer as { name?: string } | undefined)?.name || '—'}</p>
          <p><b>{t('common.warehouse')}:</b> {warehouseName || '—'}</p>
          {(tab === 'invoices' || tab === 'orders') && (
            <p><b>{t('common.branch')}:</b> {branchName || '—'}</p>
          )}
          {tab === 'returns' && (
            <p><b>{t('sales.linkedInvoice')}:</b> {linkedInvoice || '—'}</p>
          )}
          <p><b>{t('common.currency')}:</b> {String(data.currency || baseCurrency)}</p>
          {data.exchange_rate != null && String(data.currency || baseCurrency) !== baseCurrency && (
            <p><b>{t('common.exchangeRate')}:</b> {String(data.exchange_rate)}</p>
          )}
          <p><b>{t('common.total')}:</b> {formatMoney(
            (data.total ?? data.amount) as number | string | null | undefined,
            String(data.currency || baseCurrency),
          )}</p>
          {tab === 'returns' && data.applied_amount != null && Number(data.applied_amount) > 0 && (
            <p><b>{t('sales.appliedAmount')}:</b> {formatMoney(Number(data.applied_amount), String(data.currency || baseCurrency))}</p>
          )}
          {tab === 'returns' && data.refund_amount != null && Number(data.refund_amount) > 0 && (
            <p><b>{t('sales.refundAmount')}:</b> {formatMoney(Number(data.refund_amount), String(data.currency || baseCurrency))}</p>
          )}
          {data.discount_amount != null && Number(data.discount_amount) > 0 && (
            <p><b>{t('common.discount')}:</b> {String(data.discount_amount)}</p>
          )}
          {data.payment_type ? (
            <p><b>{t('common.paymentType')}:</b> {paymentTypeLabel(String(data.payment_type), (k) => String(t(k)))}</p>
          ) : null}
          {data.paid_amount != null && (data.invoice_number || data.order_number) ? (
            <p><b>{t('common.paidAmount')}:</b> {String(data.paid_amount)} / {String(data.total)} — {String(t('common.remainingAmount'))}: {String(invoiceRemaining({ total: Number(data.total || 0), paid_amount: Number(data.paid_amount || 0) }))}</p>
          ) : null}
          {tab === 'invoices' && canCollectInvoice({
            status: String(data.status || ''),
            total: Number(data.total || 0),
            paid_amount: Number(data.paid_amount || 0),
          }) ? (
            <p className="sm:col-span-2 text-xs text-teal">{t('sales.collectHint')}</p>
          ) : null}
          {data.tax_amount != null && Number(data.tax_amount) > 0 && (
            <p><b>{t('common.tax')}:</b> {String(data.tax_amount)}</p>
          )}
          {data.notes ? (
            <p className="sm:col-span-2"><b>{t('common.notes')}:</b> {String(data.notes)}</p>
          ) : null}
        </div>
        {tab === 'invoices' && selectedId && (
          <AttachmentPanel attachableType="sales_invoice" attachableId={selectedId} />
        )}
        {tab === 'orders' && selectedId && (
          <AttachmentPanel attachableType="sales_order" attachableId={selectedId} />
        )}
        {tab === 'receipts' && selectedId && (
          <AttachmentPanel attachableType="receipt" attachableId={selectedId} />
        )}
        {lines.length > 0 ? (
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
                  {showUnitPrice && <th>{t('common.price')}</th>}
                  {lines.some((l) => l.serial_no) && <th>{t('common.serial')}</th>}
                  {tab !== 'returns' && <th>{t('sales.stockLocation')}</th>}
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
                    {showUnitPrice && (
                      <td className="tabular-nums">{line.unit_price != null ? unitPriceInputValue(line.unit_price) : '—'}</td>
                    )}
                    {lines.some((l) => l.serial_no) && (
                      <td className="font-mono text-xs">{line.serial_no || '—'}</td>
                    )}
                    {tab !== 'returns' && (
                      <td>
                        <LineStockHint
                          productId={line.product?.id || line.product_id}
                          warehouseId={data.warehouse_id as number | undefined}
                        />
                      </td>
                    )}
                    <td className="tabular-nums">{line.line_total}</td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : tab === 'returns' ? (
          <p className="text-xs text-black/50">{t('common.noReturnLines')}</p>
        ) : null}
      </div>
    )
  }

  return (
    <div className="page-layout">
      <PageHeader
        title={t('sales.title')}
        subtitle={t('sales.subtitle')}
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
                aria-label={t('sales.filterSettlement')}
              >
                <option value="all">{t('sales.filterAllInvoices')}</option>
                <option value="unsettled">{t('sales.filterUnsettled')}</option>
              </select>
            )}
            <ExcelExportButton
              path={`/exports/${excelModuleForSalesTab(tab)}`}
              fileName={tab === 'orders' ? 'sales-orders' : undefined}
            />
            {tab === 'orders' && (
              <PdfExportButton
                label={t('common.exportPdfAll')}
                fileName="sales-orders"
                printPaths={(orders.data || []).map((o: { id: number }) => `/print/sales-orders/${o.id}`)}
                disabled={!(orders.data || []).length}
              />
            )}
            {tab === 'invoices' && (
              <PdfExportButton
                label={t('common.exportPdfAll')}
                fileName="sales-invoices"
                printPaths={(invoices.data || []).map((i: { id: number }) => `/print/sales-invoices/${i.id}`)}
                disabled={!(invoices.data || []).length}
              />
            )}
            {canCreateCurrentTab && (
              <Button variant="primary" onClick={openCreate}>{t('common.add')}</Button>
            )}
          </div>
        }
      />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      <Msg message={msg.message} error={msg.error} />

      {search.debouncedQ && !(
        (tab === 'quotes' && (quotes.data || []).length) ||
        (tab === 'orders' && (orders.data || []).length) ||
        (tab === 'invoices' && ((invoices.data || []).length || (returns.data || []).length)) ||
        (tab === 'returns' && (returns.data || []).length) ||
        (tab === 'receipts' && (receipts.data || []).length)
      ) && !quotes.isLoading && !orders.isLoading && !invoices.isLoading && !returns.isLoading && !receipts.isLoading ? (
        <EmptyState title={t('common.noSearchResults')} />
      ) : null}
      {tab === 'quotes' && (
        <Panel>
            <div className="table-wrap">
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.customer')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(quotes.data || []).map((q: { id: number; quote_number: string; total: number; status: string; currency?: string; matched_lines?: MatchedProductLine[]; customer?: { name: string } }) => (
                  <tr key={q.id} className={`cursor-pointer${q.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(q, q.status !== 'converted')}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {q.quote_number}
                        <MatchedLinesBadge lines={q.matched_lines} />
                      </span>
                    </td>
                    <td>{q.customer?.name}</td>
                    <td>{q.currency || 'USD'}</td>
                    <td>{q.total}</td>
                    <td>{documentStatusLabel(q.status)}</td>
                    <td>
                      <TableActions>
                      {q.status !== 'converted' && <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); convertQuote.mutate(q.id) }}>{t('sales.convertToOrder')}</button>}
                      {canDeleteSales('quotes', q.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('quotes', q.id, q.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeleteConverted')}>{t('common.delete')}</span>}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
        </Panel>
      )}

      {tab === 'orders' && (
        <Panel>
            <div className="table-wrap">
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.customer')}</th><th>{t('common.branch')}</th><th>ملاحظات</th><th>{t('common.paymentType')}</th><th>{t('common.currency')}</th><th>{t('common.discount')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(orders.data || []).map((o: { id: number; order_number: string; total: number; paid_amount?: number; discount_amount?: number; payment_type?: string; status: string; currency?: string; notes?: string | null; attachments_count?: number; matched_lines?: MatchedProductLine[]; customer?: { name: string; phone?: string }; branch?: { name?: string } | null }) => (
                  <tr key={o.id} className={`cursor-pointer${o.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(o, canEditOrders && canEditOrderStatus(o.status))}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {o.order_number}
                        <AttachmentIcon count={o.attachments_count} />
                        <MatchedLinesBadge lines={o.matched_lines} />
                      </span>
                    </td>
                    <td>{o.customer?.name}</td>
                    <td>{o.branch?.name || '—'}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={o.notes || undefined}>{o.notes || '—'}</td>
                    <td>{paymentTypeLabel(o.payment_type, t)}</td>
                    <td>{o.currency || 'USD'}</td>
                    <td className="tabular-nums">{Number(o.discount_amount || 0) > 0 ? formatMoney(o.discount_amount, o.currency || 'USD') : '—'}</td>
                    <td className="tabular-nums font-medium">{formatMoney(o.total, o.currency || 'USD')}</td>
                    <td>{documentStatusLabel(o.status)}</td>
                    <td>
                      <TableActions>
                      {canEditOrders && canEditOrderStatus(o.status) && (
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openRow(o, true) }}>{t('common.edit')}</button>
                      )}
                      <button type="button" className="text-xs text-teal print-hide" onClick={(e) => { e.stopPropagation(); printOrder(o.id) }}>
                        <Printer size={14} className="inline" /> {t('common.print')}
                      </button>
                      <span className="print-hide" onClick={(e) => e.stopPropagation()}>
                        <ExcelExportButton
                          path="/exports/sales-orders"
                          params={{ id: o.id }}
                          fileName={buildDocumentFileName(t('documents.salesOrder'), o.customer?.name, 'xlsx')}
                          variant="ghost"
                          className="!px-2 !py-1 text-xs"
                        />
                      </span>
                      <span className="print-hide" onClick={(e) => e.stopPropagation()}>
                        <PdfExportButton
                          compact
                          printPath={`/print/sales-orders/${o.id}`}
                          fileName={buildDocumentBaseName(t('documents.salesOrder'), o.customer?.name)}
                        />
                      </span>
                      <span className="print-hide" onClick={(e) => e.stopPropagation()}>
                        <WhatsAppSendButton
                          compact
                          defaultPhone={o.customer?.phone}
                          printPath={`/print/sales-orders/${o.id}`}
                          fileName={buildDocumentBaseName(t('documents.salesOrder'), o.customer?.name)}
                          documentLabel={t('documents.salesOrder')}
                          messageDetails={invoiceMessageDetails(t, {
                            partnerName: o.customer?.name,
                            partnerKind: 'customer',
                            documentNumber: o.order_number,
                            numberLabel: t('whatsapp.orderNumber'),
                          })}
                        />
                      </span>
                      {canManageSales && o.status !== 'converted' && <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); convertOrder.mutate(o.id) }}>{t('sales.convertToInvoice')}</button>}
                      {canManageSales && (canDeleteSales('orders', o.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('orders', o.id, o.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={o.status === 'converted' ? t('common.cannotDeleteConverted') : t('common.cannotDeletePosted')}>{t('common.delete')}</span>)}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
        </Panel>
      )}

      {tab === 'invoices' && (
        <>
        <Panel>
            <div className="table-wrap">
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.dateTime')}</th><th>{t('common.customer')}</th><th>{t('common.branch')}</th><th>ملاحظات</th><th>{t('common.paymentType')}</th><th>{t('common.currency')}</th><th>{t('common.discount')}</th><th>{t('common.total')}</th><th>{t('common.paidAmount')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(invoices.data || []).map((i: { id: number; invoice_number: string; invoice_date?: string; created_at?: string; total: number; paid_amount?: number; discount_amount?: number; payment_type?: string; status: string; currency?: string; notes?: string | null; attachments_count?: number; matched_lines?: MatchedProductLine[]; customer?: { name: string; phone?: string }; branch?: { name?: string } | null }) => (
                  <tr key={i.id} className={`cursor-pointer${i.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(i)}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {i.invoice_number}
                        <AttachmentIcon count={i.attachments_count} />
                        <MatchedLinesBadge lines={i.matched_lines} />
                      </span>
                    </td>
                    <td className="whitespace-nowrap text-xs tabular-nums">{formatInvoiceDateTime(i.invoice_date, i.created_at)}</td>
                    <td>{i.customer?.name}</td>
                    <td>{i.branch?.name || '—'}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={i.notes || undefined}>{i.notes || '—'}</td>
                    <td>{paymentTypeLabel(i.payment_type, t)}</td>
                    <td>{i.currency || 'USD'}</td>
                    <td className="tabular-nums">{Number(i.discount_amount || 0) > 0 ? formatMoney(i.discount_amount, i.currency || 'USD') : '—'}</td>
                    <td className="tabular-nums font-medium">{formatMoney(i.total, i.currency || 'USD')}</td>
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
                          printPath={`/print/sales-invoices/${i.id}`}
                          fileName={buildDocumentBaseName(t('documents.salesInvoice'), i.customer?.name)}
                        />
                      </span>
                      <span className="print-hide">
                        <WhatsAppSendButton
                          compact
                          defaultPhone={i.customer?.phone}
                          printPath={`/print/sales-invoices/${i.id}`}
                          fileName={buildDocumentBaseName(t('documents.salesInvoice'), i.customer?.name)}
                          documentLabel={t('documents.salesInvoice')}
                          messageDetails={invoiceMessageDetails(t, {
                            partnerName: i.customer?.name,
                            partnerKind: 'customer',
                            documentNumber: i.invoice_number,
                          })}
                        />
                      </span>
                      {canCollectInvoice(i) && (
                        <button
                          type="button"
                          className="text-xs text-teal"
                          onClick={(e) => { e.stopPropagation(); openCollect(i) }}
                        >
                          {t('sales.collectRemaining')}
                        </button>
                      )}
                      {canDeleteSales('invoices', i.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('invoices', i.id, i.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                      </TableActions>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
        </Panel>
        {!!search.debouncedQ && (returns.data || []).length > 0 && (
          <Panel>
            <p className="mb-2 text-xs font-semibold text-teal">{t('common.matchingReturns')}</p>
            <div className="table-wrap">
              <table className="data-table text-sm">
                <thead><tr><th>{t('common.number')}</th><th>{t('common.customer')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.status')}</th><th></th></tr></thead>
                <tbody>
                  {(returns.data || []).map((r: { id: number; return_number: string; total: number; status: string; currency?: string; matched_lines?: MatchedProductLine[]; customer?: { name: string } }) => (
                    <tr key={r.id} className={`cursor-pointer${r.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => { setTab('returns'); openRow(r) }}>
                      <td className="font-mono text-xs">
                        <span className="inline-flex flex-wrap items-center gap-1">
                          {r.return_number}
                          <MatchedLinesBadge lines={r.matched_lines} />
                        </span>
                      </td>
                      <td>{r.customer?.name}</td>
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
            </div>
          </Panel>
        )}
        </>
      )}

      {tab === 'returns' && (
        <Panel>
            <div className="table-wrap">
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.customer')}</th><th>{t('common.currency')}</th><th>{t('common.total')}</th><th>{t('common.notes')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(returns.data || []).map((r: { id: number; return_number: string; total: number; status: string; currency?: string; notes?: string | null; matched_lines?: MatchedProductLine[]; customer?: { name: string } }) => (
                  <tr key={r.id} className={`cursor-pointer${r.matched_lines?.length ? ' bg-amber-50/80' : ''}`} onClick={() => openRow(r)}>
                    <td className="font-mono text-xs">
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {r.return_number}
                        <MatchedLinesBadge lines={r.matched_lines} />
                      </span>
                    </td>
                    <td>{r.customer?.name}</td>
                    <td>{r.currency || 'USD'}</td>
                    <td>{r.total}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={r.notes || undefined}>{r.notes || '—'}</td>
                    <td>{documentStatusLabel(r.status)}</td>
                    <td>
                      {canDeleteSales('returns', r.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('returns', r.id, r.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
        </Panel>
      )}

      {tab === 'receipts' && (
        <Panel>
            <div className="table-wrap">
            <table className="data-table text-sm">
              <thead><tr><th>{t('common.number')}</th><th>{t('common.customer')}</th><th>{t('common.currency')}</th><th>{t('common.amount')}</th><th>{t('common.notes')}</th><th>{t('common.status')}</th><th></th></tr></thead>
              <tbody>
                {(receipts.data || []).map((r: { id: number; receipt_number: string; amount: number; status: string; currency?: string; notes?: string | null; customer?: { name: string } }) => (
                  <tr key={r.id} className="cursor-pointer" onClick={() => openRow(r)}>
                    <td className="font-mono text-xs">{r.receipt_number}</td>
                    <td>{r.customer?.name}</td>
                    <td>{r.currency || 'USD'}</td>
                    <td>{r.amount}</td>
                    <td className="max-w-[10rem] truncate text-black/70" title={r.notes || undefined}>{r.notes || '—'}</td>
                    <td>{documentStatusLabel(r.status)}</td>
                    <td>
                      {canDeleteSales('receipts', r.status)
                        ? <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('receipts', r.id, r.status) }}>{t('common.delete')}</button>
                        : <span className="text-xs text-black/40" title={t('common.cannotDeletePosted')}>{t('common.delete')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
        </Panel>
      )}
      <Modal
        open={modal !== null}
        onClose={closeModal}
        title={
          modal === 'create' ? t('common.add')
            : modal === 'edit' ? t('common.edit')
              : modal === 'collect' ? t('sales.collectRemaining')
                : t('common.view')
        }
        size={(tab === 'invoices' || tab === 'orders' || tab === 'returns') && (modal === 'view' || modal === 'create' || modal === 'edit') ? 'xl' : 'lg'}
        footer={
          modal === 'collect' ? (
            <>
              <Button variant="secondary" onClick={closeModal}>{t('common.cancel')}</Button>
              <Button variant="primary" type="submit" form="sales-collect-form" disabled={collectRemaining.isPending}>
                {t('sales.collectAndClose')}
              </Button>
            </>
          ) : modal !== 'view' ? (
            <><Button variant="secondary" onClick={closeModal}>{t('common.cancel')}</Button><Button variant="primary" type="submit" form="sales-form">{t('common.save')}</Button></>
          ) : (
            <>
              {tab === 'orders' && selectedId && canEditOrders && canEditOrderStatus(String((detail.data as { status?: string } | undefined)?.status || selectedRow?.status || '')) && (
                <Button variant="secondary" onClick={() => openRow((detail.data || selectedRow || { id: selectedId }) as Record<string, unknown> & { id: number }, true)}>
                  {t('common.edit')}
                </Button>
              )}
              {tab === 'orders' && selectedId && (
                <>
                  <Button variant="secondary" onClick={() => printOrder(selectedId)}>
                    <Printer size={16} /> {t('common.print')}
                  </Button>
                  <ExcelExportButton
                    path="/exports/sales-orders"
                    params={{ id: selectedId }}
                    fileName={buildDocumentFileName(
                      t('documents.salesOrder'),
                      orderCustomerName(selectedRow as { customer?: { name?: string } } | null),
                      'xlsx',
                    )}
                  />
                  <PdfExportButton
                    printPath={`/print/sales-orders/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.salesOrder'),
                      orderCustomerName(selectedRow as { customer?: { name?: string } } | null),
                    )}
                  />
                  <WhatsAppSendButton
                    defaultPhone={orderCustomerPhone(selectedRow as { customer?: { phone?: string } } | null)}
                    printPath={`/print/sales-orders/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.salesOrder'),
                      orderCustomerName(selectedRow as { customer?: { name?: string } } | null),
                    )}
                    documentLabel={t('documents.salesOrder')}
                    messageDetails={invoiceMessageDetails(t, {
                      partnerName: orderCustomerName(selectedRow as { customer?: { name?: string } } | null),
                      partnerKind: 'customer',
                      documentNumber:
                        (detail.data as { order_number?: string } | undefined)?.order_number
                        || (selectedRow as { order_number?: string } | null)?.order_number,
                      numberLabel: t('whatsapp.orderNumber'),
                    })}
                  />
                </>
              )}
              {tab === 'invoices' && selectedId && (
                <>
                  {canEditInvoices && (
                    <Button variant="secondary" onClick={() => openRow((detail.data || selectedRow || { id: selectedId }) as Record<string, unknown> & { id: number }, true)}>
                      {t('common.edit')}
                    </Button>
                  )}
                  {canCollectInvoice({
                    status: String((detail.data as { status?: string } | undefined)?.status || selectedRow?.status || ''),
                    total: Number((detail.data as { total?: number } | undefined)?.total ?? selectedRow?.total ?? 0),
                    paid_amount: Number((detail.data as { paid_amount?: number } | undefined)?.paid_amount ?? selectedRow?.paid_amount ?? 0),
                  }) && (
                    <Button
                      variant="primary"
                      onClick={() => {
                        const src = (detail.data || selectedRow || {}) as Record<string, unknown>
                        openCollect({
                          id: selectedId,
                          total: Number(src.total ?? 0),
                          paid_amount: Number(src.paid_amount ?? 0),
                          status: String(src.status || ''),
                          invoice_number: src.invoice_number as string | undefined,
                          currency: src.currency as string | undefined,
                          customer: src.customer as { name?: string; phone?: string } | undefined,
                          cash_box_id: src.cash_box_id as number | null | undefined,
                        })
                      }}
                    >
                      {t('sales.collectRemaining')}
                    </Button>
                  )}
                  <Button variant="secondary" onClick={() => printInvoice(selectedId)}><Printer size={16} /> {t('common.print')}</Button>
                  <PdfExportButton
                    printPath={`/print/sales-invoices/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.salesInvoice'),
                      (detail.data as { customer?: { name?: string } } | undefined)?.customer?.name
                        || (selectedRow as { customer?: { name?: string } } | null)?.customer?.name,
                    )}
                  />
                  <WhatsAppSendButton
                    defaultPhone={(detail.data as { customer?: { phone?: string } } | undefined)?.customer?.phone
                      || (selectedRow as { customer?: { phone?: string } } | null)?.customer?.phone}
                    printPath={`/print/sales-invoices/${selectedId}`}
                    fileName={buildDocumentBaseName(
                      t('documents.salesInvoice'),
                      (detail.data as { customer?: { name?: string } } | undefined)?.customer?.name
                        || (selectedRow as { customer?: { name?: string } } | null)?.customer?.name,
                    )}
                    documentLabel={t('documents.salesInvoice')}
                    messageDetails={invoiceMessageDetails(t, {
                      partnerName:
                        (detail.data as { customer?: { name?: string } } | undefined)?.customer?.name
                        || (selectedRow as { customer?: { name?: string } } | null)?.customer?.name,
                      partnerKind: 'customer',
                      documentNumber:
                        (detail.data as { invoice_number?: string } | undefined)?.invoice_number
                        || (selectedRow as { invoice_number?: string } | null)?.invoice_number,
                    })}
                  />
                </>
              )}
              {selectedId && selectedRow && canDeleteSales(tab, String(selectedRow.status || '')) && (
                <Button variant="danger" disabled={deleteDoc.isPending} onClick={() => askDelete(tab, selectedId, String(selectedRow.status || ''))}>{t('common.delete')}</Button>
              )}
              <Button variant="secondary" onClick={closeModal}>{t('common.close')}</Button>
            </>
          )
        }
      >
        {modal === 'collect' ? (
          <form
            id="sales-collect-form"
            className="form-stack"
            onSubmit={(e) => { e.preventDefault(); collectRemaining.mutate() }}
          >
            <p className="text-sm text-black/70">
              {(selectedRow as { invoice_number?: string } | null)?.invoice_number
                ? `${t('common.invoice')}: ${(selectedRow as { invoice_number?: string }).invoice_number}`
                : null}
              {(selectedRow as { customer?: { name?: string } } | null)?.customer?.name
                ? ` — ${(selectedRow as { customer?: { name?: string } }).customer?.name}`
                : null}
            </p>
            <p className="text-xs leading-relaxed text-black/55">{t('sales.collectHint')}</p>
            <p className="text-xs leading-relaxed text-black/55">{t('common.collectMultiCurrencyHint')}</p>
            <div className="form-grid-2">
              <Field label={`${t('common.remainingAmount')} (${String((selectedRow as { currency?: string } | null)?.currency || baseCurrency || 'USD')})`}>
                <input
                  className={inputClass}
                  readOnly
                  value={String(invoiceRemaining({
                    total: Number(selectedRow?.total || 0),
                    paid_amount: Number(selectedRow?.paid_amount || 0),
                  }))}
                />
              </Field>
              <Field label={t('common.receiptDate')} hint={t('common.manualDateHint')}>
                <input
                  type="date"
                  className={inputClass}
                  value={collectForm.receipt_date}
                  onChange={(e) => setCollectForm({ ...collectForm, receipt_date: e.target.value })}
                  required
                />
              </Field>
            </div>
            <div className="space-y-3">
              {collectForm.payments.map((split, index) => {
                const boxes = (cashBoxes.data || []).filter(
                  (c) => (c.currency || 'USD').toUpperCase() === split.currency.toUpperCase(),
                )
                const invCur = String((selectedRow as { currency?: string } | null)?.currency || baseCurrency || 'USD')
                const invRate = Number((selectedRow as { exchange_rate?: number } | null)?.exchange_rate || 1)
                return (
                  <div key={index} className="rounded-lg border border-black/10 bg-black/[0.015] p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-medium text-black/70">{t('common.paymentLine', { n: index + 1 })}</p>
                      {collectForm.payments.length > 1 && (
                        <button
                          type="button"
                          className="text-xs text-red-700 hover:underline"
                          onClick={() => setCollectForm({
                            ...collectForm,
                            payments: collectForm.payments.filter((_, i) => i !== index),
                          })}
                        >
                          {t('common.delete')}
                        </button>
                      )}
                    </div>
                    <PaymentCurrencyFields
                      state={split}
                      setState={(next) => {
                        const value = typeof next === 'function' ? next(split) : next
                        const payments = collectForm.payments.map((p, i) => {
                          if (i !== index) return p
                          if (p.currency !== value.currency) {
                            return { ...value, cash_box_id: defaultCashBoxId(cashBoxes.data || [], value.currency) }
                          }
                          return value
                        })
                        setCollectForm({ ...collectForm, payments })
                      }}
                      currencies={currencyList}
                      baseCurrency={baseCurrency}
                    />
                    <Field label={t('common.cashBox')}>
                      <select
                        className={inputClass}
                        value={split.cash_box_id}
                        onChange={(e) => {
                          const payments = collectForm.payments.map((p, i) =>
                            i === index ? { ...p, cash_box_id: e.target.value } : p,
                          )
                          setCollectForm({ ...collectForm, payments })
                        }}
                        required
                      >
                        <option value="">—</option>
                        {boxes.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}{c.currency ? ` (${c.currency})` : ''}{c.is_default ? ` — ${t('common.mainCashBox')}` : ''}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {invCur.toUpperCase() !== split.currency.toUpperCase() && Number(split.amount) > 0 && (
                      <p className="text-xs text-black/55">
                        {t('common.paidInInvoiceCurrency', {
                          amount: splitInDocumentCurrency(split, invCur, invRate, baseCurrency).toLocaleString('ar-SY-u-nu-latn', { maximumFractionDigits: 2 }),
                          currency: invCur,
                        })}
                      </p>
                    )}
                  </div>
                )
              })}
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const used = new Set(collectForm.payments.map((p) => p.currency.toUpperCase()))
                  const alt = currencyList.find((c) => c.is_active && !used.has(c.code.toUpperCase()))
                  const code = alt?.code || baseCurrency || 'USD'
                  const rate = code.toUpperCase() === (baseCurrency || 'USD').toUpperCase()
                    ? '1'
                    : String(alt?.rate_to_base && alt.rate_to_base > 0 ? alt.rate_to_base : '')
                  setCollectForm({
                    ...collectForm,
                    payments: [
                      ...collectForm.payments,
                      {
                        amount: '',
                        base_amount: '',
                        currency: code,
                        exchange_rate: rate,
                        cash_box_id: defaultCashBoxId(cashBoxes.data || [], code),
                      },
                    ],
                  })
                }}
              >
                {t('common.addPaymentLine')}
              </Button>
            </div>
            <Field label={t('common.notes')}>
              <textarea
                className={inputClass}
                rows={2}
                value={collectForm.notes}
                onChange={(e) => setCollectForm({ ...collectForm, notes: e.target.value })}
                placeholder={t('common.notes')}
              />
            </Field>
          </form>
        ) : modal === 'view' ? (detail.isLoading ? <p>{t('common.loading')}</p> : summary(detail.data || selectedRow || {})) : (
          <form id="sales-form" className="form-stack" onSubmit={(e) => { e.preventDefault(); if (tab === 'quotes') modal === 'edit' && selectedId ? updateQuote.mutate(selectedId) : saveQuote.mutate(); else if (tab === 'orders') modal === 'edit' && selectedId ? updateOrder.mutate(selectedId) : saveOrder.mutate(); else if (tab === 'invoices') saveInv.mutate(); else if (tab === 'returns') saveRet.mutate(); else saveRc.mutate() }}>
            {tab === 'quotes' && (
              <FormStack>
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={quote.quote_date} onChange={(e) => setQuote({ ...quote, quote_date: e.target.value })} /></Field>
                  <Field label={t('common.validUntil')}><input type="date" className={inputClass} value={quote.valid_until} onChange={(e) => setQuote({ ...quote, valid_until: e.target.value })} /></Field>
                  {customerFields(quote, setQuote, true)}
                </div>
                <DocumentCurrencyFields state={quote} setState={setQuote} currencies={currencyList} baseCurrency={baseCurrency} />
                {quoteLinesEditor}
              </FormStack>
            )}
            {tab === 'orders' && (
              <FormStack>
                {modal === 'edit' && (
                  <p className="rounded-lg border border-teal/20 bg-teal/5 px-3 py-2 text-xs text-teal">
                    {t('sales.orderEditNotice')}
                  </p>
                )}
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={order.order_date} onChange={(e) => setOrder({ ...order, order_date: e.target.value })} /></Field>
                  {customerFields(order, setOrder, true, (warehouseId) => {
                    const wh = (warehouses.data || []).find((w) => String(w.id) === warehouseId)
                    if (wh?.branch_id) setOrder((prev) => ({ ...prev, branch_id: String(wh.branch_id) }))
                    if (!warehouseId) return
                    const first = order.lines.find((l) => l.product_id)
                    if (first?.product_id && !skipStockAutofill.current) {
                      void applyStockToOrderLine(order.lines.indexOf(first), first.product_id, warehouseId)
                    }
                  })}
                  <Field label={t('common.branch')}>
                    <select className={inputClass} value={order.branch_id} onChange={(e) => setOrder({ ...order, branch_id: e.target.value })} required={activeBranches.length > 0}>
                      <option value="">—</option>
                      {activeBranches.map((b) => <option key={b.id} value={b.id}>{b.name}{b.code ? ` (${b.code})` : ''}</option>)}
                    </select>
                  </Field>
                </div>
                <DocumentCurrencyFields state={order} setState={setOrder} currencies={currencyList} baseCurrency={baseCurrency} showBasePreview documentTotal={orderEstimatedTotal} />
                {orderLinesEditor}
                <div className="form-grid-2">
                  <Field label={t('common.discount')}><input type="number" min={0} step="0.01" className={inputClass} value={order.discount_amount} onChange={(e) => setOrder({ ...order, discount_amount: e.target.value })} placeholder="0" /></Field>
                  <Field label={t('common.notes')}><textarea className={inputClass} rows={2} value={order.notes} onChange={(e) => setOrder({ ...order, notes: e.target.value })} placeholder={t('common.notes')} /></Field>
                </div>
                <MultiCurrencyPaymentFields
                  state={order}
                  setState={setOrder}
                  cashBoxes={cashBoxes.data || []}
                  currencies={currencyList}
                  documentCurrency={order.currency}
                  documentExchangeRate={order.exchange_rate}
                  baseCurrency={baseCurrency}
                  estimatedTotal={orderEstimatedTotal}
                  partner="customer"
                />
                <PendingAttachmentField file={pendingAttachment} onChange={setPendingAttachment} />
              </FormStack>
            )}
            {tab === 'invoices' && (
              <FormStack>
                {modal === 'edit' && (
                  <p className="rounded-lg border border-teal/20 bg-teal/5 px-3 py-2 text-xs text-teal">
                    {t('sales.safeEditNotice')}
                  </p>
                )}
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={inv.invoice_date} onChange={(e) => setInv({ ...inv, invoice_date: e.target.value })} /></Field>
                  {customerFields(inv, setInv, true, (warehouseId) => {
                    const wh = (warehouses.data || []).find((w) => String(w.id) === warehouseId)
                    if (wh?.branch_id) setInv((prev) => ({ ...prev, branch_id: String(wh.branch_id) }))
                  })}
                  <Field label={t('common.branch')}>
                    <select className={inputClass} value={inv.branch_id} onChange={(e) => setInv({ ...inv, branch_id: e.target.value })} required={activeBranches.length > 0}>
                      <option value="">—</option>
                      {activeBranches.map((b) => <option key={b.id} value={b.id}>{b.name}{b.code ? ` (${b.code})` : ''}</option>)}
                    </select>
                  </Field>
                </div>
                <DocumentCurrencyFields state={inv} setState={setInv} currencies={currencyList} baseCurrency={baseCurrency} showBasePreview documentTotal={invEstimatedTotal} />
                {invoiceLinesEditor}
                {invHasSerialProduct && <p className="text-xs text-amber">* {t('warehouse.trackSerial')}</p>}
                <div className="form-grid-2">
                  <Field label={t('common.discount')}><input type="number" min={0} step="0.01" className={inputClass} value={inv.discount_amount} onChange={(e) => setInv({ ...inv, discount_amount: e.target.value })} placeholder="0" /></Field>
                  <Field label="ملاحظات"><textarea className={inputClass} rows={2} value={inv.notes} onChange={(e) => setInv({ ...inv, notes: e.target.value })} placeholder="ملاحظات اختيارية على الفاتورة" /></Field>
                </div>
                <MultiCurrencyPaymentFields
                  state={inv}
                  setState={setInv}
                  cashBoxes={cashBoxes.data || []}
                  currencies={currencyList}
                  documentCurrency={inv.currency}
                  documentExchangeRate={inv.exchange_rate}
                  baseCurrency={baseCurrency}
                  estimatedTotal={invEstimatedTotal}
                  partner="customer"
                />
                <PendingAttachmentField file={pendingAttachment} onChange={setPendingAttachment} />
              </FormStack>
            )}
            {tab === 'returns' && (
              <FormStack>
                <div className="form-grid-4">
                  <Field label={t('common.date')}><input type="date" className={inputClass} value={ret.return_date} onChange={(e) => setRet({ ...ret, return_date: e.target.value })} /></Field>
                  {customerFields(ret, setRet)}
                  <Field label={t('common.invoice')}>
                    <select
                      className={inputClass}
                      value={ret.sales_invoice_id}
                      onChange={(e) => {
                        const id = e.target.value
                        setRet((prev) => ({ ...prev, sales_invoice_id: id }))
                        applyInvoiceCurrency(id, setRet)
                        if (id) void loadSalesReturnLinesFromInvoice(id)
                        else setRet((prev) => ({ ...prev, lines: [emptyInvoiceLine()] }))
                      }}
                    >
                      <option value="">—</option>
                      {(invoices.data || []).map((i: { id: number; invoice_number: string }) => <option key={i.id} value={i.id}>{i.invoice_number}</option>)}
                    </select>
                  </Field>
                </div>
                <DocumentCurrencyFields state={ret} setState={setRet} currencies={currencyList} baseCurrency={baseCurrency} />
                {returnLinesEditor}
                <Field label={t('common.notes')}>
                  <textarea
                    className={inputClass}
                    rows={2}
                    value={ret.notes}
                    onChange={(e) => setRet({ ...ret, notes: e.target.value })}
                    placeholder={t('sales.returnNotesPlaceholder')}
                  />
                </Field>
              </FormStack>
            )}
            {tab === 'receipts' && (
              <FormStack>
                <p className="text-xs leading-relaxed text-black/55">{t('common.receiptHint')}</p>
                <div className="form-grid-3">
                  <Field label={t('common.receiptDate')} hint={t('common.manualDateHint')}>
                    <input
                      type="date"
                      className={inputClass}
                      value={rc.receipt_date}
                      onChange={(e) => setRc({ ...rc, receipt_date: e.target.value })}
                      required
                    />
                  </Field>
                  {customerFields(rc, setRc, false)}
                  <Field label={t('common.invoice')}>
                    <select className={inputClass} value={rc.sales_invoice_id} onChange={(e) => { const id = e.target.value; setRc({ ...rc, sales_invoice_id: id }); applyInvoiceCurrency(id, setRc) }}>
                      <option value="">—</option>
                      {(invoices.data || []).map((i: { id: number; invoice_number: string }) => <option key={i.id} value={i.id}>{i.invoice_number}</option>)}
                    </select>
                  </Field>
                  <Field label={t('common.cashBox')}>
                    <select className={inputClass} value={rc.cash_box_id} onChange={(e) => setRc({ ...rc, cash_box_id: e.target.value })}>
                      <option value="">—</option>
                      {(cashBoxes.data || []).filter((c) => !rc.currency || (c.currency || 'USD').toUpperCase() === (rc.currency || 'USD').toUpperCase()).map((c: { id: number; name: string; currency?: string; is_default?: boolean }) => (
                        <option key={c.id} value={c.id}>{c.name}{c.currency ? ` (${c.currency})` : ''}{c.is_default ? ` — ${t('common.mainCashBox')}` : ''}</option>
                      ))}
                    </select>
                  </Field>
                </div>
                <PaymentCurrencyFields state={rc} setState={setRc} currencies={currencyList} baseCurrency={baseCurrency} />
                <Field label={t('common.notes')}>
                  <textarea
                    className={inputClass}
                    rows={2}
                    value={rc.notes}
                    onChange={(e) => setRc({ ...rc, notes: e.target.value })}
                    placeholder={t('common.notes')}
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

function LineStockHint({
  productId,
  warehouseId,
  quantity,
  allowNegativeStock = false,
}: {
  productId?: number
  warehouseId?: number
  quantity?: number
  allowNegativeStock?: boolean
}) {
  const { t } = useTranslation()
  const [info, setInfo] = useState<StockInfo | null>(null)

  useEffect(() => {
    if (!productId || !warehouseId) {
      setInfo(null)
      return
    }
    let active = true
    void fetchStockInfo(String(productId), String(warehouseId)).then((data) => {
      if (active) setInfo(data)
    })
    return () => { active = false }
  }, [productId, warehouseId])

  if (!productId || !warehouseId) return <span className="text-black/40">—</span>
  if (!info) return <span className="text-black/40">{t('common.loading')}</span>

  const canOversell = allowNegativeStock || !!info.allow_negative_stock
  const onHand = info.on_hand_qty ?? info.available_qty
  const qty = quantity ?? 0
  const overselling = canOversell && qty > info.available_qty + 0.0001

  if (overselling) {
    return (
      <span className="text-amber">
        {formatQuantity(onHand)} — {t('sales.oversellShort')}
      </span>
    )
  }

  if (info.breakdown.length === 0 && onHand <= 0) {
    return (
      <span className={canOversell ? 'text-amber' : 'text-danger'}>
        {canOversell ? t('sales.oversellShort') : t('sales.noStockInWarehouse')}
      </span>
    )
  }

  return (
    <span className="text-xs text-black/60">
      {formatQuantity(onHand)}
    </span>
  )
}

