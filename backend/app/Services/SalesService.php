<?php

namespace App\Services;

use App\Models\Account;
use App\Models\Customer;
use App\Models\JournalEntry;
use App\Models\Product;
use App\Models\Receipt;
use App\Models\SalesInvoice;
use App\Models\SalesInvoiceLine;
use App\Models\SalesOrder;
use App\Models\PrintInvoice;
use App\Models\SalesQuote;
use App\Models\ReceiptAllocation;
use App\Models\SalesReturn;
use App\Models\SalesReturnAllocation;
use App\Models\SalesReturnLine;
use App\Models\Setting;
use App\Models\CashBox;
use App\Models\StockMovement;
use App\Models\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

class SalesService
{
    /** Same-day ordering so a statement reads invoice → return → collection. */
    protected const STATEMENT_ORDER = ['invoice' => 1, 'return' => 2, 'receipt' => 3];

    public function __construct(
        protected JournalEntryService $journals,
        protected InventoryService $inventory,
        protected AuditLogger $audit,
        protected CurrencyService $currencies,
        protected CashService $cash,
    ) {}

    public function createInvoice(array $data, array $lines, User $user): SalesInvoice
    {
        return DB::transaction(function () use ($data, $lines, $user) {
            [$subtotal, $tax, , $normalized] = $this->normalizeSalesLines($lines);
            $discount = $this->normalizeDiscountAmount($data['discount_amount'] ?? 0, $subtotal);
            $total = round($subtotal - $discount + $tax, 2);

            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? null,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null,
                $data['invoice_date'] ?? null,
            );

            [$paymentType, $intendedPaid, $cashBoxId, $paymentSplits] = $this->normalizePaymentTerms(
                $data,
                $total,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                $data['invoice_date'] ?? null,
            );

            if (($data['status'] ?? 'draft') === 'posted') {
                // Credit limit applies to the unpaid remainder, expressed in base currency.
                $this->assertCustomerCreditLimit(
                    (int) $data['customer_id'],
                    round(max(0, $total - $intendedPaid) * (float) $fx['exchange_rate'], 2)
                );
            }

            $warehouseId = $this->resolveWarehouseId(isset($data['warehouse_id']) ? (int) $data['warehouse_id'] : null);
            $customerBranchId = Customer::query()->whereKey($data['customer_id'])->value('branch_id');
            $branchId = $this->resolveSalesBranchId(
                isset($data['branch_id']) ? (int) $data['branch_id'] : null,
                $warehouseId,
                $customerBranchId ? (int) $customerBranchId : null,
            );

            $invoice = SalesInvoice::query()->create([
                'invoice_number' => $this->nextNumber('SI'),
                'e_invoice_uuid' => (string) Str::uuid(),
                'invoice_date' => $data['invoice_date'],
                'customer_id' => $data['customer_id'],
                'warehouse_id' => $warehouseId,
                'cash_box_id' => $cashBoxId,
                'payment_splits' => $paymentSplits !== [] ? $paymentSplits : null,
                'branch_id' => $branchId,
                'sales_order_id' => $data['sales_order_id'] ?? null,
                'status' => 'draft',
                'payment_type' => $paymentType,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'discount_amount' => $discount,
                'tax_amount' => $tax,
                'total' => $total,
                'paid_amount' => 0,
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            foreach ($normalized as $line) {
                $invoice->lines()->create($line);
            }

            if (($data['status'] ?? 'draft') === 'posted') {
                return $this->postInvoice($invoice, $user, $intendedPaid);
            }

            // Persist intended paid for draft partials/cash until posting.
            if (in_array($paymentType, ['cash', 'partial'], true)) {
                $invoice->update(['paid_amount' => $intendedPaid]);
            }

            return $invoice->load(['lines.product.unit', 'customer', 'warehouse', 'branch', 'cashBox', 'attachments']);
        });
    }

    public function postInvoice(SalesInvoice $invoice, User $user, ?float $intendedPaidOverride = null): SalesInvoice
    {
        if ($invoice->status === 'posted') {
            throw ValidationException::withMessages(['status' => ['الفاتورة مرحّلة مسبقاً.']]);
        }

        $posted = DB::transaction(function () use ($invoice, $user, $intendedPaidOverride) {
            $invoice->load(['lines.product.unit', 'customer']);

            if ($invoice->lines->isEmpty()) {
                throw ValidationException::withMessages(['lines' => ['الفاتورة بلا بنود.']]);
            }

            if (! $invoice->warehouse_id) {
                throw ValidationException::withMessages(['warehouse_id' => ['يجب تحديد المخزن قبل الترحيل.']]);
            }

            $paymentType = $invoice->payment_type ?: 'credit';
            $intendedPaid = $intendedPaidOverride;
            if ($intendedPaid === null) {
                $intendedPaid = match ($paymentType) {
                    'cash' => (float) $invoice->total,
                    'partial' => (float) $invoice->paid_amount,
                    default => 0.0,
                };
            }

            // Unpaid credit sales must never create a cash receipt.
            if ($paymentType === 'credit') {
                $intendedPaid = 0.0;
            }

            // Reset paid_amount before auto-receipt increments it.
            $invoice->update(['paid_amount' => 0]);

            // Base currency, otherwise a foreign-currency total is measured against a base-currency limit.
            $this->assertCustomerCreditLimit(
                (int) $invoice->customer_id,
                round(max(0, (float) $invoice->total - $intendedPaid) * (float) ($invoice->exchange_rate ?: 1), 2)
            );

            $customer = $invoice->customer;
            $arAccount = $customer->account_id
                ? Account::query()->findOrFail($customer->account_id)
                : Account::query()->where('code', '1103')->firstOrFail();
            $salesAccount = Account::query()->where('code', '4101')->firstOrFail();
            $discountAccount = Account::query()->where('code', '4104')->firstOrFail();
            $vatAccount = Account::query()->where('code', '2102')->firstOrFail();
            $cogsAccount = Account::query()->where('code', '5101')->firstOrFail();
            $inventoryAccount = Account::query()->where('code', '1104')->firstOrFail();

            // decimal:2 casts return strings like "0.00" which are truthy in PHP — never use ?: on them.
            $baseTotal = $this->baseValue($invoice->base_amount, $invoice->total, $invoice->exchange_rate);
            if ($baseTotal < 0) {
                throw ValidationException::withMessages([
                    'total' => ['إجمالي الفاتورة غير صالح.'],
                ]);
            }

            $rate = (float) ($invoice->exchange_rate);
            if ($rate <= 0) {
                $rate = 1.0;
            }
            $baseTax = round((float) $invoice->tax_amount * $rate, 2);
            $baseDiscount = round((float) ($invoice->discount_amount ?? 0) * $rate, 2);
            // Gross sales absorbs FX rounding so the entry always balances against base_amount.
            // Dr AR (net) + Dr Discount = Cr Sales (gross) + Cr VAT
            $baseGrossSales = round($baseTotal - $baseTax + $baseDiscount, 2);

            $glLines = [
                ['account_id' => $arAccount->id, 'debit' => $baseTotal, 'credit' => 0, 'memo' => 'فاتورة '.$invoice->invoice_number],
                ['account_id' => $salesAccount->id, 'debit' => 0, 'credit' => $baseGrossSales],
            ];

            if ($baseDiscount > 0) {
                $glLines[] = [
                    'account_id' => $discountAccount->id,
                    'debit' => $baseDiscount,
                    'credit' => 0,
                    'memo' => 'حسم فاتورة '.$invoice->invoice_number,
                ];
            }

            if ($baseTax > 0) {
                $glLines[] = ['account_id' => $vatAccount->id, 'debit' => 0, 'credit' => $baseTax];
            }

            $cogsTotal = 0.0;
            foreach ($invoice->lines as $line) {
                // When allow_negative_stock is on, sales may oversell; transfers still enforce stock.
                if (! Setting::allowNegativeStock()) {
                    $this->inventory->assertSufficientStock(
                        (int) $invoice->warehouse_id,
                        (int) $line->product_id,
                        (float) $line->quantity,
                        $line->batch_no,
                        $line->product
                    );
                }

                $resolvedBatch = $this->inventory->resolveOutboundBatch(
                    (int) $invoice->warehouse_id,
                    $line->product,
                    (float) $line->quantity,
                    $line->batch_no
                );

                // COGS uses line cost_price (from product.cost_price at invoice create).
                // Unknown/zero cost → omit COGS/inventory GL lines; AR/Sales still post. Later purchase sets cost via MAC.
                $cost = round((float) $line->quantity * (float) $line->cost_price, 2);
                if ($cost > 0) {
                    $cogsTotal += $cost;
                }

                $movement = $this->inventory->adjustStock(
                    $invoice->warehouse_id,
                    $line->product_id,
                    -((float) $line->quantity),
                    'out',
                    $user,
                    [
                        'movement_date' => $invoice->invoice_date->toDateString(),
                        'unit_cost' => $line->cost_price,
                        'batch_no' => $resolvedBatch ?? $line->batch_no,
                        'serial_no' => $line->serial_no,
                        'reference_type' => $invoice::class,
                        'reference_id' => $invoice->id,
                        'notes' => 'صرف مبيعات '.$invoice->invoice_number,
                        'allow_negative' => Setting::allowNegativeStock(),
                    ]
                );

                $actualBatch = $movement->batch_no ?? $resolvedBatch;
                if ($line->product->track_batch && $actualBatch && $actualBatch !== $line->batch_no) {
                    $line->update(['batch_no' => $actualBatch]);
                }
            }

            if ($cogsTotal > 0) {
                $glLines[] = ['account_id' => $cogsAccount->id, 'debit' => $cogsTotal, 'credit' => 0];
                $glLines[] = ['account_id' => $inventoryAccount->id, 'debit' => 0, 'credit' => $cogsTotal];
            }

            // Zero-total (free) invoices may have no AR/Sales lines left after filtering.
            // Still post the document and stock movements; create a journal only when there are real amounts (e.g. COGS or discount).
            $glLines = $this->nonzeroGlLines($glLines);
            $entryId = null;
            if (count($glLines) >= 2) {
                $entry = $this->journals->create([
                    'entry_date' => $invoice->invoice_date->toDateString(),
                    'branch_id' => $this->resolveSalesBranchId($invoice->branch_id, $invoice->warehouse_id, $invoice->customer?->branch_id),
                    'description' => 'ترحيل فاتورة مبيعات '.$invoice->invoice_number,
                    'reference' => $invoice->invoice_number,
                    'status' => 'posted',
                ], $glLines, $user);
                $entryId = $entry->id;
            } elseif (count($glLines) === 1) {
                throw ValidationException::withMessages([
                    'details' => ['تعذّر بناء قيد اليومية للفاتورة (أسطر غير متوازنة).'],
                ]);
            }

            $invoice->update([
                'status' => 'posted',
                'journal_entry_id' => $entryId,
                'posted_at' => now(),
            ]);

            if ($intendedPaid > 0) {
                $this->createAutoReceiptsForInvoice($invoice, $user, $intendedPaid);
            }

            $this->audit->log($user, 'sales_invoice.posted', $invoice);

            return $invoice->fresh(['lines.product.unit', 'customer', 'warehouse', 'branch', 'cashBox', 'journalEntry', 'attachments']);
        });

        BackupTrigger::requestAfterInvoice('sales_invoice');

        return $posted;
    }

    /**
     * Safely update a sales invoice.
     * Draft: rewrite header/lines only.
     * Posted: reverse stock + GL + linked receipts, rewrite, then re-post so final balances stay consistent.
     */
    public function updateInvoice(SalesInvoice $invoice, array $data, array $lines, User $user): SalesInvoice
    {
        return DB::transaction(function () use ($invoice, $data, $lines, $user) {
            $wasPosted = $invoice->status === 'posted';
            if (! in_array($invoice->status, ['draft', 'posted'], true)) {
                throw ValidationException::withMessages([
                    'status' => ['لا يمكن تعديل هذه الفاتورة بحالتها الحالية.'],
                ]);
            }

            if ($wasPosted) {
                $this->unpostInvoice($invoice, $user);
                $invoice->refresh();
            }

            [$subtotal, $tax, , $normalized] = $this->normalizeSalesLines($lines);
            $discount = $this->normalizeDiscountAmount($data['discount_amount'] ?? 0, $subtotal);
            $total = round($subtotal - $discount + $tax, 2);

            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? $invoice->currency,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : (float) $invoice->exchange_rate,
                $data['invoice_date'] ?? $invoice->invoice_date?->toDateString(),
            );

            [$paymentType, $intendedPaid, $cashBoxId, $paymentSplits] = $this->normalizePaymentTerms(
                $data,
                $total,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                $data['invoice_date'] ?? $invoice->invoice_date?->toDateString(),
            );

            $wantPosted = ($data['status'] ?? ($wasPosted ? 'posted' : 'draft')) === 'posted';
            if ($wantPosted) {
                $this->assertCustomerCreditLimit(
                    (int) ($data['customer_id'] ?? $invoice->customer_id),
                    round(max(0, $total - $intendedPaid) * (float) $fx['exchange_rate'], 2)
                );
            }

            $warehouseId = $this->resolveWarehouseId(
                array_key_exists('warehouse_id', $data)
                    ? (isset($data['warehouse_id']) ? (int) $data['warehouse_id'] : null)
                    : ($invoice->warehouse_id ? (int) $invoice->warehouse_id : null)
            );
            $customerId = (int) ($data['customer_id'] ?? $invoice->customer_id);
            $customerBranchId = Customer::query()->whereKey($customerId)->value('branch_id');
            $branchId = $this->resolveSalesBranchId(
                array_key_exists('branch_id', $data)
                    ? (isset($data['branch_id']) ? (int) $data['branch_id'] : null)
                    : ($invoice->branch_id ? (int) $invoice->branch_id : null),
                $warehouseId,
                $customerBranchId ? (int) $customerBranchId : null,
            );

            $invoice->update([
                'invoice_date' => $data['invoice_date'] ?? $invoice->invoice_date,
                'customer_id' => $customerId,
                'warehouse_id' => $warehouseId,
                'cash_box_id' => $cashBoxId,
                'payment_splits' => $paymentSplits !== [] ? $paymentSplits : null,
                'branch_id' => $branchId,
                'payment_type' => $paymentType,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'discount_amount' => $discount,
                'tax_amount' => $tax,
                'total' => $total,
                'paid_amount' => in_array($paymentType, ['cash', 'partial'], true) ? $intendedPaid : 0,
                'notes' => array_key_exists('notes', $data) ? $data['notes'] : $invoice->notes,
                'status' => 'draft',
                'journal_entry_id' => null,
                'posted_at' => null,
            ]);

            $invoice->lines()->delete();
            foreach ($normalized as $line) {
                $invoice->lines()->create($line);
            }

            if ($wantPosted) {
                return $this->postInvoice($invoice->fresh(['lines.product.unit', 'customer']), $user, $intendedPaid);
            }

            $this->audit->log($user, 'sales_invoice.updated', $invoice);

            return $invoice->fresh(['lines.product.unit', 'customer', 'warehouse', 'branch', 'cashBox', 'attachments']);
        });
    }

    /**
     * Reverse posting side effects so the invoice can be edited safely.
     */
    protected function unpostInvoice(SalesInvoice $invoice, User $user): void
    {
        if ($invoice->status !== 'posted') {
            return;
        }

        $linkedReturns = SalesReturn::query()
            ->where('sales_invoice_id', $invoice->id)
            ->whereIn('status', ['draft', 'posted'])
            ->count();
        if ($linkedReturns > 0) {
            throw ValidationException::withMessages([
                'status' => ['لا يمكن تعديل فاتورة مرتبطة بمرتجع. احذف/ألغِ المرتجع أولاً أو أنشئ فاتورة جديدة.'],
            ]);
        }

        $invoice->load(['receipts', 'lines']);

        foreach ($invoice->receipts()->where('status', 'posted')->lockForUpdate()->get() as $receipt) {
            if ($receipt->journal_entry_id) {
                $entry = JournalEntry::query()->find($receipt->journal_entry_id);
                if ($entry && $entry->status === 'posted') {
                    $this->journals->void($entry);
                }
            }
            $receipt->update(['status' => 'void', 'journal_entry_id' => null]);
        }

        $movements = StockMovement::query()
            ->where('reference_type', $invoice::class)
            ->where('reference_id', $invoice->id)
            ->orderByDesc('id')
            ->get();

        foreach ($movements as $movement) {
            $qty = (float) $movement->quantity;
            if (abs($qty) < 0.0001) {
                continue;
            }
            // Original sales post stores negative qty (out); reverse restores stock (in).
            $this->inventory->adjustStock(
                (int) $movement->warehouse_id,
                (int) $movement->product_id,
                -$qty,
                $qty < 0 ? 'in' : 'out',
                $user,
                [
                    'movement_date' => now()->toDateString(),
                    'unit_cost' => $movement->unit_cost,
                    'batch_no' => $movement->batch_no,
                    'serial_no' => $movement->serial_no,
                    'reference_type' => $invoice::class,
                    'reference_id' => $invoice->id,
                    'notes' => 'عكس ترحيل فاتورة مبيعات '.$invoice->invoice_number,
                ]
            );
        }

        if ($invoice->journal_entry_id) {
            $entry = JournalEntry::query()->find($invoice->journal_entry_id);
            if ($entry && $entry->status === 'posted') {
                $this->journals->void($entry);
            }
        }

        $invoice->update([
            'status' => 'draft',
            'journal_entry_id' => null,
            'posted_at' => null,
            'paid_amount' => 0,
        ]);

        $this->audit->log($user, 'sales_invoice.unposted', $invoice);
    }

    /**
     * @return array{0: string, 1: float, 2: ?int, 3: list<array<string, mixed>>}
     */
    protected function normalizePaymentTerms(
        array $data,
        float $total,
        ?string $currency = null,
        ?float $invoiceExchangeRate = null,
        ?string $asOf = null,
    ): array {
        $paymentType = strtolower((string) ($data['payment_type'] ?? 'credit'));
        if (! in_array($paymentType, ['cash', 'credit', 'partial'], true)) {
            throw ValidationException::withMessages(['payment_type' => ['نوع الدفع غير صالح.']]);
        }

        // Free / zero-total documents: nothing to collect — treat as credit.
        if (round($total, 2) <= 0) {
            return ['credit', 0.0, null, []];
        }

        // Credit (آجل) never touches cash: ignore cash_box / paid_amount / payments.
        if ($paymentType === 'credit') {
            return ['credit', 0.0, null, []];
        }

        $docCurrency = strtoupper((string) ($currency ?: ($data['currency'] ?? $this->currencies->baseCurrency())));
        $invRate = $invoiceExchangeRate !== null && $invoiceExchangeRate > 0
            ? (float) $invoiceExchangeRate
            : ($docCurrency === $this->currencies->baseCurrency() ? 1.0 : (float) ($data['exchange_rate'] ?? 0));

        $rawPayments = $data['payments'] ?? null;
        if (is_array($rawPayments) && $rawPayments !== []) {
            return $this->normalizeMultiCurrencyPayments(
                $rawPayments,
                $paymentType,
                $total,
                $docCurrency,
                $invRate,
                $asOf,
            );
        }

        $cashBoxId = isset($data['cash_box_id']) && $data['cash_box_id'] !== '' && $data['cash_box_id'] !== null
            ? (int) $data['cash_box_id']
            : null;

        if (in_array($paymentType, ['cash', 'partial'], true) && ! $cashBoxId) {
            $cashBoxId = $this->cash->resolveDefaultCashBoxId(null, $docCurrency);
        }

        $intendedPaid = match ($paymentType) {
            'cash' => $total,
            'partial' => round((float) ($data['paid_amount'] ?? 0), 2),
            default => 0.0,
        };

        if ($paymentType === 'partial') {
            if ($intendedPaid <= 0 || $intendedPaid >= $total) {
                throw ValidationException::withMessages([
                    'paid_amount' => ['دفعة من المبلغ يجب أن تكون أكبر من صفر وأقل من إجمالي الفاتورة.'],
                ]);
            }
        }

        if (in_array($paymentType, ['cash', 'partial'], true) && ! $cashBoxId) {
            throw ValidationException::withMessages([
                'cash_box_id' => ['يجب تحديد صندوق بعملة '.$docCurrency.' عند الدفع نقداً أو بدفعة جزئية.'],
            ]);
        }

        if ($cashBoxId) {
            $this->cash->assertCashBoxCurrency($cashBoxId, $docCurrency);
        }

        return [$paymentType, $intendedPaid, $cashBoxId, []];
    }

    /**
     * Multi-currency payment lines on one invoice (e.g. USD + SYP with FX at payment time).
     *
     * @param  list<array<string, mixed>>  $rawPayments
     * @return array{0: string, 1: float, 2: ?int, 3: list<array<string, mixed>>}
     */
    protected function normalizeMultiCurrencyPayments(
        array $rawPayments,
        string $paymentType,
        float $total,
        string $invoiceCurrency,
        float $invoiceExchangeRate,
        ?string $asOf,
    ): array {
        $splits = [];
        $paidInInvoice = 0.0;

        foreach (array_values($rawPayments) as $i => $p) {
            if (! is_array($p)) {
                continue;
            }
            $amount = round((float) ($p['amount'] ?? 0), 2);
            if ($amount <= 0) {
                continue;
            }

            $payCurrency = strtoupper((string) ($p['currency'] ?? $invoiceCurrency));
            $payRate = isset($p['exchange_rate']) && (float) $p['exchange_rate'] > 0
                ? (float) $p['exchange_rate']
                : null;
            $fx = $this->currencies->resolveDocumentFx($amount, $payCurrency, $payRate, $asOf);

            if (isset($p['base_amount']) && (float) $p['base_amount'] > 0) {
                $fx['base_amount'] = round((float) $p['base_amount'], 2);
                if ($fx['currency'] !== $this->currencies->baseCurrency() && $amount > 0) {
                    $fx['exchange_rate'] = round($fx['base_amount'] / $amount, 8);
                }
            }

            $boxId = isset($p['cash_box_id']) && $p['cash_box_id'] !== '' && $p['cash_box_id'] !== null
                ? (int) $p['cash_box_id']
                : $this->cash->resolveDefaultCashBoxId(null, $fx['currency']);

            if (! $boxId) {
                throw ValidationException::withMessages([
                    "payments.$i.cash_box_id" => ['يجب تحديد صندوق بعملة '.$fx['currency'].' لهذه الدفعة.'],
                ]);
            }

            $this->cash->assertCashBoxCurrency($boxId, $fx['currency']);

            $applied = $this->amountInInvoiceCurrency(
                $amount,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                (float) $fx['base_amount'],
                $invoiceCurrency,
                $invoiceExchangeRate,
            );

            $paidInInvoice = round($paidInInvoice + $applied, 2);
            $splits[] = [
                'amount' => $amount,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'cash_box_id' => $boxId,
                'applied_in_invoice' => $applied,
            ];
        }

        if ($splits === []) {
            throw ValidationException::withMessages([
                'payments' => ['أضف دفعة واحدة على الأقل بمبلغ أكبر من صفر.'],
            ]);
        }

        if ($paidInInvoice > $total + 0.001) {
            throw ValidationException::withMessages([
                'payments' => ['مجموع الدفعات ('.$paidInInvoice.' '.$invoiceCurrency.') يتجاوز إجمالي الفاتورة ('.$total.').'],
            ]);
        }

        // Derive cash vs partial from the converted sum when multi-currency lines are present.
        if ($paidInInvoice >= $total - 0.001) {
            $resolvedType = 'cash';
            $intendedPaid = $total;
        } else {
            $resolvedType = 'partial';
            $intendedPaid = $paidInInvoice;
            if ($intendedPaid <= 0) {
                throw ValidationException::withMessages([
                    'payments' => ['دفعة من المبلغ يجب أن تكون أكبر من صفر وأقل من إجمالي الفاتورة.'],
                ]);
            }
        }

        // Honor explicit partial when client asked for partial and sum covers full total → still cash.
        if ($paymentType === 'partial' && $resolvedType === 'cash') {
            // Full cover via splits is fine as cash.
        }

        return [$resolvedType, $intendedPaid, (int) $splits[0]['cash_box_id'], $splits];
    }

    protected function amountInInvoiceCurrency(
        float $amount,
        string $payCurrency,
        float $payExchangeRate,
        float $baseAmount,
        string $invoiceCurrency,
        float $invoiceExchangeRate,
    ): float {
        $payCurrency = strtoupper($payCurrency);
        $invoiceCurrency = strtoupper($invoiceCurrency);

        if ($payCurrency === $invoiceCurrency) {
            return round($amount, 2);
        }

        $base = $baseAmount > 0
            ? round($baseAmount, 2)
            : round($amount * ($payExchangeRate > 0 ? $payExchangeRate : 1), 2);

        return $invoiceExchangeRate > 0 ? round($base / $invoiceExchangeRate, 2) : $base;
    }

    /**
     * Create one posted receipt per payment split (or a single legacy receipt).
     */
    protected function createAutoReceiptsForInvoice(SalesInvoice $invoice, User $user, float $intendedPaid): void
    {
        $splits = is_array($invoice->payment_splits) ? $invoice->payment_splits : [];
        $date = $invoice->invoice_date->toDateString();
        $note = 'تحصيل تلقائي لفاتورة '.$invoice->invoice_number;

        if ($splits !== []) {
            foreach ($splits as $i => $split) {
                $amount = round((float) ($split['amount'] ?? 0), 2);
                if ($amount <= 0) {
                    continue;
                }
                $currency = strtoupper((string) ($split['currency'] ?? $invoice->currency));
                $boxId = isset($split['cash_box_id']) ? (int) $split['cash_box_id'] : 0;
                if (! $boxId) {
                    $boxId = (int) ($this->cash->resolveDefaultCashBoxId(null, $currency) ?: 0);
                }
                if (! $boxId) {
                    throw ValidationException::withMessages([
                        "payments.$i.cash_box_id" => ['يجب تحديد صندوق بعملة '.$currency.' عند الدفع.'],
                    ]);
                }

                $this->createReceipt([
                    'receipt_date' => $date,
                    'customer_id' => $invoice->customer_id,
                    'sales_invoice_id' => $invoice->id,
                    'branch_id' => $invoice->branch_id,
                    'cash_box_id' => $boxId,
                    'method' => 'cash',
                    'amount' => $amount,
                    'currency' => $currency,
                    'exchange_rate' => isset($split['exchange_rate']) ? (float) $split['exchange_rate'] : null,
                    'base_amount' => isset($split['base_amount']) ? (float) $split['base_amount'] : null,
                    'status' => 'posted',
                    'notes' => count($splits) > 1
                        ? $note.' — دفعة '.($i + 1).' ('.$currency.')'
                        : $note,
                ], $user);
            }

            if (! $invoice->cash_box_id && isset($splits[0]['cash_box_id'])) {
                $invoice->update(['cash_box_id' => (int) $splits[0]['cash_box_id']]);
            }

            return;
        }

        $cashBoxId = $invoice->cash_box_id
            ? (int) $invoice->cash_box_id
            : $this->cash->resolveDefaultCashBoxId(null, $invoice->currency);

        if (! $cashBoxId) {
            throw ValidationException::withMessages([
                'cash_box_id' => ['يجب تحديد صندوق بعملة '.$invoice->currency.' عند الدفع نقداً أو بدفعة جزئية.'],
            ]);
        }

        $this->cash->assertCashBoxCurrency($cashBoxId, $invoice->currency);

        if (! $invoice->cash_box_id) {
            $invoice->update(['cash_box_id' => $cashBoxId]);
        }

        $this->createReceipt([
            'receipt_date' => $date,
            'customer_id' => $invoice->customer_id,
            'sales_invoice_id' => $invoice->id,
            'branch_id' => $invoice->branch_id,
            'cash_box_id' => $cashBoxId,
            'method' => 'cash',
            'amount' => $intendedPaid,
            'currency' => $invoice->currency,
            'exchange_rate' => $invoice->exchange_rate,
            'status' => 'posted',
            'notes' => $note,
        ], $user);
    }

    public function customerBalance(Customer $customer): float
    {
        return (float) $this->customerStatement($customer)['balance'];
    }

    public function createReturn(array $data, array $lines, User $user): SalesReturn
    {
        return DB::transaction(function () use ($data, $lines, $user) {
            $total = 0;
            $normalized = [];
            foreach ($lines as $line) {
                $lineTotal = round((float) $line['quantity'] * (float) $line['unit_price'], 2);
                $total += $lineTotal;
                $normalized[] = [
                    'product_id' => $line['product_id'],
                    'quantity' => $line['quantity'],
                    'unit_price' => $line['unit_price'],
                    'line_total' => $lineTotal,
                    'batch_no' => $line['batch_no'] ?? null,
                    'serial_no' => $line['serial_no'] ?? null,
                ];
            }

            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? null,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null,
                $data['return_date'] ?? null,
            );

            $ret = SalesReturn::query()->create([
                'return_number' => $this->nextNumber('SR'),
                'return_date' => $data['return_date'],
                'customer_id' => $data['customer_id'],
                'sales_invoice_id' => $data['sales_invoice_id'] ?? null,
                'warehouse_id' => $data['warehouse_id'] ?? null,
                'status' => 'draft',
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'total' => $total,
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            foreach ($normalized as $line) {
                $ret->lines()->create($line);
            }

            if (($data['status'] ?? 'draft') === 'posted') {
                return $this->postReturn($ret, $user);
            }

            return $ret->load(['lines.product', 'customer', 'warehouse', 'invoice']);
        });
    }

    public function postReturn(SalesReturn $ret, User $user): SalesReturn
    {
        if ($ret->status === 'posted') {
            throw ValidationException::withMessages(['status' => ['المرتجع مرحّل مسبقاً.']]);
        }

        return DB::transaction(function () use ($ret, $user) {
            $ret->load(['lines.product', 'customer']);
            $customer = $ret->customer;
            $ar = $customer->account_id
                ? Account::query()->findOrFail($customer->account_id)
                : Account::query()->where('code', '1103')->firstOrFail();
            $sales = Account::query()->where('code', '4101')->firstOrFail();

            $baseAmount = $this->baseValue($ret->base_amount, $ret->total, $ret->exchange_rate);
            if ($baseAmount <= 0) {
                throw ValidationException::withMessages([
                    'total' => ['لا يمكن ترحيل مرتجع بمبلغ صفر.'],
                ]);
            }

            $glLines = [
                ['account_id' => $sales->id, 'debit' => $baseAmount, 'credit' => 0],
                ['account_id' => $ar->id, 'debit' => 0, 'credit' => $baseAmount],
            ];

            // Returned goods come back into stock, so inventory and COGS must be reversed too.
            $returnedCost = $ret->warehouse_id ? $this->returnedGoodsCost($ret) : 0.0;

            if ($returnedCost > 0) {
                $inventoryAccount = Account::query()->where('code', '1104')->firstOrFail();
                $cogsAccount = Account::query()->where('code', '5101')->firstOrFail();
                $glLines[] = ['account_id' => $inventoryAccount->id, 'debit' => $returnedCost, 'credit' => 0, 'memo' => 'إرجاع تكلفة بضاعة'];
                $glLines[] = ['account_id' => $cogsAccount->id, 'debit' => 0, 'credit' => $returnedCost, 'memo' => 'عكس تكلفة البضاعة المباعة'];
            }

            $glLines = $this->nonzeroGlLines($glLines);

            $entry = $this->journals->create([
                'entry_date' => $ret->return_date->toDateString(),
                'branch_id' => $this->resolveSalesBranchId($ret->customer?->branch_id, $ret->warehouse_id, $ret->customer?->branch_id),
                'description' => 'مرتجع مبيعات '.$ret->return_number,
                'reference' => $ret->return_number,
                'status' => 'posted',
            ], $glLines, $user);

            if ($ret->warehouse_id) {
                foreach ($ret->lines as $line) {
                    $this->inventory->adjustStock(
                        $ret->warehouse_id,
                        $line->product_id,
                        (float) $line->quantity,
                        'in',
                        $user,
                        [
                            'movement_date' => $ret->return_date->toDateString(),
                            'unit_cost' => $this->returnedUnitCost($ret, $line),
                            'reference_type' => $ret::class,
                            'reference_id' => $ret->id,
                            'journal_entry_id' => $entry->id,
                            'notes' => 'مرتجع مبيعات '.$ret->return_number,
                        ]
                    );
                }
            }

            $ret->update(['status' => 'posted', 'journal_entry_id' => $entry->id]);

            // AR credit is already in GL; allocate to open invoices (FIFO) and
            // refund leftover cash when the source invoice was cash-settled.
            $this->settleReturnCredit($ret->fresh(['customer', 'invoice']), $user);

            return $ret->fresh(['lines.product', 'customer', 'allocations.invoice', 'cashBox']);
        });
    }

    /**
     * Apply return credit to unpaid invoices (linked first, then FIFO by date),
     * then cash-refund any leftover when the source sale was cash-paid.
     *
     * Idempotent: only settles total − applied_amount − refund_amount.
     */
    public function settleReturnCredit(SalesReturn $ret, User $user): SalesReturn
    {
        if ($ret->status !== 'posted') {
            throw ValidationException::withMessages(['status' => ['يجب ترحيل المرتجع قبل تسوية رصيده.']]);
        }

        return DB::transaction(function () use ($ret, $user) {
            $ret = SalesReturn::query()->lockForUpdate()->findOrFail($ret->id);
            $creditLeft = $ret->unallocatedAmount();
            if ($creditLeft <= 0.001) {
                return $ret->fresh(['lines.product', 'customer', 'allocations.invoice', 'cashBox']);
            }

            $applied = 0.0;
            $invoiceIds = [];

            if ($ret->sales_invoice_id) {
                $linked = SalesInvoice::query()->lockForUpdate()->find($ret->sales_invoice_id);
                if ($linked && (int) $linked->customer_id === (int) $ret->customer_id && $linked->status === 'posted') {
                    $slice = $this->applyReturnCreditToInvoice($ret, $linked, $creditLeft);
                    if ($slice > 0) {
                        $applied += $slice;
                        $creditLeft = round($creditLeft - $slice, 2);
                        $invoiceIds[] = (int) $linked->id;
                    }
                }
            }

            if ($creditLeft > 0.001) {
                $open = SalesInvoice::query()
                    ->where('customer_id', $ret->customer_id)
                    ->where('status', 'posted')
                    ->whereRaw('(total - paid_amount) > 0.001')
                    ->when(
                        $ret->currency,
                        fn ($q) => $q->whereRaw('UPPER(COALESCE(currency, ?)) = ?', [
                            $this->currencies->baseCurrency(),
                            strtoupper((string) $ret->currency),
                        ])
                    )
                    ->when($invoiceIds !== [], fn ($q) => $q->whereNotIn('id', $invoiceIds))
                    ->orderBy('invoice_date')
                    ->orderBy('id')
                    ->lockForUpdate()
                    ->get();

                foreach ($open as $invoice) {
                    if ($creditLeft <= 0.001) {
                        break;
                    }
                    $slice = $this->applyReturnCreditToInvoice($ret, $invoice, $creditLeft);
                    if ($slice <= 0) {
                        continue;
                    }
                    $applied += $slice;
                    $creditLeft = round($creditLeft - $slice, 2);
                }
            }

            $refunded = 0.0;
            if ($creditLeft > 0.001 && $this->returnEligibleForCashRefund($ret)) {
                $refunded = $this->refundReturnCredit($ret, $creditLeft, $user);
                $creditLeft = round($creditLeft - $refunded, 2);
            }

            if ($applied > 0 || $refunded > 0) {
                $ret->update([
                    'applied_amount' => round((float) $ret->applied_amount + $applied, 2),
                    'refund_amount' => round((float) $ret->refund_amount + $refunded, 2),
                ]);
            }

            return $ret->fresh(['lines.product', 'customer', 'allocations.invoice', 'cashBox']);
        });
    }

    /**
     * Apply up to $creditLeft (return currency) against one invoice's remaining.
     * Returns the amount consumed from the return credit (return currency).
     */
    protected function applyReturnCreditToInvoice(SalesReturn $ret, SalesInvoice $invoice, float $creditLeft): float
    {
        $remaining = round((float) $invoice->total - (float) $invoice->paid_amount, 2);
        if ($remaining <= 0.001 || $creditLeft <= 0.001) {
            return 0.0;
        }

        $applyOnInvoice = min($remaining, $this->returnCreditInInvoiceCurrency($ret, $invoice, $creditLeft));
        if ($applyOnInvoice <= 0.001) {
            return 0.0;
        }

        $invoice->increment('paid_amount', $applyOnInvoice);

        SalesReturnAllocation::query()->create([
            'sales_return_id' => $ret->id,
            'sales_invoice_id' => $invoice->id,
            'amount' => $applyOnInvoice,
        ]);

        return $this->invoiceAmountInReturnCurrency($ret, $invoice, $applyOnInvoice);
    }

    protected function returnCreditInInvoiceCurrency(SalesReturn $ret, SalesInvoice $invoice, float $creditInReturnCurrency): float
    {
        $retCurrency = strtoupper((string) ($ret->currency ?: $this->currencies->baseCurrency()));
        $invCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));

        if ($retCurrency === $invCurrency) {
            return round($creditInReturnCurrency, 2);
        }

        $creditBase = round($creditInReturnCurrency * (float) ($ret->exchange_rate ?: 1), 2);
        $invRate = (float) ($invoice->exchange_rate ?: 1);

        return $invRate > 0 ? round($creditBase / $invRate, 2) : $creditBase;
    }

    protected function invoiceAmountInReturnCurrency(SalesReturn $ret, SalesInvoice $invoice, float $amountOnInvoice): float
    {
        $retCurrency = strtoupper((string) ($ret->currency ?: $this->currencies->baseCurrency()));
        $invCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));

        if ($retCurrency === $invCurrency) {
            return round($amountOnInvoice, 2);
        }

        $invBase = round($amountOnInvoice * (float) ($invoice->exchange_rate ?: 1), 2);
        $retRate = (float) ($ret->exchange_rate ?: 1);

        return $retRate > 0 ? round($invBase / $retRate, 2) : $invBase;
    }

    /**
     * Cash refund is only auto-posted when the linked source invoice had been
     * collected (cash/partial/receipts). Unpaid credit returns stay as partner credit.
     */
    protected function returnEligibleForCashRefund(SalesReturn $ret): bool
    {
        if (! $ret->sales_invoice_id) {
            return false;
        }

        $invoice = SalesInvoice::query()->with('receipts')->find($ret->sales_invoice_id);
        if (! $invoice || (int) $invoice->customer_id !== (int) $ret->customer_id) {
            return false;
        }

        if (in_array((string) $invoice->payment_type, ['cash', 'partial'], true)) {
            return true;
        }

        if ((float) $invoice->paid_amount > 0.001) {
            return true;
        }

        return $invoice->receipts->where('status', 'posted')->isNotEmpty();
    }

    /**
     * Post cash outflow for leftover return credit: Dr AR / Cr Cash.
     * Returns the refunded amount in return currency.
     */
    protected function refundReturnCredit(SalesReturn $ret, float $amount, User $user): float
    {
        $amount = round($amount, 2);
        if ($amount <= 0.001) {
            return 0.0;
        }

        $cashBoxId = $ret->cash_box_id ? (int) $ret->cash_box_id : null;
        if (! $cashBoxId && $ret->sales_invoice_id) {
            $invoice = SalesInvoice::query()->with(['receipts' => fn ($q) => $q->where('status', 'posted')])->find($ret->sales_invoice_id);
            $cashBoxId = $invoice?->cash_box_id ? (int) $invoice->cash_box_id : null;
            if (! $cashBoxId) {
                $fromReceipt = $invoice?->receipts->first(fn ($r) => $r->cash_box_id);
                $cashBoxId = $fromReceipt?->cash_box_id ? (int) $fromReceipt->cash_box_id : null;
            }
        }
        if (! $cashBoxId) {
            $cashBoxId = $this->cash->resolveDefaultCashBoxId(null, $ret->currency);
        }
        if (! $cashBoxId) {
            throw ValidationException::withMessages([
                'cash_box_id' => ['تعذّر تحديد صندوق لإرجاع نقد المرتجع بعملة '.$ret->currency.'.'],
            ]);
        }

        $this->cash->assertCashBoxCurrency($cashBoxId, $ret->currency);
        $box = CashBox::query()->findOrFail($cashBoxId);
        $cashAccount = $this->cash->resolveCashBoxAccount($box);

        $customer = $ret->customer ?? Customer::query()->findOrFail($ret->customer_id);
        $ar = $customer->account_id
            ? Account::query()->findOrFail($customer->account_id)
            : Account::query()->where('code', '1103')->firstOrFail();

        $rate = (float) ($ret->exchange_rate ?: 1);
        if ($rate <= 0) {
            $rate = 1.0;
        }
        $refundBase = (float) $ret->total > 0 && $ret->base_amount !== null
            ? round((float) $ret->base_amount * ($amount / (float) $ret->total), 2)
            : round($amount * $rate, 2);

        if ($refundBase <= 0) {
            return 0.0;
        }

        $entry = $this->journals->create([
            'entry_date' => $ret->return_date->toDateString(),
            'branch_id' => $this->resolveSalesBranchId($customer->branch_id, $ret->warehouse_id, $customer->branch_id),
            'description' => 'استرداد نقدي لمرتجع مبيعات '.$ret->return_number,
            'reference' => $ret->return_number.'-RF',
            'status' => 'posted',
        ], [
            ['account_id' => $ar->id, 'debit' => $refundBase, 'credit' => 0, 'memo' => 'استرداد مرتجع '.$ret->return_number],
            ['account_id' => $cashAccount->id, 'debit' => 0, 'credit' => $refundBase, 'memo' => 'صرف نقد مرتجع '.$ret->return_number],
        ], $user);

        $ret->update([
            'cash_box_id' => $cashBoxId,
            'refund_journal_entry_id' => $entry->id,
        ]);

        return $amount;
    }

    protected function returnedGoodsCost(SalesReturn $ret): float
    {
        $cost = 0.0;

        foreach ($ret->lines as $line) {
            $cost += round((float) $line->quantity * $this->returnedUnitCost($ret, $line), 2);
        }

        return round($cost, 2);
    }

    /**
     * Cost per unit for returned goods: the cost captured on the original invoice line
     * when the return is linked to an invoice, otherwise the product's current cost.
     */
    protected function returnedUnitCost(SalesReturn $ret, SalesReturnLine $line): float
    {
        if ($ret->sales_invoice_id) {
            $invoiceCost = SalesInvoiceLine::query()
                ->where('sales_invoice_id', $ret->sales_invoice_id)
                ->where('product_id', $line->product_id)
                ->value('cost_price');

            if ($invoiceCost !== null) {
                return (float) $invoiceCost;
            }
        }

        return (float) ($line->product?->cost_price ?? Product::query()->whereKey($line->product_id)->value('cost_price') ?? 0);
    }

    public function createReceipt(array $data, User $user): Receipt
    {
        return DB::transaction(function () use ($data, $user) {
            $amount = (float) $data['amount'];
            $fx = $this->currencies->resolveDocumentFx(
                $amount,
                $data['currency'] ?? null,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null,
                $data['receipt_date'] ?? null,
            );

            // Allow explicit base_amount override (e.g. user entered SYP and converted)
            if (isset($data['base_amount']) && (float) $data['base_amount'] > 0) {
                $fx['base_amount'] = round((float) $data['base_amount'], 2);
                if ($fx['currency'] !== $this->currencies->baseCurrency() && $amount > 0) {
                    $fx['exchange_rate'] = round($fx['base_amount'] / $amount, 8);
                }
            }

            $method = $data['method'] ?? 'cash';
            $cashBoxId = isset($data['cash_box_id']) && $data['cash_box_id'] !== '' && $data['cash_box_id'] !== null
                ? (int) $data['cash_box_id']
                : null;
            $bankId = isset($data['bank_id']) && $data['bank_id'] !== '' && $data['bank_id'] !== null
                ? (int) $data['bank_id']
                : null;

            // Cash stays in the same-currency box — never auto-route into the base USD box.
            if ($method === 'cash' && ! $bankId) {
                if (! $cashBoxId) {
                    $cashBoxId = $this->cash->resolveDefaultCashBoxId(null, $fx['currency']);
                }
                if (! $cashBoxId) {
                    throw ValidationException::withMessages([
                        'cash_box_id' => ['يجب تحديد صندوق بعملة '.$fx['currency'].'. المبلغ يبقى في صندوق عملته ولا يُحوَّل تلقائياً.'],
                    ]);
                }
            }

            $this->cash->assertCashBoxCurrency($cashBoxId, $fx['currency']);
            $this->cash->assertBankCurrency($bankId, $fx['currency']);

            $receipt = Receipt::query()->create([
                'receipt_number' => $this->nextNumber('RC'),
                'receipt_date' => $data['receipt_date'],
                'customer_id' => $data['customer_id'],
                'sales_invoice_id' => $data['sales_invoice_id'] ?? null,
                'cash_box_id' => $cashBoxId,
                'bank_id' => $bankId,
                'method' => $method,
                'amount' => $amount,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'status' => 'draft',
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            if (($data['status'] ?? 'draft') === 'posted') {
                return $this->postReceipt($receipt, $user);
            }

            return $receipt->load(['customer', 'invoice']);
        });
    }

    /**
     * Collect remaining unpaid balance on a posted sales invoice (credit/partial).
     * Creates a posted customer receipt allocated to the invoice.
     */
    public function collectRemaining(SalesInvoice $invoice, User $user, array $data = []): Receipt
    {
        if ($invoice->status !== 'posted') {
            throw ValidationException::withMessages(['status' => ['يجب أن تكون الفاتورة مرحّلة أولاً.']]);
        }

        $remaining = round((float) $invoice->total - (float) $invoice->paid_amount, 2);
        if ($remaining <= 0) {
            throw ValidationException::withMessages(['amount' => ['لا يوجد مبلغ متبقّي على هذه الفاتورة.']]);
        }

        // Multiple payment lines in one collect (e.g. SYP + USD against a USD invoice).
        $rawPayments = $data['payments'] ?? null;
        if (is_array($rawPayments) && $rawPayments !== []) {
            return $this->collectRemainingMulti($invoice, $user, $rawPayments, $data, $remaining);
        }

        $payCurrency = strtoupper((string) ($data['currency'] ?? $invoice->currency ?: $this->currencies->baseCurrency()));
        $amount = array_key_exists('amount', $data) && $data['amount'] !== null && $data['amount'] !== ''
            ? round((float) $data['amount'], 2)
            : (
                $payCurrency === strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()))
                    ? $remaining
                    : 0.0
            );

        if ($amount <= 0) {
            throw ValidationException::withMessages(['amount' => ['المبلغ يجب أن يكون أكبر من صفر.']]);
        }

        $payRate = isset($data['exchange_rate']) && (float) $data['exchange_rate'] > 0
            ? (float) $data['exchange_rate']
            : null;
        $fx = $this->currencies->resolveDocumentFx(
            $amount,
            $payCurrency,
            $payRate,
            $data['receipt_date'] ?? now()->toDateString(),
        );
        if (isset($data['base_amount']) && (float) $data['base_amount'] > 0) {
            $fx['base_amount'] = round((float) $data['base_amount'], 2);
            if ($fx['currency'] !== $this->currencies->baseCurrency() && $amount > 0) {
                $fx['exchange_rate'] = round($fx['base_amount'] / $amount, 8);
            }
        }

        $applied = $this->amountInInvoiceCurrency(
            $amount,
            $fx['currency'],
            (float) $fx['exchange_rate'],
            (float) $fx['base_amount'],
            strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency())),
            (float) ($invoice->exchange_rate ?: 1),
        );

        if ($applied > $remaining + 0.001) {
            throw ValidationException::withMessages([
                'amount' => ['المبلغ يتجاوز المتبقي على الفاتورة ('.$remaining.' '.($invoice->currency ?: '').').'],
            ]);
        }

        return $this->createReceipt([
            'receipt_date' => $data['receipt_date'] ?? now()->toDateString(),
            'customer_id' => $invoice->customer_id,
            'sales_invoice_id' => $invoice->id,
            'cash_box_id' => $data['cash_box_id'] ?? $invoice->cash_box_id,
            'bank_id' => $data['bank_id'] ?? null,
            'method' => $data['method'] ?? 'cash',
            'amount' => $amount,
            'currency' => $fx['currency'],
            'exchange_rate' => $fx['exchange_rate'],
            'base_amount' => $fx['base_amount'],
            'notes' => $data['notes'] ?? ('تحصيل باقي فاتورة '.$invoice->invoice_number),
            'status' => 'posted',
        ], $user);
    }

    /**
     * @param  list<array<string, mixed>>  $rawPayments
     */
    protected function collectRemainingMulti(
        SalesInvoice $invoice,
        User $user,
        array $rawPayments,
        array $data,
        float $remaining,
    ): Receipt {
        $invoiceCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));
        $invoiceRate = (float) ($invoice->exchange_rate ?: 1);
        $date = $data['receipt_date'] ?? now()->toDateString();
        $last = null;
        $appliedSum = 0.0;

        foreach (array_values($rawPayments) as $i => $p) {
            if (! is_array($p)) {
                continue;
            }
            $amount = round((float) ($p['amount'] ?? 0), 2);
            if ($amount <= 0) {
                continue;
            }

            $payCurrency = strtoupper((string) ($p['currency'] ?? $invoiceCurrency));
            $payRate = isset($p['exchange_rate']) && (float) $p['exchange_rate'] > 0
                ? (float) $p['exchange_rate']
                : null;
            $fx = $this->currencies->resolveDocumentFx($amount, $payCurrency, $payRate, $date);
            if (isset($p['base_amount']) && (float) $p['base_amount'] > 0) {
                $fx['base_amount'] = round((float) $p['base_amount'], 2);
                if ($fx['currency'] !== $this->currencies->baseCurrency() && $amount > 0) {
                    $fx['exchange_rate'] = round($fx['base_amount'] / $amount, 8);
                }
            }

            $applied = $this->amountInInvoiceCurrency(
                $amount,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                (float) $fx['base_amount'],
                $invoiceCurrency,
                $invoiceRate,
            );
            $appliedSum = round($appliedSum + $applied, 2);

            if ($appliedSum > $remaining + 0.001) {
                throw ValidationException::withMessages([
                    'payments' => ['مجموع الدفعات يتجاوز المتبقي على الفاتورة ('.$remaining.' '.$invoiceCurrency.').'],
                ]);
            }

            $last = $this->createReceipt([
                'receipt_date' => $date,
                'customer_id' => $invoice->customer_id,
                'sales_invoice_id' => $invoice->id,
                'cash_box_id' => $p['cash_box_id'] ?? $invoice->cash_box_id,
                'bank_id' => $p['bank_id'] ?? $data['bank_id'] ?? null,
                'method' => $p['method'] ?? $data['method'] ?? 'cash',
                'amount' => $amount,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'notes' => $data['notes'] ?? ('تحصيل باقي فاتورة '.$invoice->invoice_number.' — دفعة '.($i + 1)),
                'status' => 'posted',
            ], $user);
        }

        if (! $last) {
            throw ValidationException::withMessages([
                'payments' => ['أضف دفعة واحدة على الأقل بمبلغ أكبر من صفر.'],
            ]);
        }

        return $last;
    }

    public function postReceipt(Receipt $receipt, User $user): Receipt
    {
        if ($receipt->status === 'posted') {
            throw ValidationException::withMessages(['status' => ['سند القبض مرحّل مسبقاً.']]);
        }

        return DB::transaction(function () use ($receipt, $user) {
            $receipt->load('customer');
            $cashAccountCode = $receipt->method === 'bank' ? '1102' : '1101';

            // Enforce again at post time: cash never lands in a mismatched box.
            $this->cash->assertCashBoxCurrency(
                $receipt->cash_box_id ? (int) $receipt->cash_box_id : null,
                $receipt->currency
            );
            $this->cash->assertBankCurrency(
                $receipt->bank_id ? (int) $receipt->bank_id : null,
                $receipt->currency
            );

            if ($receipt->method === 'bank' && $receipt->bank_id) {
                $bank = \App\Models\Bank::query()->findOrFail($receipt->bank_id);
                $debitAccount = $bank->account_id
                    ? Account::query()->findOrFail($bank->account_id)
                    : Account::query()->where('code', '1102')->firstOrFail();
            } elseif ($receipt->cash_box_id) {
                $box = \App\Models\CashBox::query()->findOrFail($receipt->cash_box_id);
                $debitAccount = $this->cash->resolveCashBoxAccount($box);
            } else {
                $debitAccount = Account::query()->where('code', $cashAccountCode)->firstOrFail();
            }

            $ar = $receipt->customer->account_id
                ? Account::query()->findOrFail($receipt->customer->account_id)
                : Account::query()->where('code', '1103')->firstOrFail();

            $cashBase = $this->baseValue($receipt->base_amount, $receipt->amount, $receipt->exchange_rate);
            if ($cashBase <= 0) {
                throw ValidationException::withMessages([
                    'amount' => ['لا يمكن ترحيل سند قبض بمبلغ صفر.'],
                ]);
            }

            // Clear AR at the invoice's historical base; any gap vs cash at payment-time
            // rate is FX gain (4103) / loss (5105). Unlinked FIFO receipts keep cash=AR base.
            $arBase = $cashBase;

            if ($receipt->sales_invoice_id) {
                $invoice = SalesInvoice::query()->lockForUpdate()->findOrFail($receipt->sales_invoice_id);
                if ((int) $invoice->customer_id !== (int) $receipt->customer_id) {
                    throw ValidationException::withMessages([
                        'sales_invoice_id' => ['الفاتورة لا تخص هذا العميل.'],
                    ]);
                }
                if ($invoice->status !== 'posted') {
                    throw ValidationException::withMessages([
                        'sales_invoice_id' => ['لا يمكن التحصيل على فاتورة غير مرحّلة.'],
                    ]);
                }
                $applied = $this->receiptAmountInInvoiceCurrency($receipt, $invoice);
                $remaining = round((float) $invoice->total - (float) $invoice->paid_amount, 2);
                if ($applied > $remaining + 0.001) {
                    throw ValidationException::withMessages([
                        'amount' => ['المبلغ يتجاوز المتبقي على الفاتورة ('.$remaining.').'],
                    ]);
                }

                $invRate = (float) ($invoice->exchange_rate ?: 1);
                if ($invRate <= 0) {
                    $invRate = 1.0;
                }
                $arBase = round($applied * $invRate, 2);
                if ($arBase <= 0) {
                    $arBase = $cashBase;
                }
            }

            $glLines = [
                ['account_id' => $debitAccount->id, 'debit' => $cashBase, 'credit' => 0],
                ['account_id' => $ar->id, 'debit' => 0, 'credit' => $arBase],
            ];

            $fxDiff = round($cashBase - $arBase, 2);
            if (abs($fxDiff) >= 0.01) {
                if ($fxDiff > 0) {
                    $gain = Account::query()->where('code', '4103')->firstOrFail();
                    $glLines[] = [
                        'account_id' => $gain->id,
                        'debit' => 0,
                        'credit' => $fxDiff,
                        'memo' => 'ربح فرق صرف تحصيل',
                    ];
                } else {
                    $loss = Account::query()->where('code', '5105')->firstOrFail();
                    $glLines[] = [
                        'account_id' => $loss->id,
                        'debit' => abs($fxDiff),
                        'credit' => 0,
                        'memo' => 'خسارة فرق صرف تحصيل',
                    ];
                }
            }

            $entry = $this->journals->create([
                'entry_date' => $receipt->receipt_date->toDateString(),
                'branch_id' => $this->resolveReceiptBranchId($receipt),
                'description' => 'سند قبض '.$receipt->receipt_number,
                'reference' => $receipt->receipt_number,
                'status' => 'posted',
            ], $glLines, $user);

            $receipt->update(['status' => 'posted', 'journal_entry_id' => $entry->id]);

            // Apply to linked invoice, or FIFO across open invoices when unallocated.
            $this->settleReceiptAllocation($receipt->fresh(['customer', 'invoice']));

            return $receipt->fresh(['customer', 'invoice', 'allocations.invoice']);
        });
    }

    /**
     * Apply posted receipt amount to open sales invoices.
     * Linked invoice first (if set), otherwise oldest open invoices same currency (FIFO).
     * Idempotent via applied_amount.
     */
    public function settleReceiptAllocation(Receipt $receipt): Receipt
    {
        if ($receipt->status !== 'posted') {
            throw ValidationException::withMessages(['status' => ['يجب ترحيل سند القبض قبل توزيعه على الفواتير.']]);
        }

        return DB::transaction(function () use ($receipt) {
            $receipt = Receipt::query()->lockForUpdate()->findOrFail($receipt->id);
            $left = $receipt->unallocatedAmount();
            if ($left <= 0.001) {
                return $receipt->fresh(['customer', 'invoice', 'allocations.invoice']);
            }

            $applied = 0.0;
            $invoiceIds = [];

            if ($receipt->sales_invoice_id) {
                $linked = SalesInvoice::query()->lockForUpdate()->find($receipt->sales_invoice_id);
                if ($linked && (int) $linked->customer_id === (int) $receipt->customer_id && $linked->status === 'posted') {
                    $slice = $this->applyReceiptToInvoice($receipt, $linked, $left);
                    if ($slice > 0) {
                        $applied += $slice;
                        $left = round($left - $slice, 2);
                        $invoiceIds[] = (int) $linked->id;
                    }
                }
            }

            if ($left > 0.001) {
                $open = SalesInvoice::query()
                    ->where('customer_id', $receipt->customer_id)
                    ->where('status', 'posted')
                    ->whereRaw('(total - paid_amount) > 0.001')
                    ->when(
                        $receipt->currency,
                        fn ($q) => $q->whereRaw('UPPER(COALESCE(currency, ?)) = ?', [
                            $this->currencies->baseCurrency(),
                            strtoupper((string) $receipt->currency),
                        ])
                    )
                    ->when($invoiceIds !== [], fn ($q) => $q->whereNotIn('id', $invoiceIds))
                    ->orderBy('invoice_date')
                    ->orderBy('id')
                    ->lockForUpdate()
                    ->get();

                foreach ($open as $invoice) {
                    if ($left <= 0.001) {
                        break;
                    }
                    $slice = $this->applyReceiptToInvoice($receipt, $invoice, $left);
                    if ($slice <= 0) {
                        continue;
                    }
                    $applied += $slice;
                    $left = round($left - $slice, 2);
                    $invoiceIds[] = (int) $invoice->id;
                }
            }

            if ($applied > 0) {
                $receipt->update([
                    'applied_amount' => round((float) $receipt->applied_amount + $applied, 2),
                    'sales_invoice_id' => $receipt->sales_invoice_id
                        ?: (count($invoiceIds) === 1 ? $invoiceIds[0] : null),
                ]);
            }

            return $receipt->fresh(['customer', 'invoice', 'allocations.invoice']);
        });
    }

    protected function applyReceiptToInvoice(Receipt $receipt, SalesInvoice $invoice, float $creditLeft): float
    {
        $remaining = round((float) $invoice->total - (float) $invoice->paid_amount, 2);
        if ($remaining <= 0.001 || $creditLeft <= 0.001) {
            return 0.0;
        }

        $applyOnInvoice = min($remaining, $this->receiptCreditInInvoiceCurrency($receipt, $invoice, $creditLeft));
        if ($applyOnInvoice <= 0.001) {
            return 0.0;
        }

        $invoice->increment('paid_amount', $applyOnInvoice);

        ReceiptAllocation::query()->create([
            'receipt_id' => $receipt->id,
            'sales_invoice_id' => $invoice->id,
            'amount' => $applyOnInvoice,
        ]);

        return $this->invoiceAmountInReceiptCurrency($receipt, $invoice, $applyOnInvoice);
    }

    protected function receiptCreditInInvoiceCurrency(Receipt $receipt, SalesInvoice $invoice, float $creditInReceiptCurrency): float
    {
        $rcCurrency = strtoupper((string) ($receipt->currency ?: $this->currencies->baseCurrency()));
        $invCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));

        if ($rcCurrency === $invCurrency) {
            return round($creditInReceiptCurrency, 2);
        }

        $creditBase = round($creditInReceiptCurrency * (float) ($receipt->exchange_rate ?: 1), 2);
        $invRate = (float) ($invoice->exchange_rate ?: 1);

        return $invRate > 0 ? round($creditBase / $invRate, 2) : $creditBase;
    }

    protected function invoiceAmountInReceiptCurrency(Receipt $receipt, SalesInvoice $invoice, float $amountOnInvoice): float
    {
        $rcCurrency = strtoupper((string) ($receipt->currency ?: $this->currencies->baseCurrency()));
        $invCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));

        if ($rcCurrency === $invCurrency) {
            return round($amountOnInvoice, 2);
        }

        $invBase = round($amountOnInvoice * (float) ($invoice->exchange_rate ?: 1), 2);
        $rcRate = (float) ($receipt->exchange_rate ?: 1);

        return $rcRate > 0 ? round($invBase / $rcRate, 2) : $invBase;
    }

    protected function receiptAmountInInvoiceCurrency(Receipt $receipt, SalesInvoice $invoice): float
    {
        $receiptCurrency = strtoupper((string) ($receipt->currency ?: $this->currencies->baseCurrency()));
        $invoiceCurrency = strtoupper((string) ($invoice->currency ?: $this->currencies->baseCurrency()));

        if ($receiptCurrency === $invoiceCurrency) {
            return (float) $receipt->amount;
        }

        $receiptBase = $this->baseValue($receipt->base_amount, $receipt->amount, $receipt->exchange_rate);
        $invRate = (float) ($invoice->exchange_rate ?: 1);

        return $invRate > 0 ? round($receiptBase / $invRate, 2) : $receiptBase;
    }

    protected function normalizeSalesLines(array $lines): array
    {
        $taxEnabled = Setting::taxEnabled();
        $taxRateDefault = Setting::defaultTaxRate();
        $subtotal = 0;
        $tax = 0;
        $normalized = [];

        foreach ($lines as $line) {
            $product = Product::query()->findOrFail($line['product_id']);
            $this->inventory->validateBatchSerial($product, $line, forOutbound: true);
            $qty = (float) $line['quantity'];
            $price = (float) ($line['unit_price'] ?? $product->sale_price);
            $rate = $taxEnabled ? (float) ($line['tax_rate'] ?? $taxRateDefault) : 0.0;
            $lineSub = round($qty * $price, 2);
            $lineTax = round($lineSub * $rate / 100, 2);
            $subtotal += $lineSub;
            $tax += $lineTax;
            $normalized[] = [
                'product_id' => $product->id,
                'quantity' => $qty,
                'unit_price' => $price,
                'tax_rate' => $rate,
                'line_total' => round($lineSub + $lineTax, 2),
                'cost_price' => (float) ($line['cost_price'] ?? $product->cost_price),
                'batch_no' => $line['batch_no'] ?? null,
                'serial_no' => $line['serial_no'] ?? null,
            ];
        }

        return [$subtotal, $tax, round($subtotal + $tax, 2), $normalized];
    }

    /**
     * Print invoice lines may be catalog products or free-text items (name/brand/model + price).
     *
     * @return array{0: float, 1: float, 2: float, 3: list<array<string, mixed>>}
     */
    protected function normalizePrintInvoiceLines(array $lines): array
    {
        $taxEnabled = Setting::taxEnabled();
        $taxRateDefault = Setting::defaultTaxRate();
        $subtotal = 0;
        $tax = 0;
        $normalized = [];

        foreach ($lines as $index => $line) {
            $product = ! empty($line['product_id'])
                ? Product::query()->find($line['product_id'])
                : null;

            $name = trim((string) ($line['product_name'] ?? ''));
            $brand = trim((string) ($line['brand'] ?? '')) ?: null;
            $model = trim((string) ($line['model'] ?? '')) ?: null;

            if ($product) {
                $name = $name !== '' ? $name : (string) $product->name;
                $brand = $brand ?? ($product->brand ? trim((string) $product->brand) : null);
                $model = $model ?? ($product->model ? trim((string) $product->model) : null);
            }

            if ($name === '') {
                throw ValidationException::withMessages([
                    "lines.{$index}.product_name" => ['أدخل اسم البند أو اختر صنفاً من المخزون.'],
                ]);
            }

            $qty = (float) $line['quantity'];
            $hasPrice = array_key_exists('unit_price', $line) && $line['unit_price'] !== null && $line['unit_price'] !== '';
            if ($product) {
                $price = $hasPrice ? (float) $line['unit_price'] : (float) $product->sale_price;
            } else {
                if (! $hasPrice) {
                    throw ValidationException::withMessages([
                        "lines.{$index}.unit_price" => ['حدّد السعر للبند المكتوب يدوياً.'],
                    ]);
                }
                $price = (float) $line['unit_price'];
            }

            $rate = $taxEnabled ? (float) ($line['tax_rate'] ?? $taxRateDefault) : 0.0;
            $lineSub = round($qty * $price, 2);
            $lineTax = round($lineSub * $rate / 100, 2);
            $subtotal += $lineSub;
            $tax += $lineTax;

            $normalized[] = [
                'product_id' => $product?->id,
                'product_name' => $name,
                'brand' => $brand,
                'model' => $model,
                'quantity' => $qty,
                'unit_price' => $price,
                'tax_rate' => $rate,
                'line_total' => round($lineSub + $lineTax, 2),
                'batch_no' => null,
                'serial_no' => null,
            ];
        }

        return [$subtotal, $tax, round($subtotal + $tax, 2), $normalized];
    }

    /** Optional invoice-level discount (حسم); must be >= 0 and <= subtotal. */
    protected function normalizeDiscountAmount(mixed $raw, float $subtotal): float
    {
        $discount = round(max(0, (float) $raw), 2);

        if ($discount > round($subtotal, 2) + 0.00001) {
            throw ValidationException::withMessages([
                'discount_amount' => ['الحسم لا يجوز أن يتجاوز مجموع البنود.'],
            ]);
        }

        return $discount;
    }

    public function createQuote(array $data, array $lines, User $user): SalesQuote
    {
        return DB::transaction(function () use ($data, $lines, $user) {
            [$subtotal, $tax, $total, $normalized] = $this->normalizePrintInvoiceLines($lines);
            $fx = $this->currencies->resolveDocumentFx($total, $data['currency'] ?? null, isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null, $data['quote_date'] ?? null);

            // Quotes are commercial offers only: no stock, cash, or GL side effects.
            $quote = SalesQuote::query()->create([
                'quote_number' => $this->nextNumber('SQ'),
                'quote_date' => $data['quote_date'],
                'valid_until' => $data['valid_until'] ?? null,
                'customer_id' => $data['customer_id'] ?? null,
                'warehouse_id' => $data['warehouse_id'] ?? null,
                'branch_id' => $data['branch_id'] ?? null,
                'status' => $data['status'] ?? 'draft',
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'tax_amount' => $tax,
                'total' => $total,
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            foreach ($normalized as $line) {
                $quote->items()->create($line);
            }

            return $quote->load(['items.product.unit', 'customer', 'warehouse', 'branch']);
        });
    }

    public function updateQuote(SalesQuote $quote, array $data, array $lines, User $user): SalesQuote
    {
        if (in_array($quote->status, ['converted', 'cancelled'], true)) {
            throw ValidationException::withMessages(['status' => ['لا يمكن تعديل عرض محوّل أو ملغى.']]);
        }

        return DB::transaction(function () use ($quote, $data, $lines) {
            // Quotes remain non-posting documents: update header/lines only.
            // Free-text name/brand/model allowed (same as print invoices).
            [$subtotal, $tax, $total, $normalized] = $this->normalizePrintInvoiceLines($lines);
            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? $quote->currency,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : (float) $quote->exchange_rate,
                $data['quote_date'] ?? $quote->quote_date?->toDateString()
            );
            $quote->update([
                'quote_date' => $data['quote_date'] ?? $quote->quote_date,
                'valid_until' => array_key_exists('valid_until', $data) ? $data['valid_until'] : $quote->valid_until,
                'customer_id' => array_key_exists('customer_id', $data) ? $data['customer_id'] : $quote->customer_id,
                'warehouse_id' => array_key_exists('warehouse_id', $data) ? $data['warehouse_id'] : $quote->warehouse_id,
                'branch_id' => array_key_exists('branch_id', $data) ? $data['branch_id'] : $quote->branch_id,
                'notes' => array_key_exists('notes', $data) ? $data['notes'] : $quote->notes,
                'status' => $data['status'] ?? $quote->status,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'tax_amount' => $tax,
                'total' => $total,
            ]);
            $quote->items()->delete();
            foreach ($normalized as $line) {
                $quote->items()->create($line);
            }

            return $quote->fresh(['items.product.unit', 'customer', 'warehouse', 'branch']);
        });
    }

    public function convertQuoteToOrder(SalesQuote $quote, User $user, array $overrides = []): SalesOrder
    {
        if ($quote->status === 'converted') {
            throw ValidationException::withMessages(['status' => ['عرض السعر محوّل مسبقاً.']]);
        }

        return DB::transaction(function () use ($quote, $user, $overrides) {
            $quote->load('items');

            if (! $quote->customer_id) {
                throw ValidationException::withMessages([
                    'customer_id' => ['يجب تحديد عميل قبل تحويل عرض السعر إلى أمر بيع.'],
                ]);
            }

            foreach ($quote->items as $index => $item) {
                if (! $item->product_id) {
                    throw ValidationException::withMessages([
                        "items.{$index}" => ['لا يمكن تحويل بنود مكتوبة يدوياً إلى أمر بيع. اربط كل بند بصنف من المخزون أولاً.'],
                    ]);
                }
            }

            $order = SalesOrder::query()->create([
                'order_number' => $this->nextNumber('SO'),
                'order_date' => $overrides['order_date'] ?? now()->toDateString(),
                'customer_id' => $quote->customer_id,
                'sales_quote_id' => $quote->id,
                'warehouse_id' => $overrides['warehouse_id'] ?? $quote->warehouse_id,
                'branch_id' => $quote->branch_id,
                'status' => 'confirmed',
                'currency' => $quote->currency,
                'exchange_rate' => $quote->exchange_rate,
                'base_amount' => $quote->base_amount,
                'subtotal' => $quote->subtotal,
                'tax_amount' => $quote->tax_amount,
                'total' => $quote->total,
                'notes' => $quote->notes,
                'created_by' => $user->id,
            ]);

            foreach ($quote->items as $item) {
                $order->items()->create($item->only([
                    'product_id', 'quantity', 'unit_price', 'tax_rate', 'line_total', 'batch_no', 'serial_no',
                ]));
            }

            $quote->update(['status' => 'converted']);

            return $order->load(['items.product', 'customer', 'quote']);
        });
    }

    public function createOrder(array $data, array $lines, User $user): SalesOrder
    {
        return DB::transaction(function () use ($data, $lines, $user) {
            [$subtotal, $tax, , $normalized] = $this->normalizeSalesLines($lines);
            $discount = $this->normalizeDiscountAmount($data['discount_amount'] ?? 0, $subtotal);
            $total = round($subtotal - $discount + $tax, 2);
            $fx = $this->currencies->resolveDocumentFx($total, $data['currency'] ?? null, isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null, $data['order_date'] ?? null);

            // Store payment intent only — cash is posted when converting to a sales invoice.
            [$paymentType, $intendedPaid, $cashBoxId, $paymentSplits] = $this->normalizePaymentTerms(
                $data,
                $total,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                $data['order_date'] ?? null,
            );

            $warehouseId = $this->resolveWarehouseId(isset($data['warehouse_id']) ? (int) $data['warehouse_id'] : null);
            $customerBranchId = Customer::query()->whereKey($data['customer_id'])->value('branch_id');
            $branchId = $this->resolveSalesBranchId(
                isset($data['branch_id']) ? (int) $data['branch_id'] : null,
                $warehouseId,
                $customerBranchId ? (int) $customerBranchId : null,
            );

            $order = SalesOrder::query()->create([
                'order_number' => $this->nextNumber('SO'),
                'order_date' => $data['order_date'],
                'customer_id' => $data['customer_id'],
                'sales_quote_id' => $data['sales_quote_id'] ?? null,
                'warehouse_id' => $warehouseId,
                'cash_box_id' => $cashBoxId,
                'payment_splits' => $paymentSplits !== [] ? $paymentSplits : null,
                'branch_id' => $branchId,
                'status' => $data['status'] ?? 'draft',
                'payment_type' => $paymentType,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'discount_amount' => $discount,
                'tax_amount' => $tax,
                'total' => $total,
                'paid_amount' => in_array($paymentType, ['cash', 'partial'], true) ? $intendedPaid : 0,
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            foreach ($normalized as $line) {
                $order->items()->create($line);
            }

            return $order->load(['items.product', 'customer', 'warehouse', 'branch', 'cashBox', 'attachments']);
        });
    }

    /**
     * Orders are non-posting documents (like quotes): header/lines only.
     * Draft and confirmed may be edited; converted/cancelled are blocked.
     */
    public function updateOrder(SalesOrder $order, array $data, array $lines, User $user): SalesOrder
    {
        if (in_array($order->status, ['converted', 'cancelled'], true)) {
            throw ValidationException::withMessages(['status' => ['لا يمكن تعديل أمر محوّل أو ملغى.']]);
        }

        return DB::transaction(function () use ($order, $data, $lines) {
            [$subtotal, $tax, , $normalized] = $this->normalizeSalesLines($lines);
            $discount = $this->normalizeDiscountAmount(
                array_key_exists('discount_amount', $data) ? $data['discount_amount'] : $order->discount_amount,
                $subtotal,
            );
            $total = round($subtotal - $discount + $tax, 2);
            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? $order->currency,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : (float) $order->exchange_rate,
                $data['order_date'] ?? $order->order_date?->toDateString()
            );

            $paymentSource = array_merge([
                'payment_type' => $order->payment_type,
                'paid_amount' => $order->paid_amount,
                'cash_box_id' => $order->cash_box_id,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
            ], $data);
            if (! array_key_exists('payments', $data) && is_array($order->payment_splits) && $order->payment_splits !== []) {
                $paymentSource['payments'] = $order->payment_splits;
            }
            [$paymentType, $intendedPaid, $cashBoxId, $paymentSplits] = $this->normalizePaymentTerms(
                $paymentSource,
                $total,
                $fx['currency'],
                (float) $fx['exchange_rate'],
                $data['order_date'] ?? $order->order_date?->toDateString(),
            );

            $customerId = $data['customer_id'] ?? $order->customer_id;
            $warehouseId = array_key_exists('warehouse_id', $data)
                ? $this->resolveWarehouseId(isset($data['warehouse_id']) ? (int) $data['warehouse_id'] : null)
                : $order->warehouse_id;
            $customerBranchId = Customer::query()->whereKey($customerId)->value('branch_id');
            $branchId = $this->resolveSalesBranchId(
                array_key_exists('branch_id', $data)
                    ? (isset($data['branch_id']) ? (int) $data['branch_id'] : null)
                    : ($order->branch_id ? (int) $order->branch_id : null),
                $warehouseId ? (int) $warehouseId : null,
                $customerBranchId ? (int) $customerBranchId : null,
            );

            $order->update([
                'order_date' => $data['order_date'] ?? $order->order_date,
                'customer_id' => $customerId,
                'sales_quote_id' => array_key_exists('sales_quote_id', $data) ? $data['sales_quote_id'] : $order->sales_quote_id,
                'warehouse_id' => $warehouseId,
                'cash_box_id' => $cashBoxId,
                'payment_splits' => $paymentSplits !== [] ? $paymentSplits : null,
                'branch_id' => $branchId,
                'notes' => array_key_exists('notes', $data) ? $data['notes'] : $order->notes,
                'status' => $data['status'] ?? $order->status,
                'payment_type' => $paymentType,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'discount_amount' => $discount,
                'tax_amount' => $tax,
                'total' => $total,
                'paid_amount' => in_array($paymentType, ['cash', 'partial'], true) ? $intendedPaid : 0,
            ]);

            $order->items()->delete();
            foreach ($normalized as $line) {
                $order->items()->create($line);
            }

            return $order->fresh(['items.product', 'customer', 'warehouse', 'branch', 'quote', 'cashBox', 'attachments']);
        });
    }

    public function convertOrderToInvoice(SalesOrder $order, User $user, array $overrides = []): SalesInvoice
    {
        if ($order->status === 'converted') {
            throw ValidationException::withMessages(['status' => ['أمر البيع محوّل مسبقاً.']]);
        }

        return DB::transaction(function () use ($order, $user, $overrides) {
            $order->load(['items.product']);

            $warehouseId = $this->resolveWarehouseId(
                isset($overrides['warehouse_id']) ? (int) $overrides['warehouse_id'] : ($order->warehouse_id ? (int) $order->warehouse_id : null)
            );

            $lines = $order->items->map(function ($item) use ($warehouseId) {
                $batchNo = $item->batch_no;
                $product = $item->product;

                if ($warehouseId && $product && $product->track_batch) {
                    $batchNo = $this->inventory->resolveOutboundBatch(
                        $warehouseId,
                        $product,
                        (float) $item->quantity,
                        $item->batch_no
                    );
                }

                return [
                    'product_id' => $item->product_id,
                    'quantity' => $item->quantity,
                    'unit_price' => $item->unit_price,
                    'tax_rate' => $item->tax_rate,
                    'batch_no' => $batchNo,
                    'serial_no' => $item->serial_no,
                ];
            })->all();

            $invoicePayload = [
                // Preserve the sales order date unless the caller explicitly overrides it.
                'invoice_date' => $overrides['invoice_date']
                    ?? $order->order_date?->toDateString()
                    ?? now()->toDateString(),
                'customer_id' => $order->customer_id,
                'warehouse_id' => $warehouseId,
                'branch_id' => $order->branch_id,
                'sales_order_id' => $order->id,
                'currency' => $order->currency,
                'exchange_rate' => $order->exchange_rate,
                'status' => $overrides['status'] ?? 'draft',
                'discount_amount' => $order->discount_amount,
                'payment_type' => $order->payment_type ?: 'credit',
                'paid_amount' => $order->paid_amount,
                'cash_box_id' => $order->cash_box_id,
                'notes' => $order->notes,
            ];
            if (is_array($order->payment_splits) && $order->payment_splits !== []) {
                $invoicePayload['payments'] = $order->payment_splits;
            }

            $invoice = $this->createInvoice($invoicePayload, $lines, $user);

            $order->update(['status' => 'converted']);

            return $invoice;
        });
    }

    public function nextNumber(string $prefix): string
    {
        $year = now()->format('Y');
        $full = "{$prefix}-{$year}-";

        $last = match ($prefix) {
            'SI' => SalesInvoice::query()->where('invoice_number', 'like', $full.'%')->orderByDesc('invoice_number')->value('invoice_number'),
            'SR' => SalesReturn::query()->where('return_number', 'like', $full.'%')->orderByDesc('return_number')->value('return_number'),
            'RC' => Receipt::query()->where('receipt_number', 'like', $full.'%')->orderByDesc('receipt_number')->value('receipt_number'),
            'SQ' => SalesQuote::query()->where('quote_number', 'like', $full.'%')->orderByDesc('quote_number')->value('quote_number'),
            'SO' => SalesOrder::query()->where('order_number', 'like', $full.'%')->orderByDesc('order_number')->value('order_number'),
            'PIN' => PrintInvoice::query()->where('invoice_number', 'like', $full.'%')->orderByDesc('invoice_number')->value('invoice_number'),
            default => null,
        };

        $seq = $last ? ((int) substr($last, strlen($full))) + 1 : 1;

        return $full.str_pad((string) $seq, 5, '0', STR_PAD_LEFT);
    }

    public function customerStatement(Customer $customer, ?string $from = null, ?string $to = null): array
    {
        $events = [];

        // Every event is expressed in the system base currency, otherwise a foreign-currency
        // receipt would be summed against base-currency invoices.
        foreach (
            $customer->invoices()
                ->where('status', 'posted')
                ->with(['lines.product', 'receipts' => fn ($q) => $q->where('status', 'posted')->orderBy('id')])
                ->get() as $inv
        ) {
            $events[] = [
                'date' => $inv->invoice_date->toDateString(),
                'type' => 'invoice',
                'number' => $inv->invoice_number,
                'document_id' => (int) $inv->id,
                'currency' => $inv->currency,
                'document_amount' => (float) $inv->total,
                'notes' => $inv->notes,
                'debit' => $this->baseValue($inv->base_amount, $inv->total, $inv->exchange_rate),
                'credit' => 0.0,
                'invoice' => $this->statementInvoiceDetail($inv),
            ];
        }

        foreach ($customer->receipts()->where('status', 'posted')->with('invoice')->get() as $rc) {
            $creditBase = $this->baseValue($rc->base_amount, $rc->amount, $rc->exchange_rate);
            $invoiceNo = $rc->invoice?->invoice_number;
            $notes = $rc->notes;
            if (! $notes && $invoiceNo) {
                $notes = 'تحصيل فاتورة '.$invoiceNo;
            }
            // Make multi-currency payments unmistakable on the statement (e.g. 42,000 SYP).
            $docLabel = trim(number_format((float) $rc->amount, 2, '.', ',').' '.strtoupper((string) ($rc->currency ?: $this->currencies->baseCurrency())));
            if ($invoiceNo) {
                $docLabel .= ' ← '.$invoiceNo;
            }

            $events[] = [
                'date' => $rc->receipt_date->toDateString(),
                'type' => 'receipt',
                'number' => $rc->receipt_number,
                'document_id' => (int) $rc->id,
                'linked_invoice_id' => $rc->sales_invoice_id ? (int) $rc->sales_invoice_id : null,
                'currency' => $rc->currency,
                'document_amount' => (float) $rc->amount,
                'document_label' => $docLabel,
                'notes' => $notes,
                'debit' => 0.0,
                'credit' => $creditBase,
                'invoice' => null,
            ];
        }

        foreach (
            SalesReturn::query()
                ->where('customer_id', $customer->id)
                ->where('status', 'posted')
                ->with(['lines.product'])
                ->get() as $ret
        ) {
            $events[] = [
                'date' => $ret->return_date->toDateString(),
                'type' => 'return',
                'number' => $ret->return_number,
                'document_id' => (int) $ret->id,
                'currency' => $ret->currency,
                'document_amount' => (float) $ret->total,
                'notes' => $ret->notes ?? null,
                'debit' => 0.0,
                // Net of cash refund: refund JE already cleared that AR credit.
                'credit' => round(
                    $this->baseValue($ret->base_amount, $ret->total, $ret->exchange_rate)
                    - $this->returnRefundBaseAmount($ret),
                    2
                ),
                'invoice' => $this->statementReturnDetail($ret),
            ];
        }

        usort($events, function ($a, $b) {
            return strcmp($a['date'], $b['date'])
                ?: (self::STATEMENT_ORDER[$a['type']] <=> self::STATEMENT_ORDER[$b['type']])
                ?: strcmp($a['number'], $b['number']);
        });

        $openingBalance = 0.0;
        $balance = 0.0;
        $rows = [];

        foreach ($events as $event) {
            $balance += $event['debit'] - $event['credit'];

            if ($from && $event['date'] < $from) {
                $openingBalance = $balance;

                continue;
            }

            if ($to && $event['date'] > $to) {
                continue;
            }

            $rows[] = [
                'date' => $event['date'],
                'type' => $event['type'],
                'number' => $event['number'],
                'document_id' => $event['document_id'],
                'linked_invoice_id' => $event['linked_invoice_id'] ?? null,
                'currency' => $event['currency'],
                'document_amount' => $event['document_amount'],
                'document_label' => $event['document_label'] ?? null,
                'notes' => $event['notes'],
                'debit' => $event['debit'],
                'credit' => $event['credit'],
                'balance' => round($balance, 2),
                'invoice' => $event['invoice'],
            ];
        }

        if (! $from) {
            $openingBalance = 0.0;
        }

        $closingBalance = $rows === [] ? $openingBalance : (float) $rows[array_key_last($rows)]['balance'];
        $totalDebit = round(collect($rows)->sum('debit'), 2);
        $totalCredit = round(collect($rows)->sum('credit'), 2);

        return [
            'customer' => $customer,
            'from' => $from,
            'to' => $to,
            'currency' => $this->currencies->baseCurrency(),
            'opening_balance' => round($openingBalance, 2),
            'closing_balance' => round($closingBalance, 2),
            'total_debit' => $totalDebit,
            'total_credit' => $totalCredit,
            'rows' => $rows,
            'balance' => round($closingBalance, 2),
        ];
    }

    /**
     * Document value expressed in the system base currency.
     *
     * Laravel decimal casts return strings like "0.00", which are truthy — never use ?: on them.
     */
    protected function baseValue(mixed $baseAmount, mixed $documentAmount, mixed $exchangeRate): float
    {
        if ($baseAmount !== null && $baseAmount !== '' && (float) $baseAmount > 0) {
            return round((float) $baseAmount, 2);
        }

        $rate = (float) ($exchangeRate ?: 1);

        return round((float) $documentAmount * ($rate > 0 ? $rate : 1), 2);
    }

    /**
     * Drop zero-amount GL lines so JournalEntryService never sees empty debit/credit rows.
     *
     * @param  list<array{account_id:int, debit?:float|int, credit?:float|int, memo?:string|null}>  $lines
     * @return list<array{account_id:int, debit?:float|int, credit?:float|int, memo?:string|null}>
     */
    protected function nonzeroGlLines(array $lines): array
    {
        return array_values(array_filter(
            $lines,
            static fn (array $line): bool => round((float) ($line['debit'] ?? 0), 2) > 0
                || round((float) ($line['credit'] ?? 0), 2) > 0
        ));
    }

    /**
     * Full invoice payload for account-statement rows (avoids N+1 on the client).
     *
     * @return array<string, mixed>
     */
    protected function statementInvoiceDetail(SalesInvoice $invoice): array
    {
        $payments = [];
        if (is_array($invoice->payment_splits) && $invoice->payment_splits !== []) {
            foreach ($invoice->payment_splits as $split) {
                if (! is_array($split)) {
                    continue;
                }
                $payments[] = [
                    'amount' => (float) ($split['amount'] ?? 0),
                    'currency' => strtoupper((string) ($split['currency'] ?? $invoice->currency)),
                    'exchange_rate' => isset($split['exchange_rate']) ? (float) $split['exchange_rate'] : null,
                    'base_amount' => isset($split['base_amount']) ? (float) $split['base_amount'] : null,
                    'applied_in_invoice' => isset($split['applied_in_invoice']) ? (float) $split['applied_in_invoice'] : null,
                ];
            }
        } elseif ($invoice->relationLoaded('receipts')) {
            foreach ($invoice->receipts as $rc) {
                $payments[] = [
                    'amount' => (float) $rc->amount,
                    'currency' => strtoupper((string) ($rc->currency ?: $invoice->currency)),
                    'exchange_rate' => $rc->exchange_rate !== null ? (float) $rc->exchange_rate : null,
                    'base_amount' => $rc->base_amount !== null ? (float) $rc->base_amount : null,
                    'receipt_number' => $rc->receipt_number,
                ];
            }
        }

        return [
            'payment_type' => $invoice->payment_type,
            'subtotal' => (float) $invoice->subtotal,
            'discount_amount' => (float) $invoice->discount_amount,
            'tax_amount' => (float) $invoice->tax_amount,
            'total' => (float) $invoice->total,
            'paid_amount' => (float) $invoice->paid_amount,
            'currency' => $invoice->currency,
            'notes' => $invoice->notes,
            'payments' => $payments,
            'lines' => $invoice->lines->map(static function (SalesInvoiceLine $line): array {
                $product = $line->product;

                return [
                    'quantity' => (float) $line->quantity,
                    'unit_price' => (float) $line->unit_price,
                    'line_total' => (float) $line->line_total,
                    'tax_rate' => (float) $line->tax_rate,
                    'batch_no' => $line->batch_no,
                    'serial_no' => $line->serial_no,
                    'product' => $product ? [
                        'name' => $product->name,
                        'sku' => $product->sku,
                        'brand' => $product->brand,
                        'model' => $product->model,
                    ] : null,
                ];
            })->values()->all(),
        ];
    }

    /**
     * Full sales-return payload for account-statement rows (same shape as invoice detail).
     *
     * @return array<string, mixed>
     */
    protected function returnRefundBaseAmount(SalesReturn $ret): float
    {
        $refund = round((float) ($ret->refund_amount ?? 0), 2);
        if ($refund <= 0) {
            return 0.0;
        }

        $total = (float) $ret->total;
        if ($total > 0 && $ret->base_amount !== null && (float) $ret->base_amount > 0) {
            return round((float) $ret->base_amount * ($refund / $total), 2);
        }

        return round($refund * (float) ($ret->exchange_rate ?: 1), 2);
    }

    protected function statementReturnDetail(SalesReturn $ret): array
    {
        return [
            'payment_type' => null,
            'subtotal' => (float) $ret->total,
            'discount_amount' => 0.0,
            'tax_amount' => 0.0,
            'total' => (float) $ret->total,
            'paid_amount' => null,
            'applied_amount' => (float) ($ret->applied_amount ?? 0),
            'refund_amount' => (float) ($ret->refund_amount ?? 0),
            'currency' => $ret->currency,
            'notes' => $ret->notes ?? null,
            'lines' => $ret->lines->map(static function (SalesReturnLine $line): array {
                $product = $line->product;

                return [
                    'quantity' => (float) $line->quantity,
                    'unit_price' => (float) $line->unit_price,
                    'line_total' => (float) $line->line_total,
                    'tax_rate' => 0.0,
                    'batch_no' => $line->batch_no,
                    'serial_no' => $line->serial_no,
                    'product' => $product ? [
                        'name' => $product->name,
                        'sku' => $product->sku,
                        'brand' => $product->brand,
                        'model' => $product->model,
                    ] : null,
                ];
            })->values()->all(),
        ];
    }

    public function deleteQuote(SalesQuote $quote): void
    {
        if ($quote->status === 'converted') {
            throw ValidationException::withMessages([
                'status' => ['لا يمكن حذف عرض محوّل.'],
            ]);
        }

        DB::transaction(function () use ($quote) {
            $quote->items()->delete();
            $quote->delete();
        });
    }

    public function createPrintInvoice(array $data, array $lines, User $user): PrintInvoice
    {
        return DB::transaction(function () use ($data, $lines, $user) {
            [$subtotal, $tax, $total, $normalized] = $this->normalizePrintInvoiceLines($lines);
            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? null,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : null,
                $data['invoice_date'] ?? null,
            );

            // Print invoices are for output only: no stock, cash, GL, or sales/purchase posting.
            $invoice = PrintInvoice::query()->create([
                'invoice_number' => $this->nextNumber('PIN'),
                'invoice_date' => $data['invoice_date'],
                'customer_id' => $data['customer_id'] ?? null,
                'warehouse_id' => $data['warehouse_id'] ?? null,
                'branch_id' => $data['branch_id'] ?? null,
                'status' => $data['status'] ?? 'draft',
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'tax_amount' => $tax,
                'total' => $total,
                'notes' => $data['notes'] ?? null,
                'created_by' => $user->id,
            ]);

            foreach ($normalized as $line) {
                $invoice->items()->create($line);
            }

            return $invoice->load(['items.product.unit', 'customer', 'warehouse', 'branch']);
        });
    }

    public function updatePrintInvoice(PrintInvoice $invoice, array $data, array $lines): PrintInvoice
    {
        if ($invoice->status === 'cancelled') {
            throw ValidationException::withMessages(['status' => ['لا يمكن تعديل فاتورة ملغاة.']]);
        }

        return DB::transaction(function () use ($invoice, $data, $lines) {
            [$subtotal, $tax, $total, $normalized] = $this->normalizePrintInvoiceLines($lines);
            $fx = $this->currencies->resolveDocumentFx(
                $total,
                $data['currency'] ?? $invoice->currency,
                isset($data['exchange_rate']) ? (float) $data['exchange_rate'] : (float) $invoice->exchange_rate,
                $data['invoice_date'] ?? $invoice->invoice_date?->toDateString(),
            );
            $invoice->update([
                'invoice_date' => $data['invoice_date'] ?? $invoice->invoice_date,
                'customer_id' => array_key_exists('customer_id', $data) ? $data['customer_id'] : $invoice->customer_id,
                'warehouse_id' => array_key_exists('warehouse_id', $data) ? $data['warehouse_id'] : $invoice->warehouse_id,
                'branch_id' => array_key_exists('branch_id', $data) ? $data['branch_id'] : $invoice->branch_id,
                'notes' => array_key_exists('notes', $data) ? $data['notes'] : $invoice->notes,
                'status' => $data['status'] ?? $invoice->status,
                'currency' => $fx['currency'],
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $fx['base_amount'],
                'subtotal' => $subtotal,
                'tax_amount' => $tax,
                'total' => $total,
            ]);
            $invoice->items()->delete();
            foreach ($normalized as $line) {
                $invoice->items()->create($line);
            }

            return $invoice->fresh(['items.product.unit', 'customer', 'warehouse', 'branch']);
        });
    }

    public function deletePrintInvoice(PrintInvoice $invoice): void
    {
        DB::transaction(function () use ($invoice) {
            $invoice->items()->delete();
            $invoice->delete();
        });
    }

    public function deleteOrder(SalesOrder $order): void
    {
        if ($order->status === 'converted') {
            throw ValidationException::withMessages([
                'status' => ['لا يمكن حذف أمر محوّل.'],
            ]);
        }

        if ($order->status !== 'draft') {
            throw ValidationException::withMessages([
                'status' => ['يمكن حذف أوامر البيع المسودة فقط.'],
            ]);
        }

        DB::transaction(function () use ($order) {
            $order->items()->delete();
            $order->delete();
        });
    }

    public function deleteInvoice(SalesInvoice $invoice): void
    {
        $this->assertDraftNotPosted($invoice->status);

        DB::transaction(function () use ($invoice) {
            $invoice->lines()->delete();
            $invoice->delete();
        });
    }

    public function deleteReturn(SalesReturn $ret): void
    {
        $this->assertDraftNotPosted($ret->status);

        DB::transaction(function () use ($ret) {
            $ret->lines()->delete();
            $ret->delete();
        });
    }

    public function deleteReceipt(Receipt $receipt): void
    {
        $this->assertDraftNotPosted($receipt->status);

        if ($receipt->journal_entry_id) {
            throw ValidationException::withMessages([
                'status' => ['لا يمكن حذف سند مرتبط بقيد محاسبي.'],
            ]);
        }

        $receipt->delete();
    }

    protected function assertDraftNotPosted(string $status): void
    {
        if ($status === 'posted') {
            throw ValidationException::withMessages([
                'status' => ['لا يمكن حذف مستند مرحّل. يمكنك إلغاؤه إن وُجدت خاصية void'],
            ]);
        }

        if ($status !== 'draft') {
            throw ValidationException::withMessages([
                'status' => ['يمكن حذف المسودات فقط.'],
            ]);
        }
    }

    protected function resolveWarehouseId(?int $warehouseId): ?int
    {
        if ($warehouseId) {
            return $warehouseId;
        }

        $default = Setting::getValue('default_warehouse_id');

        return $default ? (int) $default : null;
    }

    protected function resolveSalesBranchId(?int $branchId, ?int $warehouseId, ?int $fallbackBranchId = null): ?int
    {
        if ($branchId) {
            return $branchId;
        }

        if ($warehouseId) {
            $warehouseBranchId = \App\Models\Warehouse::query()->whereKey($warehouseId)->value('branch_id');
            if ($warehouseBranchId) {
                return (int) $warehouseBranchId;
            }
        }

        return $fallbackBranchId ? (int) $fallbackBranchId : null;
    }

    protected function resolveReceiptBranchId(Receipt $receipt): ?int
    {
        if ($receipt->sales_invoice_id) {
            $invoiceBranchId = SalesInvoice::query()->whereKey($receipt->sales_invoice_id)->value('branch_id');
            if ($invoiceBranchId) {
                return (int) $invoiceBranchId;
            }
        }

        $customerBranchId = Customer::query()->whereKey($receipt->customer_id)->value('branch_id');
        if ($customerBranchId) {
            return (int) $customerBranchId;
        }

        if ($receipt->cash_box_id) {
            $cashBoxBranchId = \App\Models\CashBox::query()->whereKey($receipt->cash_box_id)->value('branch_id');
            if ($cashBoxBranchId) {
                return (int) $cashBoxBranchId;
            }
        }

        if ($receipt->bank_id) {
            $bankBranchId = \App\Models\Bank::query()->whereKey($receipt->bank_id)->value('branch_id');
            if ($bankBranchId) {
                return (int) $bankBranchId;
            }
        }

        return null;
    }

    protected function assertCustomerCreditLimit(int $customerId, float $additionalAmount): void
    {
        $customer = Customer::query()->findOrFail($customerId);
        $limit = (float) $customer->credit_limit;

        if ($limit <= 0) {
            return;
        }

        $statement = $this->customerStatement($customer);
        $projected = (float) $statement['balance'] + $additionalAmount;

        if ($projected > $limit) {
            throw ValidationException::withMessages([
                'customer_id' => [
                    sprintf(
                        'تجاوز حد الائتمان للعميل (%s). الرصيد الحالي: %s — الحد: %s (%s)',
                        $customer->name,
                        number_format((float) $statement['balance'], 2),
                        number_format($limit, 2),
                        $this->currencies->baseCurrency(),
                    ),
                ],
            ]);
        }
    }
}
