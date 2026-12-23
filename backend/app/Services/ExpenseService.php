<?php

namespace App\Services;

use App\Models\Account;
use App\Models\CashBox;
use App\Models\Expense;
use App\Models\ExpenseType;
use App\Models\JournalEntry;
use App\Models\User;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

class ExpenseService
{
    public const FALLBACK_ACCOUNT_CODE = '5104';

    public function __construct(
        protected JournalEntryService $journals,
        protected AuditLogger $audit,
        protected CurrencyService $currencies,
        protected CashService $cash,
    ) {}

    /**
     * Ensure the default expense types exist (only when the table is empty).
     */
    public function ensureDefaultTypes(): void
    {
        if (ExpenseType::query()->exists()) {
            return;
        }

        $rent = Account::query()->where('code', '5103')->value('id');
        $general = Account::query()->where('code', self::FALLBACK_ACCOUNT_CODE)->value('id');

        $defaults = [
            ['name' => 'إيجار', 'account_id' => $rent ?: $general, 'sort_order' => 1],
            ['name' => 'كهرباء', 'account_id' => $general, 'sort_order' => 2],
            ['name' => 'مواصلات', 'account_id' => $general, 'sort_order' => 3],
            ['name' => 'عامة', 'account_id' => $general, 'sort_order' => 4],
        ];

        foreach ($defaults as $row) {
            ExpenseType::query()->firstOrCreate(['name' => $row['name']], $row + ['is_active' => true]);
        }
    }

    public function nextNumber(): string
    {
        $year = now()->format('Y');
        $full = "EXP-{$year}-";
        $last = Expense::query()
            ->where('expense_number', 'like', $full.'%')
            ->orderByDesc('expense_number')
            ->value('expense_number');
        $seq = $last ? ((int) substr((string) $last, strlen($full))) + 1 : 1;

        return $full.str_pad((string) $seq, 5, '0', STR_PAD_LEFT);
    }

    public function create(array $data, User $user): Expense
    {
        return DB::transaction(function () use ($data, $user) {
            $fields = $this->prepareFields($data);

            $expense = Expense::query()->create($fields + [
                'expense_number' => $this->nextNumber(),
                'status' => 'draft',
                'created_by' => $user->id,
            ]);

            if (($data['status'] ?? 'draft') === 'posted') {
                return $this->post($expense, $user);
            }

            return $this->loadRelations($expense);
        });
    }

    public function update(Expense $expense, array $data, User $user): Expense
    {
        return DB::transaction(function () use ($expense, $data, $user) {
            $expense = Expense::query()->lockForUpdate()->findOrFail($expense->id);

            if ($expense->status === 'posted') {
                $this->unpost($expense, $user);
                $expense = $expense->fresh();
            }

            if ($expense->status !== 'draft') {
                throw ValidationException::withMessages([
                    'status' => ['يمكن تعديل المسودات فقط.'],
                ]);
            }

            $merged = array_merge([
                'expense_date' => $expense->expense_date?->toDateString(),
                'expense_type_id' => $expense->expense_type_id,
                'cash_box_id' => $expense->cash_box_id,
                'amount' => $expense->amount,
                'currency' => $expense->currency,
                'exchange_rate' => $expense->exchange_rate,
                'reference_number' => $expense->reference_number,
                'description' => $expense->description,
                'notes' => $expense->notes,
            ], $data);

            $expense->update($this->prepareFields($merged));

            if (($data['status'] ?? 'draft') === 'posted') {
                return $this->post($expense->fresh(), $user);
            }

            return $this->loadRelations($expense->fresh());
        });
    }

    public function post(Expense $expense, User $user): Expense
    {
        if ($expense->status === 'posted') {
            throw ValidationException::withMessages(['status' => ['المصروف مرحّل مسبقاً.']]);
        }

        $posted = DB::transaction(function () use ($expense, $user) {
            $expense = Expense::query()->lockForUpdate()->findOrFail($expense->id);
            if ($expense->status === 'posted') {
                throw ValidationException::withMessages(['status' => ['المصروف مرحّل مسبقاً.']]);
            }

            $expense->load(['expenseType', 'cashBox']);
            $box = $expense->cashBox ?: CashBox::query()->findOrFail($expense->cash_box_id);
            $currency = strtoupper((string) $expense->currency);
            $asOf = $expense->expense_date->toDateString();

            $this->cash->assertCashBoxCurrency((int) $box->id, $currency);

            $available = $this->cash->cashBoxCurrencyBalance($box);
            if ($available + 0.0001 < (float) $expense->amount) {
                throw ValidationException::withMessages([
                    'amount' => ["رصيد الصندوق غير كافٍ. المتاح: {$available} {$currency}"],
                ]);
            }

            // Convert to base via CurrencyService (stored rate is authoritative when present).
            $fx = $this->currencies->resolveDocumentFx(
                (float) $expense->amount,
                $currency,
                (float) $expense->exchange_rate > 0 ? (float) $expense->exchange_rate : null,
                $asOf,
            );
            $baseAmount = (float) $fx['base_amount'];
            $expense->update([
                'exchange_rate' => $fx['exchange_rate'],
                'base_amount' => $baseAmount,
            ]);
            if ($baseAmount <= 0) {
                throw ValidationException::withMessages(['amount' => ['تعذر تحويل المبلغ إلى العملة الأساسية.']]);
            }

            $debitAccount = $this->resolveExpenseAccount($expense->expenseType);
            $creditAccount = $this->cash->resolveCashBoxAccount($box);

            $label = $expense->expenseType?->name ?? 'مصروف';
            $entry = $this->journals->create([
                'entry_date' => $asOf,
                'branch_id' => $box->branch_id,
                'description' => trim("مصروف {$expense->expense_number} - {$label}"
                    .($expense->description ? ' - '.$expense->description : '')),
                'reference' => $expense->reference_number ?: $expense->expense_number,
                'status' => 'posted',
            ], [
                ['account_id' => $debitAccount->id, 'debit' => $baseAmount, 'credit' => 0, 'memo' => $label],
                ['account_id' => $creditAccount->id, 'debit' => 0, 'credit' => $baseAmount, 'memo' => 'صرف من '.$box->name],
            ], $user);

            $expense->update([
                'status' => 'posted',
                'journal_entry_id' => $entry->id,
                'base_amount' => $baseAmount,
            ]);

            $this->audit->log($user, 'expense.posted', $expense);

            return $this->loadRelations($expense->fresh());
        });

        BackupTrigger::requestAfterInvoice('expense');

        return $posted;
    }

    public function delete(Expense $expense, ?User $user = null): void
    {
        DB::transaction(function () use ($expense, $user) {
            $expense = Expense::query()->lockForUpdate()->findOrFail($expense->id);

            if ($expense->status === 'posted') {
                $actor = $user ?: User::query()->find($expense->created_by);
                if (! $actor) {
                    throw ValidationException::withMessages([
                        'status' => ['تعذر إلغاء ترحيل المصروف قبل الحذف.'],
                    ]);
                }
                $this->unpost($expense, $actor);
                $expense = $expense->fresh();
            }

            if ($expense->status !== 'draft') {
                throw ValidationException::withMessages([
                    'status' => ['يمكن حذف المسودات فقط.'],
                ]);
            }

            if ($expense->journal_entry_id) {
                throw ValidationException::withMessages([
                    'status' => ['لا يمكن حذف مصروف مرتبط بقيد محاسبي.'],
                ]);
            }

            $expense->delete();
        });
    }

    /**
     * Reverse a posted expense: void its journal and return it to draft.
     * Cash-box balance recalculates from posted expenses only.
     */
    public function unpost(Expense $expense, User $user): Expense
    {
        if ($expense->status !== 'posted') {
            return $this->loadRelations($expense);
        }

        $unposted = DB::transaction(function () use ($expense, $user) {
            $expense = Expense::query()->lockForUpdate()->findOrFail($expense->id);
            if ($expense->status !== 'posted') {
                return $this->loadRelations($expense);
            }

            if ($expense->journal_entry_id) {
                $entry = JournalEntry::query()->find($expense->journal_entry_id);
                if ($entry && $entry->status === 'posted') {
                    $this->journals->void($entry);
                }
            }

            $expense->update([
                'status' => 'draft',
                'journal_entry_id' => null,
            ]);

            $this->audit->log($user, 'expense.unposted', $expense);

            return $this->loadRelations($expense->fresh());
        });

        BackupTrigger::requestAfterInvoice('expense');

        return $unposted;
    }

    /**
     * Aggregate posted expenses by type with native per-currency totals (not converted).
     *
     * @return array{
     *   currencies: list<string>,
     *   rows: list<array{expense_type_id:?int, type_name:string, count:int, amounts:array<string,float>, currencies:list<array{currency:string, total:float}>}>,
     *   totals: array<string,float>,
     *   count: int
     * }
     */
    public function summaryByType(?string $from = null, ?string $to = null): array
    {
        $query = Expense::query()
            ->with('expenseType')
            ->where('status', 'posted');

        if ($from) {
            $query->whereDate('expense_date', '>=', $from);
        }
        if ($to) {
            $query->whereDate('expense_date', '<=', $to);
        }

        /** @var Collection<int, Expense> $rows */
        $rows = $query->orderBy('id')->get();

        $currencySet = [];
        foreach ($rows as $expense) {
            $currencySet[strtoupper((string) $expense->currency)] = true;
        }
        $currencies = array_keys($currencySet);
        sort($currencies);

        $grouped = $rows->groupBy(fn (Expense $e) => (string) ($e->expense_type_id ?? 0));

        $out = [];
        $totals = array_fill_keys($currencies, 0.0);

        foreach ($grouped as $typeId => $items) {
            /** @var Collection<int, Expense> $items */
            $first = $items->first();
            $amounts = array_fill_keys($currencies, 0.0);
            foreach ($items as $expense) {
                $cur = strtoupper((string) $expense->currency);
                $amt = round((float) $expense->amount, 2);
                $amounts[$cur] = round(($amounts[$cur] ?? 0) + $amt, 2);
                $totals[$cur] = round(($totals[$cur] ?? 0) + $amt, 2);
            }

            $byCurrency = [];
            foreach ($amounts as $currency => $total) {
                if (abs($total) > 0.0001) {
                    $byCurrency[] = ['currency' => $currency, 'total' => $total];
                }
            }

            $out[] = [
                'expense_type_id' => $typeId === '0' ? null : (int) $typeId,
                'type_name' => $first?->expenseType?->name ?? '—',
                'count' => $items->count(),
                'amounts' => $amounts,
                'currencies' => $byCurrency,
            ];
        }

        usort($out, function ($a, $b) {
            $sumA = array_sum($a['amounts']);
            $sumB = array_sum($b['amounts']);

            return $sumB <=> $sumA ?: strcmp($a['type_name'], $b['type_name']);
        });

        return [
            'currencies' => $currencies,
            'rows' => $out,
            'totals' => $totals,
            'count' => $rows->count(),
        ];
    }

    /**
     * Validate + normalise create/update payload into model fields.
     *
     * @return array<string, mixed>
     */
    protected function prepareFields(array $data): array
    {
        $type = ExpenseType::query()->find($data['expense_type_id'] ?? null);
        if (! $type) {
            throw ValidationException::withMessages(['expense_type_id' => ['نوع المصروف غير موجود.']]);
        }
        if (! $type->is_active) {
            throw ValidationException::withMessages(['expense_type_id' => ['نوع المصروف غير مفعّل.']]);
        }

        $amount = round((float) ($data['amount'] ?? 0), 2);
        if ($amount <= 0) {
            throw ValidationException::withMessages(['amount' => ['المبلغ يجب أن يكون أكبر من صفر.']]);
        }

        $box = CashBox::query()->find($data['cash_box_id'] ?? null);
        if (! $box) {
            throw ValidationException::withMessages(['cash_box_id' => ['الصندوق المحدد غير موجود.']]);
        }

        $currency = strtoupper((string) ($data['currency'] ?? '')) ?: strtoupper((string) ($box->currency ?: $this->currencies->baseCurrency()));
        $this->cash->assertCashBoxCurrency((int) $box->id, $currency);

        $fx = $this->currencies->resolveDocumentFx(
            $amount,
            $currency,
            isset($data['exchange_rate']) && $data['exchange_rate'] !== '' ? (float) $data['exchange_rate'] : null,
            $data['expense_date'] ?? null,
        );

        $reference = isset($data['reference_number']) ? trim((string) $data['reference_number']) : null;

        return [
            'expense_date' => $data['expense_date'],
            'expense_type_id' => $type->id,
            'cash_box_id' => $box->id,
            'amount' => $amount,
            'currency' => $fx['currency'],
            'exchange_rate' => $fx['exchange_rate'],
            'base_amount' => $fx['base_amount'],
            'reference_number' => $reference !== '' ? $reference : null,
            'description' => $data['description'] ?? null,
            'notes' => $data['notes'] ?? null,
        ];
    }

    protected function resolveExpenseAccount(?ExpenseType $type): Account
    {
        if ($type?->account_id) {
            $account = Account::query()->find($type->account_id);
            if ($account && ! $account->is_group && $account->is_active) {
                return $account;
            }
        }

        return Account::query()->where('code', self::FALLBACK_ACCOUNT_CODE)->firstOrFail();
    }

    protected function loadRelations(Expense $expense): Expense
    {
        return $expense->load(['expenseType', 'cashBox', 'journalEntry', 'creator'])->loadCount('attachments');
    }
}
