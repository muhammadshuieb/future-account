<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class PurchaseReturn extends Model
{
    protected $fillable = [
        'return_number', 'return_date', 'supplier_id', 'purchase_invoice_id',
        'warehouse_id', 'status', 'currency', 'exchange_rate', 'base_amount',
        'total', 'notes', 'customs_amount', 'transport_fees', 'fines_amount', 'other_fees',
        'applied_amount', 'refund_amount', 'cash_box_id',
        'journal_entry_id', 'refund_journal_entry_id', 'created_by',
    ];

    protected function casts(): array
    {
        return [
            'return_date' => 'date',
            'total' => 'decimal:2',
            'customs_amount' => 'decimal:2',
            'transport_fees' => 'decimal:2',
            'fines_amount' => 'decimal:2',
            'other_fees' => 'decimal:2',
            'applied_amount' => 'decimal:2',
            'refund_amount' => 'decimal:2',
            'exchange_rate' => 'decimal:8',
            'base_amount' => 'decimal:2',
        ];
    }

    /** Optional returned landed-cost extras in document currency. */
    public function extrasTotal(): float
    {
        return round(
            (float) $this->customs_amount
            + (float) $this->transport_fees
            + (float) $this->fines_amount
            + (float) $this->other_fees,
            2
        );
    }

    public function supplier(): BelongsTo { return $this->belongsTo(Supplier::class); }
    public function invoice(): BelongsTo { return $this->belongsTo(PurchaseInvoice::class, 'purchase_invoice_id'); }
    public function warehouse(): BelongsTo { return $this->belongsTo(Warehouse::class); }
    public function cashBox(): BelongsTo { return $this->belongsTo(CashBox::class); }
    public function lines(): HasMany { return $this->hasMany(PurchaseReturnLine::class); }
    public function allocations(): HasMany { return $this->hasMany(PurchaseReturnAllocation::class); }
    public function journalEntry(): BelongsTo { return $this->belongsTo(JournalEntry::class); }
    public function refundJournalEntry(): BelongsTo { return $this->belongsTo(JournalEntry::class, 'refund_journal_entry_id'); }

    /** Portion of return credit not yet applied to invoices or refunded in cash. */
    public function unallocatedAmount(): float
    {
        return round(max(0, (float) $this->total - (float) $this->applied_amount - (float) $this->refund_amount), 2);
    }
}
