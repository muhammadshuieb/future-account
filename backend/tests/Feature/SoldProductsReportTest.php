<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\Product;
use App\Models\SalesReturn;
use App\Models\Supplier;
use App\Models\User;
use App\Models\Warehouse;
use App\Services\CurrencyService;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\ErpDemoSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class SoldProductsReportTest extends TestCase
{
    use RefreshDatabase;

    protected Warehouse $warehouse;

    protected Customer $customer;

    protected Supplier $supplier;

    protected Product $product;

    protected function setUp(): void
    {
        parent::setUp();

        $this->seed([
            RolesAndPermissionsSeeder::class,
            ChartOfAccountsSeeder::class,
            ErpDemoSeeder::class,
        ]);
        app(CurrencyService::class)->ensureSeeded();

        $user = User::factory()->create(['is_active' => true]);
        $user->assignRole('admin');
        Sanctum::actingAs($user);

        $this->warehouse = Warehouse::query()->where('code', 'WH-01')->firstOrFail();
        $this->customer = Customer::query()->where('code', 'CUS-001')->firstOrFail();
        $this->supplier = Supplier::query()->where('code', 'SUP-001')->firstOrFail();
        $this->product = Product::query()->where('sku', 'PRD-001')->firstOrFail();
    }

    public function test_sold_products_keeps_voided_return_when_its_journal_stays_posted(): void
    {
        $this->postJson('/api/purchase-invoices', [
            'invoice_date' => now()->toDateString(),
            'supplier_id' => $this->supplier->id,
            'warehouse_id' => $this->warehouse->id,
            'payment_type' => 'credit',
            'status' => 'posted',
            'lines' => [[
                'product_id' => $this->product->id,
                'quantity' => 10,
                'unit_cost' => 40,
                'tax_rate' => 0,
            ]],
        ])->assertCreated();

        $invoice = $this->postJson('/api/sales-invoices', [
            'invoice_date' => now()->toDateString(),
            'customer_id' => $this->customer->id,
            'warehouse_id' => $this->warehouse->id,
            'payment_type' => 'credit',
            'status' => 'posted',
            'lines' => [[
                'product_id' => $this->product->id,
                'quantity' => 4,
                'unit_price' => 100,
                'tax_rate' => 0,
            ]],
        ])->assertCreated()->json('data');

        $return = $this->postJson('/api/sales-returns', [
            'return_date' => now()->toDateString(),
            'customer_id' => $this->customer->id,
            'sales_invoice_id' => $invoice['id'],
            'warehouse_id' => $this->warehouse->id,
            'status' => 'posted',
            'lines' => [[
                'product_id' => $this->product->id,
                'quantity' => 1,
                'unit_price' => 100,
                'tax_rate' => 0,
            ]],
        ])->assertCreated()->json('data');

        $voided = SalesReturn::query()->findOrFail($return['id']);
        $voided->update(['status' => 'void']);
        $this->assertSame('posted', $voided->journalEntry()->value('status'));

        $from = now()->toDateString();
        $to = now()->toDateString();

        $report = $this->getJson("/api/reports/sold-products?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');
        $trial = $this->getJson("/api/reports/trial-balance?as_of={$to}")
            ->assertOk()
            ->json('data');
        $sales = collect($trial['rows'])->firstWhere('code', '4101');
        $salesNet = round((float) $sales['credit'] - (float) $sales['debit'], 2);

        $row = collect($report['rows'])->firstWhere('product_id', $this->product->id);

        $this->assertEqualsWithDelta(300.0, (float) $report['total'], 0.01);
        $this->assertEqualsWithDelta(3.0, (float) $report['total_quantity'], 0.001);
        $this->assertEqualsWithDelta(100.0, (float) ($row['amount_returned'] ?? 0), 0.01);
        $this->assertEqualsWithDelta($salesNet, (float) $report['total'], 0.01);

        $voided->journalEntry()->update(['status' => 'void']);

        $afterJournalVoid = $this->getJson("/api/reports/sold-products?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');
        $this->assertEqualsWithDelta(400.0, (float) $afterJournalVoid['total'], 0.01);
        $this->assertEqualsWithDelta(4.0, (float) $afterJournalVoid['total_quantity'], 0.001);
    }
}
