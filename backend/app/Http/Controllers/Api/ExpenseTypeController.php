<?php

namespace App\Http\Controllers\Api;

use App\Models\ExpenseType;
use App\Services\ExpenseService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

class ExpenseTypeController extends ApiController
{
    public function __construct(protected ExpenseService $expenses) {}

    public function index(Request $request): JsonResponse
    {
        $this->authorizePermission('expenses.view');
        $this->expenses->ensureDefaultTypes();

        $query = ExpenseType::query()
            ->with('account:id,code,name,name_en')
            ->withCount('expenses')
            ->orderBy('sort_order')
            ->orderBy('name');

        if (! $request->boolean('include_inactive')) {
            $query->where('is_active', true);
        }

        return $this->ok($query->get());
    }

    public function store(Request $request): JsonResponse
    {
        $this->authorizePermission('expenses.manage');
        $data = $request->validate([
            'name' => ['required', 'string', 'max:255', 'unique:expense_types,name'],
            'account_id' => ['nullable', 'integer', 'exists:accounts,id'],
            'is_active' => ['nullable', 'boolean'],
            'sort_order' => ['nullable', 'integer', 'min:0'],
        ]);

        $type = ExpenseType::query()->create([
            'name' => trim($data['name']),
            'account_id' => $data['account_id'] ?? null,
            'is_active' => $data['is_active'] ?? true,
            'sort_order' => $data['sort_order'] ?? ((int) ExpenseType::query()->max('sort_order') + 1),
        ]);

        return $this->ok($type->load('account:id,code,name,name_en'), 201);
    }

    public function update(Request $request, ExpenseType $expenseType): JsonResponse
    {
        $this->authorizePermission('expenses.manage');
        $data = $request->validate([
            'name' => ['sometimes', 'required', 'string', 'max:255', Rule::unique('expense_types', 'name')->ignore($expenseType->id)],
            'account_id' => ['nullable', 'integer', 'exists:accounts,id'],
            'is_active' => ['nullable', 'boolean'],
            'sort_order' => ['nullable', 'integer', 'min:0'],
        ]);

        if (isset($data['name'])) {
            $data['name'] = trim($data['name']);
        }

        $expenseType->update($data);

        return $this->ok($expenseType->fresh()->load('account:id,code,name,name_en'));
    }

    public function destroy(ExpenseType $expenseType): JsonResponse
    {
        $this->authorizePermission('expenses.manage');

        if ($expenseType->expenses()->exists()) {
            $expenseType->update(['is_active' => false]);

            return response()->json([
                'message' => 'النوع مستخدم في مصاريف، تم تعطيله بدلاً من حذفه.',
                'data' => $expenseType->fresh(),
                'deactivated' => true,
            ]);
        }

        $expenseType->delete();

        return response()->json(['message' => 'تم حذف نوع المصروف.', 'deactivated' => false]);
    }
}
