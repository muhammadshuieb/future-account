<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\CashBox;
use App\Models\Expense;
use App\Models\ExpenseType;
use App\Models\JournalDetail;
use App\Models\User;
use App\Services\BackupTrigger;
use App\Services\CurrencyService;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Storage;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ExpenseTest extends TestCase
{
    use RefreshDatabase;

    protected CashBox $usdBox;

    protected CashBox $sypBox;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed([RolesAndPermissionsSeeder::class, ChartOfAccountsSeeder::class]);
        app(CurrencyService::class)->ensureSeeded();

        $user = User::factory()->create(['is_active' => true]);
        $user->assignRole('admin');
        Sanctum::actingAs($user);

        $this->usdBox = CashBox::query()->create([
            'code' => 'CASH-USD',
            'name' => 'صندوق دولار',
            'account_id' => Account::query()->where('code', '1101')->value('id'),
            'opening_balance' => 1000,
            'currency' => 'USD',
            'is_active' => true,
        ]);
        $this->sypBox = CashBox::query()->create([
            'code' => 'CASH-SYP',
            'name' => 'صندوق ليرة',
            'account_id' => Account::query()->where('code', '1105')->value('id'),
            'opening_balance' => 0,
            'currency' => 'SYP',
            'is_active' => true,
        ]);
    }

    protected function payload(array $overrides = []): array
    {
        return array_merge([
            'expense_date' => now()->toDateString(),
            'expense_type_id' => ExpenseType::query()->where('name', 'عامة')->value('id'),
            'cash_box_id' => $this->usdBox->id,
            'amount' => 100,
            'currency' => 'USD',
            'reference_number' => 'INV-77',
            'description' => 'مصروف تجريبي',
            'status' => 'posted',
        ], $overrides);
    }

    public function test_default_types_exist_and_listing_works(): void
    {
        $this->getJson('/api/expense-types')
            ->assertOk()
            ->assertJsonCount(4, 'data');
    }

    public function test_posting_expense_creates_journal_and_reduces_cash(): void
    {
        $this->postJson('/api/expenses', $this->payload())
            ->assertCreated()
            ->assertJsonPath('data.status', 'posted');

        $expense = Expense::query()->firstOrFail();
        $this->assertStringStartsWith('EXP-'.now()->format('Y').'-', $expense->expense_number);

        $entryId = (int) $expense->journal_entry_id;
        $this->assertEquals(100.0, (float) JournalDetail::query()
            ->where('journal_entry_id', $entryId)
            ->where('account_id', Account::query()->where('code', '5104')->value('id'))
            ->sum('debit'));
        $this->assertEquals(100.0, (float) JournalDetail::query()
            ->where('journal_entry_id', $entryId)
            ->where('account_id', $this->usdBox->account_id)
            ->sum('credit'));

        $box = collect($this->getJson('/api/cash-boxes')->json('data'))->firstWhere('id', $this->usdBox->id);
        $this->assertEquals(900.0, (float) $box['balance']);
    }

    public function test_cash_box_currency_must_match_expense_currency(): void
    {
        $this->postJson('/api/expenses', $this->payload(['currency' => 'SYP']))
            ->assertUnprocessable();
    }

    public function test_syp_expense_with_placeholder_rate_posts_usd_base_to_trial_balance(): void
    {
        app(CurrencyService::class)->seedDemoRates();
        $this->sypBox->update(['opening_balance' => 100000]);

        $this->postJson('/api/expenses', $this->payload([
            'cash_box_id' => $this->sypBox->id,
            'amount' => 15000,
            'currency' => 'SYP',
            'exchange_rate' => 1,
        ]))->assertCreated()
            ->assertJsonPath('data.currency', 'SYP');

        $expense = Expense::query()->latest('id')->firstOrFail();
        $this->assertEqualsWithDelta(1 / 15000, (float) $expense->exchange_rate, 0.0000001);
        $this->assertEquals(1.0, (float) $expense->base_amount);

        $this->assertEquals(1.0, (float) JournalDetail::query()
            ->where('journal_entry_id', $expense->journal_entry_id)
            ->where('account_id', $this->sypBox->account_id)
            ->sum('credit'));

        $tb = collect($this->getJson('/api/reports/trial-balance')->assertOk()->json('data.rows'));
        $sypCash = $tb->firstWhere('code', '1105');
        $this->assertNotNull($sypCash);
        $this->assertEquals(1.0, (float) $sypCash['credit']);
        $this->assertNotEquals(15000.0, (float) $sypCash['credit']);
    }

    public function test_insufficient_balance_blocks_post_but_draft_can_be_saved(): void
    {
        $this->postJson('/api/expenses', $this->payload(['amount' => 5000]))
            ->assertUnprocessable();
        $this->assertSame(0, Expense::query()->count());

        $id = $this->postJson('/api/expenses', $this->payload(['amount' => 5000, 'status' => 'draft']))
            ->assertCreated()
            ->assertJsonPath('data.status', 'draft')
            ->json('data.id');

        $this->postJson("/api/expenses/{$id}/post")->assertUnprocessable();
    }

    public function test_draft_can_be_updated_posted_and_deleted_only_when_draft(): void
    {
        $id = $this->postJson('/api/expenses', $this->payload(['status' => 'draft']))->json('data.id');

        $this->putJson("/api/expenses/{$id}", $this->payload(['amount' => 40, 'status' => 'draft']))
            ->assertOk()
            ->assertJsonPath('data.amount', '40.00');

        $this->postJson("/api/expenses/{$id}/post")->assertOk()->assertJsonPath('data.status', 'posted');

        $this->putJson("/api/expenses/{$id}", $this->payload(['amount' => 55, 'status' => 'posted']))
            ->assertOk()
            ->assertJsonPath('data.status', 'posted')
            ->assertJsonPath('data.amount', '55.00');

        $box = collect($this->getJson('/api/cash-boxes')->json('data'))->firstWhere('id', $this->usdBox->id);
        $this->assertEquals(945.0, (float) $box['balance']);

        $this->deleteJson("/api/expenses/{$id}")->assertOk();
        $this->assertNull(Expense::query()->find($id));

        $boxAfter = collect($this->getJson('/api/cash-boxes')->json('data'))->firstWhere('id', $this->usdBox->id);
        $this->assertEquals(1000.0, (float) $boxAfter['balance']);

        $draftId = $this->postJson('/api/expenses', $this->payload(['status' => 'draft']))->json('data.id');
        $this->deleteJson("/api/expenses/{$draftId}")->assertOk();
    }

    public function test_posted_expense_changes_queue_a_backup_and_drafts_do_not(): void
    {
        BackupTrigger::consume();

        $this->postJson('/api/expenses', $this->payload(['status' => 'draft']))->assertCreated();
        $this->assertFalse(BackupTrigger::isPending());

        $id = $this->postJson('/api/expenses', $this->payload(['amount' => 40]))
            ->assertCreated()
            ->json('data.id');
        $this->assertTrue(BackupTrigger::isPending());
        $this->assertSame('expense', BackupTrigger::consume()['reason'] ?? null);

        $this->putJson("/api/expenses/{$id}", $this->payload(['amount' => 55, 'status' => 'posted']))
            ->assertOk();
        $this->assertTrue(BackupTrigger::isPending());
        $this->assertSame('expense', BackupTrigger::consume()['reason'] ?? null);

        $this->deleteJson("/api/expenses/{$id}")->assertOk();
        $this->assertTrue(BackupTrigger::isPending());
        $this->assertSame('expense', BackupTrigger::consume()['reason'] ?? null);
    }

    public function test_summary_groups_posted_expenses_by_type(): void
    {
        $general = ExpenseType::query()->where('name', 'عامة')->value('id');
        $electric = ExpenseType::query()->where('name', 'كهرباء')->value('id');

        $this->postJson('/api/expenses', $this->payload(['expense_type_id' => $general, 'amount' => 100]))->assertCreated();
        $this->postJson('/api/expenses', $this->payload(['expense_type_id' => $general, 'amount' => 50]))->assertCreated();
        $this->postJson('/api/expenses', $this->payload(['expense_type_id' => $electric, 'amount' => 20]))->assertCreated();
        $this->postJson('/api/expenses', $this->payload([
            'expense_type_id' => $electric,
            'amount' => 99,
            'status' => 'draft',
        ]))->assertCreated();

        $summary = $this->getJson('/api/expenses/summary')->assertOk()->json('data');
        $this->assertEquals(3, (int) $summary['count']);
        $this->assertContains('USD', $summary['currencies']);
        $this->assertEquals(170.0, (float) $summary['totals']['USD']);
        $this->assertCount(2, $summary['rows']);
        $this->assertSame('عامة', $summary['rows'][0]['type_name']);
        $this->assertEquals(150.0, (float) $summary['rows'][0]['amounts']['USD']);
    }

    public function test_expenses_excel_export_includes_summary_sheet(): void
    {
        $this->postJson('/api/expenses', $this->payload(['amount' => 25]))->assertCreated();

        $response = $this->get('/api/exports/expenses');
        $response->assertOk();
        $this->assertStringContainsString(
            'spreadsheetml.sheet',
            (string) $response->headers->get('content-type'),
        );

        $tmp = tempnam(sys_get_temp_dir(), 'xlsx');
        file_put_contents($tmp, $response->streamedContent());
        $book = \PhpOffice\PhpSpreadsheet\IOFactory::load($tmp);
        $this->assertSame('ملخص الأصناف', $book->getSheet(0)->getTitle());
        $this->assertSame('التفاصيل', $book->getSheet(1)->getTitle());
        unlink($tmp);
    }

    public function test_expense_type_in_use_is_deactivated_instead_of_deleted(): void
    {
        $type = ExpenseType::query()->where('name', 'كهرباء')->firstOrFail();
        $this->postJson('/api/expenses', $this->payload(['expense_type_id' => $type->id]))->assertCreated();

        $this->deleteJson("/api/expense-types/{$type->id}")
            ->assertOk()
            ->assertJsonPath('deactivated', true);
        $this->assertFalse($type->fresh()->is_active);

        $unused = $this->postJson('/api/expense-types', ['name' => 'صيانة'])->assertCreated()->json('data.id');
        $this->deleteJson("/api/expense-types/{$unused}")->assertOk()->assertJsonPath('deactivated', false);
        $this->assertNull(ExpenseType::query()->find($unused));
    }

    public function test_search_and_excel_attachment(): void
    {
        Storage::fake('attachments');

        $id = $this->postJson('/api/expenses', $this->payload())->json('data.id');

        $this->getJson('/api/expenses?q=INV-77')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson('/api/expenses?q=zzzz-none')->assertOk()->assertJsonCount(0, 'data');

        $file = UploadedFile::fake()->create('sheet.xlsx', 10, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        $this->post('/api/attachments', [
            'attachable_type' => 'expense',
            'attachable_id' => $id,
            'file' => $file,
        ], ['Accept' => 'application/json'])->assertCreated();

        $this->getJson('/api/expenses')->assertJsonPath('data.0.attachments_count', 1);
    }
}
