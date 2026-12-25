<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\User;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class CashBoxOpeningJournalTest extends TestCase
{
    use RefreshDatabase;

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
    }

    public function test_reducing_usd_opening_balance_reduces_trial_balance_cash_and_capital(): void
    {
        $accountId = Account::query()->where('code', '1101')->value('id');

        $box = $this->postJson('/api/cash-boxes', [
            'code' => 'USD',
            'name' => 'صندوق الدولار',
            'account_id' => $accountId,
            'currency' => 'USD',
            'is_active' => true,
            'opening_entries' => [
                ['amount' => 15000, 'note' => 'افتتاحي من فواز أبو أحمد'],
                ['amount' => 12400, 'note' => 'عمولة عقدي إدلب وحماة من Hikvision'],
            ],
        ])->assertCreated()->json('data');

        $this->assertTrialBalance('1101', 27400);
        $this->assertTrialBalance('3101', 27400);

        $updated = $this->putJson('/api/cash-boxes/'.$box['id'], [
            'code' => 'USD',
            'name' => 'صندوق الدولار',
            'account_id' => $accountId,
            'currency' => 'USD',
            'is_active' => true,
            'opening_entries' => [
                ['amount' => 15000, 'note' => 'افتتاحي من فواز أبو أحمد'],
            ],
        ])->assertOk()->json('data');

        $this->assertEqualsWithDelta(15000.0, (float) $updated['opening_balance'], 0.01);

        $this->assertTrialBalance('1101', 15000);
        $this->assertTrialBalance('3101', 15000);

        $listed = collect($this->getJson('/api/cash-boxes')->assertOk()->json('data'))
            ->firstWhere('id', $box['id']);
        $this->assertEqualsWithDelta(15000.0, (float) $listed['balance'], 0.01);
        $this->assertEqualsWithDelta(15000.0, (float) $listed['opening_balance'], 0.01);
    }

    protected function assertTrialBalance(string $code, float $expected): void
    {
        $row = collect($this->getJson('/api/reports/trial-balance')->assertOk()->json('data.rows'))
            ->firstWhere('code', $code);

        $this->assertNotNull($row, "Missing trial-balance row {$code}");
        $this->assertEqualsWithDelta($expected, (float) $row['balance'], 0.01);
    }
}
