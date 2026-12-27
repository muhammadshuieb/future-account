<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\Product;
use App\Models\User;
use App\Models\Warehouse;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\ErpDemoSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class UnitPricePrecisionTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();

        $this->seed([
            RolesAndPermissionsSeeder::class,
            ChartOfAccountsSeeder::class,
            ErpDemoSeeder::class,
        ]);

        $user = User::factory()->create(['is_active' => true]);
        $user->assignRole('admin');
        Sanctum::actingAs($user);
    }

    public function test_sales_order_keeps_a_three_decimal_unit_price(): void
    {
        $customer = Customer::query()->where('code', 'CUS-001')->firstOrFail();
        $warehouse = Warehouse::query()->where('code', 'WH-01')->firstOrFail();
        $product = Product::query()->where('sku', 'PRD-001')->firstOrFail();

        $created = $this->postJson('/api/sales-orders', [
            'order_date' => now()->toDateString(),
            'customer_id' => $customer->id,
            'warehouse_id' => $warehouse->id,
            'currency' => 'USD',
            'status' => 'draft',
            'lines' => [[
                'product_id' => $product->id,
                'quantity' => 8000,
                'unit_price' => 0.625,
                'tax_rate' => 0,
            ]],
        ])->assertCreated()->json('data');

        $shown = $this->getJson('/api/sales-orders/'.$created['id'])
            ->assertOk()
            ->json('data');

        $this->assertEqualsWithDelta(0.625, (float) $shown['items'][0]['unit_price'], 0.0001);
        $this->assertEqualsWithDelta(5000.0, (float) $shown['items'][0]['line_total'], 0.001);
        $this->assertEqualsWithDelta(5000.0, (float) $shown['total'], 0.001);
    }

    public function test_print_invoice_keeps_a_three_decimal_unit_price(): void
    {
        $customer = Customer::query()->where('code', 'CUS-001')->firstOrFail();
        $warehouse = Warehouse::query()->where('code', 'WH-01')->firstOrFail();
        $product = Product::query()->where('sku', 'PRD-001')->firstOrFail();

        $created = $this->postJson('/api/print-invoices', [
            'invoice_date' => now()->toDateString(),
            'customer_id' => $customer->id,
            'warehouse_id' => $warehouse->id,
            'currency' => 'USD',
            'lines' => [[
                'product_id' => $product->id,
                'quantity' => 8000,
                'unit_price' => 0.625,
                'tax_rate' => 0,
            ]],
        ])->assertCreated()->json('data');

        $shown = $this->getJson('/api/print-invoices/'.$created['id'])
            ->assertOk()
            ->json('data');

        $this->assertEqualsWithDelta(0.625, (float) $shown['items'][0]['unit_price'], 0.0001);
        $this->assertEqualsWithDelta(5000.0, (float) $shown['items'][0]['line_total'], 0.001);
    }
}
