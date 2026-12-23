<?php

namespace Tests\Feature;

use App\Models\Account;
use App\Models\Attendance;
use App\Models\Employee;
use App\Models\JournalDetail;
use App\Models\JournalEntry;
use App\Models\LeaveRequest;
use App\Models\SalaryRecord;
use App\Models\User;
use Database\Seeders\ChartOfAccountsSeeder;
use Database\Seeders\RolesAndPermissionsSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class HrManageTest extends TestCase
{
    use RefreshDatabase;

    protected Employee $employee;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed([RolesAndPermissionsSeeder::class, ChartOfAccountsSeeder::class]);

        $user = User::factory()->create(['is_active' => true]);
        $user->assignRole('admin');
        Sanctum::actingAs($user);

        $this->employee = Employee::query()->create([
            'employee_number' => 'E-100',
            'name' => 'موظف تجريبي',
            'basic_salary' => 500,
            'is_active' => true,
        ]);
    }

    public function test_attendance_can_be_updated_and_deleted(): void
    {
        $id = $this->postJson('/api/attendances', [
            'employee_id' => $this->employee->id,
            'attendance_date' => '2026-12-01',
            'status' => 'present',
            'check_in' => '09:00',
            'check_out' => '17:00',
        ])->assertCreated()->json('data.id');

        $this->putJson("/api/attendances/{$id}", [
            'employee_id' => $this->employee->id,
            'attendance_date' => '2026-12-01',
            'status' => 'absent',
            'notes' => 'تصحيح',
        ])->assertOk()->assertJsonPath('data.status', 'absent');

        $this->deleteJson("/api/attendances/{$id}")->assertOk();
        $this->assertNull(Attendance::query()->find($id));
    }

    public function test_leave_can_be_updated_and_deleted(): void
    {
        $id = $this->postJson('/api/leave-requests', [
            'employee_id' => $this->employee->id,
            'from_date' => '2026-12-10',
            'to_date' => '2026-12-12',
            'leave_type' => 'annual',
            'status' => 'pending',
        ])->assertCreated()->json('data.id');

        $this->putJson("/api/leave-requests/{$id}", [
            'employee_id' => $this->employee->id,
            'from_date' => '2026-12-11',
            'to_date' => '2026-12-13',
            'leave_type' => 'sick',
            'status' => 'approved',
            'reason' => 'تعديل',
        ])->assertOk()
            ->assertJsonPath('data.status', 'approved')
            ->assertJsonPath('data.leave_type', 'sick');

        $this->deleteJson("/api/leave-requests/{$id}")->assertOk();
        $this->assertNull(LeaveRequest::query()->find($id));
    }

    public function test_posted_salary_can_be_edited_and_deleted_with_journal_void(): void
    {
        $id = $this->postJson('/api/salary-records', [
            'employee_id' => $this->employee->id,
            'period' => '2026-12',
            'allowances' => 50,
            'deductions' => 0,
            'status' => 'posted',
        ])->assertOk()->json('data.id');

        $record = SalaryRecord::query()->findOrFail($id);
        $firstJournalId = (int) $record->journal_entry_id;
        $this->assertSame('posted', $record->status);
        $this->assertEquals(550.0, (float) $record->net_salary);

        $this->putJson("/api/salary-records/{$id}", [
            'employee_id' => $this->employee->id,
            'period' => '2026-12',
            'basic_salary' => 500,
            'allowances' => 100,
            'deductions' => 30,
            'status' => 'posted',
        ])->assertOk()
            ->assertJsonPath('data.status', 'posted')
            ->assertJsonPath('data.net_salary', '570.00');

        $record = SalaryRecord::query()->findOrFail($id);
        $this->assertNotSame($firstJournalId, (int) $record->journal_entry_id);
        $this->assertSame('void', JournalEntry::query()->findOrFail($firstJournalId)->status);
        $this->assertEquals(570.0, (float) JournalDetail::query()
            ->where('journal_entry_id', $record->journal_entry_id)
            ->where('account_id', Account::query()->where('code', '5102')->value('id'))
            ->sum('debit'));

        $secondJournalId = (int) $record->journal_entry_id;
        $this->deleteJson("/api/salary-records/{$id}")->assertOk();
        $this->assertNull(SalaryRecord::query()->find($id));
        $this->assertSame('void', JournalEntry::query()->findOrFail($secondJournalId)->status);
    }
}
