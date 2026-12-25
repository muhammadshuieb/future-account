<?php

namespace App\Http\Controllers\Api;

use App\Models\Account;
use App\Models\CashBox;
use App\Models\CashBoxOpeningEntry;
use App\Services\CashBoxGlService;
use App\Services\CashService;
use App\Support\ListSearch;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

class CashBoxController extends ApiController
{
    public function __construct(
        protected CashService $cash,
        protected CashBoxGlService $cashBoxGl,
    ) {}

    public function index(Request $request): JsonResponse
    {
        $this->authorizeAnyPermission(['cash.view', 'sales.view', 'sales.orders.edit', 'purchases.view']);

        $query = CashBox::query()->with(['branch', 'account', 'openingEntries'])->orderBy('code');
        ListSearch::apply($query, $request, ['name', 'code', 'currency'], [
            'branch' => ['name', 'code', 'city'],
            'account' => ['code', 'name', 'name_en'],
        ]);
        $boxes = $query->get()
            ->map(function (CashBox $box) {
                $box->setAttribute('balance', $this->cash->cashBoxCurrencyBalance($box));

                return $box;
            });

        return $this->ok($boxes);
    }

    public function store(Request $request): JsonResponse
    {
        $this->authorizePermission('cash.manage');
        $data = $request->validate($this->rules());

        $data['currency'] = strtoupper($data['currency'] ?? 'USD');
        $this->assertPostableCashAccount((int) $data['account_id']);
        $this->assertAccountNotUsedByOtherBox((int) $data['account_id']);

        if (! empty($data['is_default'])) {
            CashBox::query()->where('is_default', true)->update(['is_default' => false]);
        }

        $box = DB::transaction(function () use ($data, $request) {
            $entries = $this->normalizeOpeningEntries($data);
            $opening = $this->sumOpeningEntries($entries);
            unset($data['opening_entries']);
            $data['opening_balance'] = $opening;

            $box = CashBox::query()->create($data);
            $this->syncOpeningEntries($box, $entries, $request->user()?->id);
            $this->cash->syncOpeningJournal($box->fresh(), $request->user());

            return $box->load(['branch', 'account', 'openingEntries']);
        });

        if ($box->is_default) {
            \App\Models\Setting::setValue('default_cash_box_id', (string) $box->id, 'cash', 'string', 'الصندوق الرئيسي الافتراضي');
        }
        $box->setAttribute('balance', $this->cash->cashBoxCurrencyBalance($box));

        return $this->ok($box, 201);
    }

    public function update(Request $request, CashBox $cashBox): JsonResponse
    {
        $this->authorizePermission('cash.manage');
        $data = $request->validate($this->rules($cashBox->id));

        if (isset($data['currency'])) {
            $data['currency'] = strtoupper($data['currency']);
        }

        $this->assertPostableCashAccount((int) $data['account_id']);
        $this->assertAccountNotUsedByOtherBox((int) $data['account_id'], $cashBox->id);

        if (! empty($data['is_default'])) {
            CashBox::query()->where('id', '!=', $cashBox->id)->where('is_default', true)->update(['is_default' => false]);
        }

        $fresh = DB::transaction(function () use ($cashBox, $data, $request) {
            $entries = array_key_exists('opening_entries', $data)
                ? $this->normalizeOpeningEntries($data)
                : null;

            unset($data['opening_entries']);
            if ($entries !== null) {
                $data['opening_balance'] = $this->sumOpeningEntries($entries);
            }

            $cashBox->update($data);
            if ($entries !== null) {
                $this->syncOpeningEntries($cashBox, $entries, $request->user()?->id);
            }
            if ($entries !== null || array_key_exists('opening_balance', $data)) {
                $this->cash->syncOpeningJournal($cashBox->fresh(), $request->user());
            }

            return $cashBox->fresh(['branch', 'account', 'openingEntries']);
        });

        if ($fresh->is_default) {
            \App\Models\Setting::setValue('default_cash_box_id', (string) $fresh->id, 'cash', 'string', 'الصندوق الرئيسي الافتراضي');
        }
        $fresh->setAttribute('balance', $this->cash->cashBoxCurrencyBalance($fresh));

        return $this->ok($fresh);
    }

    public function destroy(CashBox $cashBox): JsonResponse
    {
        $this->authorizePermission('cash.manage');
        $cashBox->delete();

        return response()->json(['message' => 'تم الحذف.']);
    }

    /**
     * Suggest the default GL account for a currency (used by CashBanks UI).
     */
    public function suggestAccount(Request $request): JsonResponse
    {
        $this->authorizePermission('cash.view');
        $data = $request->validate([
            'currency' => ['required', 'string', 'max:8'],
            'exclude_box_id' => ['nullable', 'integer', 'exists:cash_boxes,id'],
        ]);

        $this->cashBoxGl->ensureStandardCurrencyAccounts();
        $currency = strtoupper($data['currency']);
        $account = $this->cashBoxGl->ensureCurrencyAccount($currency);

        $taken = CashBox::query()
            ->where('account_id', $account->id)
            ->when(
                ! empty($data['exclude_box_id']),
                fn ($q) => $q->where('id', '!=', (int) $data['exclude_box_id'])
            )
            ->exists();

        if ($taken) {
            return $this->ok([
                'account' => null,
                'suggested_code' => null,
                'currency' => $currency,
                'message' => 'الحساب الافتراضي لهذه العملة مرتبط بصندوق آخر — اختر أو أنشئ حساباً مستقلاً.',
                'defaults' => CashBoxGlService::CURRENCY_DEFAULTS[$currency] ?? null,
            ]);
        }

        return $this->ok([
            'account' => $account,
            'suggested_code' => $account->code,
            'currency' => $currency,
            'message' => null,
            'defaults' => CashBoxGlService::CURRENCY_DEFAULTS[$currency] ?? null,
        ]);
    }

    /**
     * @return array<string, array<int, mixed>>
     */
    protected function rules(?int $exceptId = null): array
    {
        $codeRule = $exceptId
            ? ['required', 'string', 'max:32', 'unique:cash_boxes,code,'.$exceptId]
            : ['required', 'string', 'max:32', 'unique:cash_boxes,code'];

        return [
            'code' => $codeRule,
            'name' => ['required', 'string', 'max:255'],
            'branch_id' => ['nullable', 'exists:branches,id'],
            'account_id' => ['required', 'exists:accounts,id'],
            'opening_balance' => ['nullable', 'numeric'],
            'opening_entries' => ['nullable', 'array'],
            'opening_entries.*.amount' => ['required', 'numeric'],
            'opening_entries.*.note' => ['nullable', 'string', 'max:500'],
            'currency' => ['nullable', 'string', 'max:8'],
            'is_active' => ['boolean'],
            'is_default' => ['boolean'],
        ];
    }

    /**
     * @param  array<string, mixed>  $data
     * @return list<array{amount:float, note:?string}>
     */
    protected function normalizeOpeningEntries(array $data): array
    {
        if (array_key_exists('opening_entries', $data) && is_array($data['opening_entries'])) {
            $out = [];
            foreach ($data['opening_entries'] as $row) {
                if (! is_array($row)) {
                    continue;
                }
                $amount = round((float) ($row['amount'] ?? 0), 2);
                $note = isset($row['note']) ? trim((string) $row['note']) : '';
                if (abs($amount) < 0.0001 && $note === '') {
                    continue;
                }
                $out[] = [
                    'amount' => $amount,
                    'note' => $note !== '' ? $note : null,
                ];
            }

            return $out;
        }

        // Legacy single-field fallback when opening_entries is omitted.
        $legacy = round((float) ($data['opening_balance'] ?? 0), 2);
        if (abs($legacy) < 0.0001) {
            return [];
        }

        return [[
            'amount' => $legacy,
            'note' => 'رصيد افتتاحي',
        ]];
    }

    /**
     * @param  list<array{amount:float, note:?string}>  $entries
     */
    protected function sumOpeningEntries(array $entries): float
    {
        return round(array_sum(array_map(fn (array $e) => (float) $e['amount'], $entries)), 2);
    }

    /**
     * @param  list<array{amount:float, note:?string}>  $entries
     */
    protected function syncOpeningEntries(CashBox $box, array $entries, ?int $userId): void
    {
        CashBoxOpeningEntry::query()->where('cash_box_id', $box->id)->delete();

        foreach (array_values($entries) as $index => $entry) {
            CashBoxOpeningEntry::query()->create([
                'cash_box_id' => $box->id,
                'amount' => $entry['amount'],
                'note' => $entry['note'],
                'sort_order' => $index + 1,
                'created_by' => $userId,
            ]);
        }
    }

    protected function assertPostableCashAccount(int $accountId): void
    {
        $account = Account::query()->findOrFail($accountId);
        if ($account->is_group || ! $account->is_active) {
            throw ValidationException::withMessages([
                'account_id' => ['يجب اختيار حساب محاسبي تفصيلي نشط (غير تجميعي).'],
            ]);
        }
        if ($account->type !== 'asset') {
            throw ValidationException::withMessages([
                'account_id' => ['حساب الصندوق يجب أن يكون من نوع أصول.'],
            ]);
        }
    }

    protected function assertAccountNotUsedByOtherBox(int $accountId, ?int $exceptBoxId = null): void
    {
        $taken = CashBox::query()
            ->where('account_id', $accountId)
            ->when($exceptBoxId, fn ($q) => $q->where('id', '!=', $exceptBoxId))
            ->exists();

        if ($taken) {
            throw ValidationException::withMessages([
                'account_id' => ['هذا الحساب المحاسبي مرتبط بصندوق آخر. لكل صندوق حساب مستقل لترحيل الصرف.'],
            ]);
        }
    }
}
