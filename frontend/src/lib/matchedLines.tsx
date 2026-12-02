import type { ReactNode } from 'react'

export type MatchedProductLine = {
  line_no: number
  product_id?: number
  product_name?: string | null
  sku?: string | null
  brand?: string | null
  model?: string | null
}

export function productMatchesSearchTerm(
  product: {
    name?: string | null
    sku?: string | null
    barcode?: string | null
    brand?: string | null
    model?: string | null
    description?: string | null
  } | null | undefined,
  term: string,
): boolean {
  const needle = term.trim().toLowerCase()
  if (!needle || !product) return false
  const hay = [product.name, product.sku, product.barcode, product.brand, product.model, product.description]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return hay.includes(needle)
}

export function matchedLinesLabel(lines?: MatchedProductLine[] | null): string | null {
  if (!lines?.length) return null
  const nos = lines.map((l) => l.line_no).filter((n) => Number.isFinite(n))
  if (!nos.length) return null
  return nos.length === 1 ? `بند ${nos[0]}` : `بنود ${nos.join('، ')}`
}

export function MatchedLinesBadge({
  lines,
  className = '',
}: {
  lines?: MatchedProductLine[] | null
  className?: string
}): ReactNode {
  const label = matchedLinesLabel(lines)
  if (!label) return null
  const title = lines
    ?.map((l) => `#${l.line_no} ${l.product_name || l.sku || ''}`.trim())
    .join(' · ')
  return (
    <span
      className={`inline-flex items-center rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900 ${className}`}
      title={title}
    >
      {label}
    </span>
  )
}
