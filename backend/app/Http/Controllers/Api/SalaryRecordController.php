<?php

namespace App\Http\Controllers\Api;

use App\Models\Account;
use App\Models\Employee;
use App\Models\JournalEntry;
use App\Models\SalaryRecord;
use App\Services\JournalEntryService;
use App\Support\ListSearch;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

class SalaryRecordController extends ApiController
{
    public function __construct(protected JournalEntryService $journals) {}

    public function index(Request $request): JsonResponse
    {
        $this->authorizePermission('hr.view');
        $query = SalaryRecord::query()->with('employee')->latest('id');
        ListSearch::apply($query, $request, [
            'period', 'status', 'notes', 'basic_salary', 'allowances', 'deductions', 'net_salary',
        ], [
            'employee' => ['name', 'employee_number', 'phone', 'job_title', 'department'],
        ]);

        return $this->ok($query->get());
    }

    public function store(Request $request): JsonResponse
    {
        $this->authorizePermission('hr.manage');
        $data = $this->validatedPayload($request);

        $employee = Employee::query()->findOrFail($data['employee_id']);
        $this->assertUniquePeriod((int) $employee->id, $data['period']);

        $fields = $this->salaryFields($employee, $data);

        $record = SalaryRecord::query()->create([
            ...$fields,
            'status' => 'draft',
        ]);

        if (($data['status'] ?? 'draft') === 'posted') {
            return $this->post($record);
        }

        return $this->ok($record->load('employee'), 201);
    }

    public function update(Request $request, SalaryRecord $salaryRecord): JsonResponse
    {
        $this->authorizePermission('hr.manage');
        $data = $this->validatedPayload($request, updating: true);

        return DB::transaction(function () use ($salaryRecord, $data) {
            $salaryRecord = SalaryRecord::query()->lockForUpdate()->findOrFail($salaryRecord->id);
            $wasPosted = $salaryRecord->status === 'posted';

            if ($wasPosted) {
                $this->unpost($salaryRecord);
                $salaryRecord = $salaryRecord->fresh();
            }

            $employeeId = (int) ($data['employee_id'] ?? $salaryRecord->employee_id);
            $period = $data['period'] ?? $salaryRecord->period;
            $this->assertUniquePeriod($employeeId, $period, $salaryRecord->id);

            $employee = Employee::query()->findOrFail($employeeId);
            $salaryRecord->update($this->salaryFields($employee, $data, $salaryRecord));

            $nextStatus = $data['status'] ?? ($wasPosted ? 'posted' : 'draft');
            if ($nextStatus === 'posted') {
                return $this->post($salaryRecord->fresh());
            }

            return $this->ok($salaryRecord->fresh('employee'));
        });
    }

    public function destroy(SalaryRecord $salaryRecord): JsonResponse
    {
        $this->authorizePermission('hr.manage');

        DB::transaction(function () use ($salaryRecord) {
            $salaryRecord = SalaryRecord::query()->lockForUpdate()->findOrFail($salaryRecord->id);
            if ($salaryRecord->status === 'posted') {
                $this->unpost($salaryRecord);
                $salaryRecord = $salaryRecord->fresh();
            }
            $salaryRecord->delete();
        });

        return response()->json(['message' => 'تم الحذف.']);
    }

    public function post(SalaryRecord $salaryRecord): JsonResponse
    {
        $this->authorizePermission('hr.manage');

        if ($salaryRecord->status === 'posted') {
            return response()->json(['message' => 'مسجّل مسبقاً.'], 422);
        }

        $salaryRecord->load('employee');

        $expense = Account::query()->where('code', '5102')->firstOrFail();
        $cash = Account::query()->where('code', '1101')->firstOrFail();

        $entry = $this->journals->create([
            'entry_date' => now()->toDateString(),
            'description' => 'راتب '.($salaryRecord->employee?->name ?? '').' — '.$salaryRecord->period,
            'reference' => $salaryRecord->period,
            'status' => 'posted',
        ], [
            ['account_id' => $expense->id, 'debit' => (float) $salaryRecord->net_salary, 'credit' => 0],
            ['account_id' => $cash->id, 'debit' => 0, 'credit' => (float) $salaryRecord->net_salary],
        ], request()->user());

        $salaryRecord->update(['status' => 'posted', 'journal_entry_id' => $entry->id]);

        return $this->ok($salaryRecord->fresh('employee'));
    }

    /**
     * @return array<string, mixed>
     */
    protected function validatedPayload(Request $request, bool $updating = false): array
    {
        return $request->validate([
            'employee_id' => [$updating ? 'sometimes' : 'required', 'exists:employees,id'],
            'period' => [$updating ? 'sometimes' : 'required', 'regex:/^\d{4}-\d{2}$/'],
            'basic_salary' => ['nullable', 'numeric', 'min:0'],
            'allowances' => ['numeric', 'min:0'],
            'deductions' => ['numeric', 'min:0'],
            'notes' => ['nullable', 'string'],
            'status' => ['nullable', 'in:draft,posted'],
        ]);
    }

    /**
     * @param  array<string, mixed>  $data
     * @return array<string, mixed>
     */
    protected function salaryFields(Employee $employee, array $data, ?SalaryRecord $existing = null): array
    {
        $basic = array_key_exists('basic_salary', $data) && $data['basic_salary'] !== null
            ? (float) $data['basic_salary']
            : (float) ($existing?->basic_salary ?? $employee->basic_salary);
        $allowances = array_key_exists('allowances', $data)
            ? (float) $data['allowances']
            : (float) ($existing?->allowances ?? 0);
        $deductions = array_key_exists('deductions', $data)
            ? (float) $data['deductions']
            : (float) ($existing?->deductions ?? 0);

        return [
            'employee_id' => $employee->id,
            'period' => $data['period'] ?? $existing?->period,
            'basic_salary' => $basic,
            'allowances' => $allowances,
            'deductions' => $deductions,
            'net_salary' => round($basic + $allowances - $deductions, 2),
            'notes' => array_key_exists('notes', $data) ? $data['notes'] : $existing?->notes,
        ];
    }

    protected function assertUniquePeriod(int $employeeId, string $period, ?int $ignoreId = null): void
    {
        $exists = SalaryRecord::query()
            ->where('employee_id', $employeeId)
            ->where('period', $period)
            ->when($ignoreId, fn ($q) => $q->where('id', '!=', $ignoreId))
            ->exists();

        if ($exists) {
            throw ValidationException::withMessages([
                'period' => ['يوجد سجل راتب لهذا الموظف في نفس الفترة.'],
            ]);
        }
    }

    protected function unpost(SalaryRecord $salaryRecord): void
    {
        if ($salaryRecord->journal_entry_id) {
            $entry = JournalEntry::query()->find($salaryRecord->journal_entry_id);
            if ($entry && $entry->status === 'posted') {
                $this->journals->void($entry);
            }
        }

        $salaryRecord->update([
            'status' => 'draft',
            'journal_entry_id' => null,
        ]);
    }
}
