<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\CashBox;
use App\Models\Customer;
use App\Models\Product;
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

class GrossProfitReportTest extends TestCase
{
    use RefreshDatabase;

    protected Warehouse $warehouse;

    protected Customer $customer;

    protected Supplier $supplier;

    protected Product $product;

    protected CashBox $cashBox;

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
        $this->cashBox = CashBox::query()->where('code', 'CASH-USD')->firstOrFail();
    }

    public function test_profit_report_nets_posted_sales_returns_from_sales_and_cogs(): void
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

        $this->postJson('/api/sales-returns', [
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
        ])->assertCreated();

        $from = now()->toDateString();
        $to = now()->toDateString();

        $report = $this->getJson("/api/reports/profit?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');

        $this->assertEqualsWithDelta(400.0, (float) $report['sales_gross'], 0.01);
        $this->assertEqualsWithDelta(100.0, (float) $report['sales_returns'], 0.01);
        $this->assertEqualsWithDelta(300.0, (float) $report['sales'], 0.01);
        // COGS: 4*40 sold then 1*40 returned => net 120
        $this->assertEqualsWithDelta(120.0, (float) $report['cogs'], 0.01);
        $this->assertEqualsWithDelta(180.0, (float) $report['gross_profit'], 0.01);
    }

    public function test_profit_report_keeps_voided_return_when_its_journal_stays_posted(): void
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

        $cashBalanceBefore = app(\App\Services\CashService::class)->cashBoxCurrencyBalance($this->cashBox->fresh());

        $voided = \App\Models\SalesReturn::query()->findOrFail($return['id']);
        $voided->update(['status' => 'void']);
        $this->assertSame('posted', $voided->journalEntry()->value('status'));

        $from = now()->toDateString();
        $to = now()->toDateString();

        $report = $this->getJson("/api/reports/profit?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');
        $income = $this->getJson("/api/reports/income-statement?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');

        $this->assertEqualsWithDelta(100.0, (float) $report['sales_returns'], 0.01);
        $this->assertEqualsWithDelta(300.0, (float) $report['sales'], 0.01);
        $this->assertEqualsWithDelta(
            (float) $income['net_income'],
            (float) $report['gross_profit'],
            0.01
        );
        $this->assertEqualsWithDelta(
            $cashBalanceBefore,
            app(\App\Services\CashService::class)->cashBoxCurrencyBalance($this->cashBox->fresh()),
            0.01
        );

        $voided->journalEntry()->update(['status' => 'void']);

        $afterJournalVoid = $this->getJson("/api/reports/profit?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');
        $this->assertEqualsWithDelta(0.0, (float) $afterJournalVoid['sales_returns'], 0.01);
        $this->assertEqualsWithDelta(400.0, (float) $afterJournalVoid['sales'], 0.01);
    }

    public function test_profit_report_adds_other_revenue_into_gross_profit(): void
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

        $this->postJson('/api/sales-invoices', [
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
        ])->assertCreated();

        $receivable = Account::query()->where('code', '1103')->firstOrFail();
        $otherIncome = Account::query()->where('code', '4102')->firstOrFail();

        $this->postJson('/api/journal-entries', [
            'entry_date' => now()->toDateString(),
            'description' => 'عمولة عقدي إدلب وحماة من Hikvision',
            'status' => 'posted',
            'details' => [
                ['account_id' => $receivable->id, 'debit' => 50, 'credit' => 0],
                ['account_id' => $otherIncome->id, 'debit' => 0, 'credit' => 50],
            ],
        ])->assertCreated();

        $from = now()->toDateString();
        $to = now()->toDateString();

        $report = $this->getJson("/api/reports/profit?from={$from}&to={$to}")
            ->assertOk()
            ->json('data');

        $this->assertEqualsWithDelta(400.0, (float) $report['sales'], 0.01);
        $this->assertEqualsWithDelta(160.0, (float) $report['cogs'], 0.01);
        $this->assertEqualsWithDelta(50.0, (float) $report['other_revenue'], 0.01);
        $this->assertEqualsWithDelta(290.0, (float) $report['gross_profit'], 0.01);
    }
}
