<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\CashBox;
use App\Models\User;
use App\Services\CashService;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ManualJournalCashBoxTest extends TestCase
{
    use RefreshDatabase;

    protected CashBox $usdBox;

    protected function setUp(): void
    {
        parent::setUp();

        $this->seed([
            RolesAndPermissionsSeeder::class,
            ChartOfAccountsSeeder::class,
        ]);

        $user = User::factory()->create(['is_active' => true]);
        $user->assignRole('admin');
        Sanctum::actingAs($user);

        $this->usdBox = CashBox::query()->create([
            'code' => 'USD',
            'name' => 'صندوق الدولار',
            'account_id' => Account::query()->where('code', '1101')->value('id'),
            'opening_balance' => 15000,
            'currency' => 'USD',
            'is_active' => true,
        ]);
    }

    public function test_posted_manual_cash_journal_updates_the_cash_box_once(): void
    {
        $cash = Account::query()->where('code', '1101')->firstOrFail();
        $income = Account::query()->where('code', '4102')->firstOrFail();
        $capital = Account::query()->where('code', '3101')->firstOrFail();

        $this->postJson('/api/journal-entries', [
            'entry_date' => now()->toDateString(),
            'description' => 'رصيد افتتاحي صندوق الدولار',
            'reference' => 'OPEN-USD-CASH',
            'status' => 'posted',
            'details' => [
                ['account_id' => $cash->id, 'debit' => 15000, 'credit' => 0],
                ['account_id' => $capital->id, 'debit' => 0, 'credit' => 15000],
            ],
        ])->assertCreated();

        $this->assertEqualsWithDelta(15000.0, $this->boxBalance(), 0.01);

        $entry = $this->postJson('/api/journal-entries', [
            'entry_date' => '2026-12-15',
            'description' => 'عمولة عقدي إدلب وحماة من Hikvision',
            'status' => 'posted',
            'details' => [
                ['account_id' => $cash->id, 'debit' => 12400, 'credit' => 0],
                ['account_id' => $income->id, 'debit' => 0, 'credit' => 12400],
            ],
        ])->assertCreated()->json('data');

        $this->assertEqualsWithDelta(27400.0, $this->boxBalance(), 0.01);

        $listed = collect($this->getJson('/api/cash-boxes')->assertOk()->json('data'))
            ->firstWhere('id', $this->usdBox->id);
        $this->assertEqualsWithDelta(27400.0, (float) $listed['balance'], 0.01);

        $this->postJson('/api/journal-entries/'.$entry['id'].'/void')->assertOk();
        $this->assertEqualsWithDelta(15000.0, $this->boxBalance(), 0.01);
    }

    protected function boxBalance(): float
    {
        return app(CashService::class)->cashBoxCurrencyBalance($this->usdBox->fresh());
    }
}
