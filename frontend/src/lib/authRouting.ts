import type { User } from '@/types'

export function isWarehouseManager(user: User | null | undefined): boolean {
  return !!user?.roles.includes('warehouse_manager') && !user.roles.includes('admin')
}

function hasOperationalPermission(user: User): boolean {
  const perms = user.permissions ?? []
  return perms.some((p) => {
    if (p.startsWith('price_lists.')) return false
    if (p === 'dashboard.view') return false
    return true
  })
}

/** Price-list-only users (view role) — no main dashboard. */
export function isPriceViewerOnly(user: User | null | undefined): boolean {
  if (!user || user.roles.includes('admin')) return false
  // Extra grants (e.g. sales.orders.edit) mean this is no longer a price-list-only account.
  if (hasOperationalPermission(user)) return false
  if (user.roles.includes('price_viewer')) return true
  const perms = user.permissions ?? []
  const canSeePrices = perms.includes('price_lists.view') || perms.includes('price_lists.manage')
  const canSeeDashboard = perms.includes('dashboard.view')
  return canSeePrices && !canSeeDashboard
}

export function canAccessSales(user: User | null | undefined): boolean {
  if (!user) return false
  const perms = user.permissions ?? []
  return (
    perms.includes('sales.view')
    || perms.includes('sales.manage')
    || perms.includes('sales.orders.edit')
    || perms.includes('sales.invoices.edit')
  )
}

export function landingPathForUser(user: User | null | undefined): string {
  if (isWarehouseManager(user)) return '/warehouse-dashboard'
  if (isPriceViewerOnly(user)) return '/price-lists'
  if (user && !user.permissions.includes('dashboard.view') && canAccessSales(user)) {
    return user.permissions.includes('sales.orders.edit') && !user.permissions.includes('sales.view')
      ? '/sales?tab=orders'
      : '/sales'
  }
  return '/'
}
