<?php

namespace App\Http\Controllers\Api;

use App\Models\Expense;
use App\Services\ExpenseService;
use App\Support\ListSearch;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

class ExpenseController extends ApiController
{
    public function __construct(protected ExpenseService $expenses) {}

    public function index(Request $request): JsonResponse
    {
        $this->authorizePermission('expenses.view');
        $query = Expense::query()
            ->with(['expenseType', 'cashBox'])
            ->withCount('attachments')
            ->latest('expense_date')
            ->latest('id');

        if ($request->filled('expense_type_id')) {
            $query->where('expense_type_id', (int) $request->input('expense_type_id'));
        }
        if ($request->filled('status') && in_array($request->input('status'), ['draft', 'posted'], true)) {
            $query->where('status', $request->input('status'));
        }
        if ($request->filled('currency')) {
            $query->where('currency', strtoupper((string) $request->input('currency')));
        }
        if ($request->filled('from')) {
            $query->whereDate('expense_date', '>=', $request->input('from'));
        }
        if ($request->filled('to')) {
            $query->whereDate('expense_date', '<=', $request->input('to'));
        }

        ListSearch::apply(
            $query,
            $request,
            ListSearch::documentColumns('expense_number', ['reference_number', 'description', 'expense_date']),
            [
                'expenseType' => ['name'],
                'cashBox' => ['name', 'code'],
            ],
        );

        return $this->ok($query->get());
    }

    public function summary(Request $request): JsonResponse
    {
        $this->authorizePermission('expenses.view');
        $data = $request->validate([
            'from' => ['nullable', 'date'],
            'to' => ['nullable', 'date'],
        ]);

        $rows = $this->expenses->summaryByType($data['from'] ?? null, $data['to'] ?? null);
        $baseTotal = round(array_sum(array_column($rows, 'base_total')), 2);

        return $this->ok([
            'from' => $data['from'] ?? null,
            'to' => $data['to'] ?? null,
            'currency' => app(\App\Services\CurrencyService::class)->baseCurrency(),
            'rows' => $rows,
            'base_total' => $baseTotal,
            'count' => array_sum(array_column($rows, 'count')),
        ]);
    }

    public function show(Expense $expense): JsonResponse
    {
        $this->authorizePermission('expenses.view');

        return $this->ok(
            $expense->load(['expenseType', 'cashBox', 'journalEntry.details.account', 'creator', 'attachments'])
        );
    }

    public function store(Request $request): JsonResponse
    {
        $this->authorizePermission('expenses.manage');
        $data = $request->validate($this->rules());

        return $this->ok($this->expenses->create($data, $request->user()), 201);
    }

    public function update(Request $request, Expense $expense): JsonResponse
    {
        $this->authorizePermission('expenses.manage');
        $data = $request->validate($this->rules());

        return $this->ok($this->expenses->update($expense, $data, $request->user()));
    }

    public function post(Expense $expense): JsonResponse
    {
        $this->authorizePermission('expenses.manage');

        return $this->ok($this->expenses->post($expense, request()->user()));
    }

    public function destroy(Expense $expense): JsonResponse
    {
        $this->authorizePermission('expenses.manage');
        $this->expenses->delete($expense, request()->user());

        return response()->json(['message' => 'تم حذف المصروف.']);
    }

    /**
     * @return array<string, array<int, mixed>>
     */
    protected function rules(): array
    {
        return [
            'expense_date' => ['required', 'date'],
            'expense_type_id' => ['required', 'integer', 'exists:expense_types,id'],
            'cash_box_id' => ['required', 'integer', 'exists:cash_boxes,id'],
            'amount' => ['required', 'numeric', 'gt:0'],
            'currency' => ['nullable', 'string', 'max:8'],
            'exchange_rate' => ['nullable', 'numeric', 'gt:0'],
            'reference_number' => ['nullable', 'string', 'max:255'],
            'description' => ['nullable', 'string'],
            'notes' => ['nullable', 'string'],
            'status' => ['nullable', 'in:draft,posted'],
        ];
    }
}
