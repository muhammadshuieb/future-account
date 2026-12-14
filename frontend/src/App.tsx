import { lazy, Suspense, useEffect, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { AuthProvider } from '@/context/AuthContext'
import { applyDefaultLocale } from '@/i18n'
import api from '@/lib/api'
import AppLayout from '@/components/AppLayout'
import LoginPage from '@/pages/LoginPage'
import { useAuth } from '@/context/AuthContext'
import { isPriceViewerOnly, isWarehouseManager, landingPathForUser } from '@/lib/authRouting'

const DashboardPage = lazy(() => import('@/pages/DashboardPage'))
const WarehouseDashboardPage = lazy(() => import('@/pages/WarehouseDashboardPage'))
const AccountsPage = lazy(() => import('@/pages/AccountsPage'))
const JournalEntriesPage = lazy(() => import('@/pages/JournalEntriesPage'))
const SettingsPage = lazy(() => import('@/pages/SettingsPage'))
const WarehousePage = lazy(() => import('@/pages/WarehousePage'))
const WarehouseApprovalsPage = lazy(() => import('@/pages/WarehouseApprovalsPage'))
const SalesPage = lazy(() => import('@/pages/SalesPage'))
const QuotesPage = lazy(() => import('@/pages/QuotesPage'))
const PriceListsPage = lazy(() => import('@/pages/PriceListsPage'))
const PrintInvoicesPage = lazy(() => import('@/pages/PrintInvoicesPage'))
const VouchersPage = lazy(() => import('@/pages/VouchersPage'))
const PurchasesPage = lazy(() => import('@/pages/PurchasesPage'))
const PartnersPage = lazy(() => import('@/pages/PartnersPage'))
const CashBanksPage = lazy(() => import('@/pages/CashBanksPage'))
const ExpensesPage = lazy(() => import('@/pages/ExpensesPage'))
const ProfitDistributionsPage = lazy(() => import('@/pages/ProfitDistributionsPage'))
const HrPage = lazy(() => import('@/pages/HrPage'))
const ReportsPage = lazy(() => import('@/pages/ReportsPage'))
const FtthDailyReportPage = lazy(() => import('@/pages/FtthDailyReportPage'))
const BarcodeLabelsPage = lazy(() => import('@/pages/BarcodeLabelsPage'))
const AuditLogPage = lazy(() => import('@/pages/AuditLogPage'))
const CompaniesPage = lazy(() => import('@/pages/CompaniesPage'))
const SalesInvoicePrintPage = lazy(() => import('@/pages/SalesInvoicePrintPage'))
const SalesQuotePrintPage = lazy(() => import('@/pages/SalesQuotePrintPage'))
const SalesOrderPrintPage = lazy(() => import('@/pages/SalesOrderPrintPage'))
const PrintInvoicePrintPage = lazy(() => import('@/pages/PrintInvoicePrintPage'))
const VoucherPrintPage = lazy(() => import('@/pages/VoucherPrintPage'))
const PurchaseInvoicePrintPage = lazy(() => import('@/pages/PurchaseInvoicePrintPage'))
const PartnerStatementPrintPage = lazy(() => import('@/pages/PartnerStatementPrintPage'))
const FtthDailyReportPrintPage = lazy(() => import('@/pages/FtthDailyReportPrintPage'))
const ExpensesPrintPage = lazy(() => import('@/pages/ExpensesPrintPage'))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false },
  },
})

function RouteFallback() {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3 p-8">
      <div className="h-10 w-10 animate-pulse rounded-xl bg-teal/20" />
      <div className="skeleton h-3 w-36" />
      <div className="skeleton h-3 w-24" />
      <p className="text-sm text-teal">{t('common.loading')}</p>
    </div>
  )
}

function BootstrapLocale() {
  useEffect(() => {
    if (localStorage.getItem('fa_lang')) return
    void api
      .get('/public/bootstrap')
      .then((res) => {
        const locale = res.data?.data?.default_locale as string | undefined
        if (locale) applyDefaultLocale(locale)
      })
      .catch(() => {
        /* keep fallback ar */
      })
  }, [])

  return null
}

function HomeRoute() {
  const { user } = useAuth()
  if (isWarehouseManager(user) || isPriceViewerOnly(user) || (user && !user.permissions.includes('dashboard.view'))) {
    return <Navigate to={landingPathForUser(user)} replace />
  }
  return <DashboardPage />
}

function WarehouseManagerRoute({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  if (loading || !user) return null
  return isWarehouseManager(user) ? children : <Navigate to="/" replace />
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <BootstrapLocale />
        <BrowserRouter>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/print/sales-invoices/:id" element={<SalesInvoicePrintPage />} />
              <Route path="/print/sales-quotes/:id" element={<SalesQuotePrintPage />} />
              <Route path="/print/sales-orders/:id" element={<SalesOrderPrintPage />} />
              <Route path="/print/print-invoices/:id" element={<PrintInvoicePrintPage />} />
              <Route path="/print/vouchers" element={<VoucherPrintPage />} />
              <Route path="/print/purchase-invoices/:id" element={<PurchaseInvoicePrintPage />} />
              <Route path="/print/customers/:id/statement" element={<PartnerStatementPrintPage kind="customers" />} />
              <Route path="/print/suppliers/:id/statement" element={<PartnerStatementPrintPage kind="suppliers" />} />
              <Route path="/print/ftth-daily-reports/:id" element={<FtthDailyReportPrintPage />} />
              <Route path="/print/expenses" element={<ExpensesPrintPage />} />
              <Route element={<AppLayout />}>
                <Route index element={<HomeRoute />} />
                <Route
                  path="warehouse-dashboard"
                  element={
                    <WarehouseManagerRoute>
                      <WarehouseDashboardPage />
                    </WarehouseManagerRoute>
                  }
                />
                <Route path="accounts" element={<AccountsPage />} />
                <Route path="journal-entries" element={<JournalEntriesPage />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="sales" element={<SalesPage />} />
                <Route path="quotes" element={<QuotesPage />} />
                <Route path="price-lists" element={<PriceListsPage />} />
                <Route path="print-invoices" element={<PrintInvoicesPage />} />
                <Route path="vouchers" element={<VouchersPage />} />
                <Route path="purchases" element={<PurchasesPage />} />
                <Route path="warehouse" element={<WarehousePage />} />
                <Route path="warehouse-approvals" element={<WarehouseApprovalsPage />} />
                <Route path="partners" element={<PartnersPage />} />
                <Route path="cash-banks" element={<CashBanksPage />} />
                <Route path="expenses" element={<ExpensesPage />} />
                <Route path="profit-distributions" element={<ProfitDistributionsPage />} />
                <Route path="hr" element={<HrPage />} />
                <Route path="reports" element={<ReportsPage />} />
                <Route path="ftth-daily-report" element={<FtthDailyReportPage />} />
                <Route path="barcodes" element={<BarcodeLabelsPage />} />
                <Route path="audit-log" element={<AuditLogPage />} />
                <Route path="companies" element={<CompaniesPage />} />
              </Route>
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  )
}
