<?php

namespace App\Http\Controllers\Api;

use App\Models\PurchaseInvoice;
use App\Models\PurchaseReturn;
use App\Services\PurchaseService;
use App\Support\ListSearch;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

class PurchaseReturnController extends ApiController
{
    public function __construct(protected PurchaseService $purchases) {}

    public function index(Request $request): JsonResponse
    {
        $this->authorizePermission('purchases.view');
        $query = PurchaseReturn::query()->with(['supplier', 'warehouse'])->latest('id');
        ListSearch::apply(
            $query,
            $request,
            ListSearch::documentColumns('return_number'),
            array_merge(
                ListSearch::supplierRelations(),
                ListSearch::placeRelations(withBranch: false),
                ListSearch::productLineRelations('lines.product'),
            ),
        );

        $rows = $query->get();
        ListSearch::appendMatchedProductLines($rows, $request, 'lines');

        return $this->ok($rows);
    }

    public function store(Request $request): JsonResponse
    {
        $this->authorizePermission('purchases.manage');
        $data = $request->validate([
            'return_date' => ['required', 'date'],
            'supplier_id' => ['required', 'exists:suppliers,id'],
            'purchase_invoice_id' => ['nullable', 'exists:purchase_invoices,id'],
            'warehouse_id' => ['nullable', 'exists:warehouses,id'],
            'currency' => ['nullable', 'string', 'max:8'],
            'exchange_rate' => ['nullable', 'numeric', 'gt:0'],
            'notes' => ['nullable', 'string'],
            'status' => ['nullable', 'in:draft,posted'],
            'customs_amount' => ['nullable', 'numeric', 'min:0'],
            'transport_fees' => ['nullable', 'numeric', 'min:0'],
            'fines_amount' => ['nullable', 'numeric', 'min:0'],
            'other_fees' => ['nullable', 'numeric', 'min:0'],
            'lines' => ['nullable', 'array'],
            'lines.*.product_id' => ['required', 'exists:products,id'],
            'lines.*.quantity' => ['required', 'numeric', 'gt:0'],
            'lines.*.unit_cost' => ['required', 'numeric', 'min:0'],
            'lines.*.batch_no' => ['nullable', 'string', 'max:64'],
            'lines.*.serial_no' => ['nullable', 'string', 'max:64'],
        ]);

        return $this->ok($this->purchases->createReturn($data, $data['lines'] ?? [], $request->user()), 201);
    }

    public function show(PurchaseReturn $purchaseReturn): JsonResponse
    {
        $this->authorizePermission('purchases.view');

        return $this->ok($purchaseReturn->load([
            'supplier',
            'warehouse',
            'invoice',
            'cashBox',
            'lines.product.unit',
            'allocations.invoice',
            'journalEntry',
        ]));
    }

    public function storeFullFromInvoice(Request $request, PurchaseInvoice $purchaseInvoice): JsonResponse
    {
        $this->authorizePermission('purchases.manage');
        $data = $request->validate([
            'return_date' => ['nullable', 'date'],
            'notes' => ['nullable', 'string'],
        ]);

        $ret = $this->purchases->createFullReturnFromInvoice(
            $purchaseInvoice,
            $request->user(),
            $data['return_date'] ?? null,
            $data['notes'] ?? null,
        );

        return $this->ok($ret->load(['lines.product', 'supplier', 'warehouse', 'allocations.invoice']), 201);
    }

    public function post(PurchaseReturn $purchaseReturn): JsonResponse
    {
        $this->authorizePermission('purchases.manage');

        return $this->ok($this->purchases->postReturn($purchaseReturn, request()->user()));
    }

    public function destroy(PurchaseReturn $purchaseReturn): JsonResponse
    {
        $this->authorizePermission('purchases.manage');
        $this->purchases->deleteReturn($purchaseReturn);

        return response()->json(['message' => 'تم حذف مرتجع المشتريات.']);
    }
}
