import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import api from '@/lib/api'
import { monthYm, toDateInputValue, todayYmd } from '@/lib/dates'
import ExcelExportButton from '@/components/ExcelExportButton'
import { excelModuleForHrTab } from '@/lib/excelExport'
import { useAuth } from '@/context/AuthContext'
import { Button, EmptyState, Field, ListSearchInput, Modal, Msg, NumericInput, PageHeader, Panel, TableActions, Tabs, inputClass, useFormMessage } from '@/components/ui'
import { useListSearch } from '@/lib/useListSearch'

const emptyEmp = { employee_number: '', name: '', job_title: '', basic_salary: '0' }
const emptyAtt = { employee_id: '', attendance_date: todayYmd(), status: 'present', check_in: '09:00', check_out: '17:00', notes: '' }
const emptyLeave = { employee_id: '', from_date: todayYmd(), to_date: todayYmd(), leave_type: 'annual', status: 'pending', reason: '' }
const emptySal = { employee_id: '', period: monthYm(), basic_salary: '', allowances: '0', deductions: '0', status: 'posted' }

function ymd(value: unknown) {
  return toDateInputValue(String(value || ''))
}

function hm(value: unknown) {
  const raw = String(value || '')
  return raw ? raw.slice(0, 5) : ''
}

const attStatusLabel: Record<string, string> = { present: 'حاضر', absent: 'غائب', leave: 'إجازة' }
const leaveTypeLabel: Record<string, string> = { annual: 'سنوية', sick: 'مرضية', unpaid: 'بدون راتب', other: 'أخرى' }
const leaveStatusLabel: Record<string, string> = { pending: 'قيد الانتظار', approved: 'موافق عليها', rejected: 'مرفوضة' }
const salaryStatusLabel: Record<string, string> = { draft: 'مسودة', posted: 'مرحّل' }

type AttendanceRow = {
  id: number
  employee_id: number
  attendance_date: string
  status: string
  check_in?: string | null
  check_out?: string | null
  notes?: string | null
  employee?: { name: string }
}

type LeaveRow = {
  id: number
  employee_id: number
  from_date: string
  to_date: string
  leave_type?: string
  reason?: string
  status: string
  employee?: { name: string }
}

type SalaryRow = {
  id: number
  employee_id: number
  period: string
  basic_salary: number
  allowances: number
  deductions: number
  net_salary: number
  status: string
  notes?: string | null
  employee?: { name: string }
}

export default function HrPage() {
  const [tab, setTab] = useState('employees')
  const qc = useQueryClient()
  const msg = useFormMessage()
  const { hasPermission } = useAuth()
  const canManage = hasPermission('hr.manage')
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const search = useListSearch()

  const employees = useQuery({
    queryKey: ['employees', tab === 'employees' ? search.debouncedQ : ''],
    queryFn: async () => (await api.get('/employees', { params: tab === 'employees' ? search.params : {} })).data.data,
  })
  const attendances = useQuery({
    queryKey: ['attendances', search.debouncedQ],
    queryFn: async () => (await api.get('/attendances', { params: search.params })).data.data,
    enabled: tab === 'attendance',
  })
  const leaves = useQuery({
    queryKey: ['leave-requests', search.debouncedQ],
    queryFn: async () => (await api.get('/leave-requests', { params: search.params })).data.data,
    enabled: tab === 'leaves',
  })
  const salaries = useQuery({
    queryKey: ['salary-records', search.debouncedQ],
    queryFn: async () => (await api.get('/salary-records', { params: search.params })).data.data,
    enabled: tab === 'salaries',
  })

  const [emp, setEmp] = useState(emptyEmp)
  const [att, setAtt] = useState(emptyAtt)
  const [leave, setLeave] = useState(emptyLeave)
  const [sal, setSal] = useState(emptySal)

  function closeModal() {
    setModalOpen(false)
    setEditingId(null)
  }

  function openCreate() {
    setEditingId(null)
    if (tab === 'employees') setEmp(emptyEmp)
    if (tab === 'attendance') setAtt(emptyAtt)
    if (tab === 'leaves') setLeave(emptyLeave)
    if (tab === 'salaries') setSal(emptySal)
    setModalOpen(true)
  }

  function openEditAttendance(row: AttendanceRow) {
    setEditingId(row.id)
    setAtt({
      employee_id: String(row.employee_id),
      attendance_date: ymd(row.attendance_date),
      status: row.status || 'present',
      check_in: hm(row.check_in) || '09:00',
      check_out: hm(row.check_out) || '17:00',
      notes: row.notes || '',
    })
    setModalOpen(true)
  }

  function openEditLeave(row: LeaveRow) {
    setEditingId(row.id)
    setLeave({
      employee_id: String(row.employee_id),
      from_date: ymd(row.from_date),
      to_date: ymd(row.to_date),
      leave_type: row.leave_type || 'annual',
      status: row.status || 'pending',
      reason: row.reason || '',
    })
    setModalOpen(true)
  }

  function openEditSalary(row: SalaryRow) {
    if (row.status === 'posted' && !window.confirm('هذا الراتب مرحّل. هل تريد تعديله وإعادة ترحيله؟')) return
    setEditingId(row.id)
    setSal({
      employee_id: String(row.employee_id),
      period: row.period,
      basic_salary: String(row.basic_salary ?? ''),
      allowances: String(row.allowances ?? 0),
      deductions: String(row.deductions ?? 0),
      status: row.status === 'posted' ? 'posted' : 'draft',
    })
    setModalOpen(true)
  }

  const saveEmp = useMutation({
    mutationFn: () => {
      const payload = { ...emp, basic_salary: Number(emp.basic_salary), is_active: true }
      if (editingId) return api.put(`/employees/${editingId}`, payload)
      return api.post('/employees', payload)
    },
    onSuccess: () => { msg.setMessage('تم حفظ الموظف'); closeModal(); void qc.invalidateQueries({ queryKey: ['employees'] }) },
    onError: msg.fromErr,
  })
  const saveAtt = useMutation({
    mutationFn: () => {
      const payload = { ...att, employee_id: Number(att.employee_id) }
      if (editingId) return api.put(`/attendances/${editingId}`, payload)
      return api.post('/attendances', payload)
    },
    onSuccess: () => { msg.setMessage(editingId ? 'تم تعديل الحضور' : 'تم تسجيل الحضور'); closeModal(); void qc.invalidateQueries({ queryKey: ['attendances'] }) },
    onError: msg.fromErr,
  })
  const saveLeave = useMutation({
    mutationFn: () => {
      const payload = { ...leave, employee_id: Number(leave.employee_id) }
      if (editingId) return api.put(`/leave-requests/${editingId}`, payload)
      return api.post('/leave-requests', payload)
    },
    onSuccess: () => { msg.setMessage(editingId ? 'تم تعديل الإجازة' : 'تم طلب الإجازة'); closeModal(); void qc.invalidateQueries({ queryKey: ['leave-requests'] }) },
    onError: msg.fromErr,
  })
  const saveSal = useMutation({
    mutationFn: () => {
      const payload = {
        ...sal,
        employee_id: Number(sal.employee_id),
        basic_salary: sal.basic_salary === '' ? undefined : Number(sal.basic_salary),
        allowances: Number(sal.allowances),
        deductions: Number(sal.deductions),
      }
      if (editingId) return api.put(`/salary-records/${editingId}`, payload)
      return api.post('/salary-records', payload)
    },
    onSuccess: () => { msg.setMessage(editingId ? 'تم تعديل الراتب' : 'تم ترحيل الراتب'); closeModal(); void qc.invalidateQueries({ queryKey: ['salary-records'] }) },
    onError: msg.fromErr,
  })
  const deleteAtt = useMutation({
    mutationFn: (id: number) => api.delete(`/attendances/${id}`),
    onSuccess: () => { msg.setMessage('تم حذف الحضور'); closeModal(); void qc.invalidateQueries({ queryKey: ['attendances'] }) },
    onError: msg.fromErr,
  })
  const deleteLeave = useMutation({
    mutationFn: (id: number) => api.delete(`/leave-requests/${id}`),
    onSuccess: () => { msg.setMessage('تم حذف الإجازة'); closeModal(); void qc.invalidateQueries({ queryKey: ['leave-requests'] }) },
    onError: msg.fromErr,
  })
  const deleteSal = useMutation({
    mutationFn: (id: number) => api.delete(`/salary-records/${id}`),
    onSuccess: () => { msg.setMessage('تم حذف الراتب'); closeModal(); void qc.invalidateQueries({ queryKey: ['salary-records'] }) },
    onError: msg.fromErr,
  })

  function askDelete(kind: 'attendance' | 'leave' | 'salary', id: number, posted = false) {
    const label = kind === 'attendance' ? 'سجل الحضور' : kind === 'leave' ? 'طلب الإجازة' : 'سجل الراتب'
    const extra = posted ? ' سيتم إلغاء القيد المحاسبي المرتبط.' : ''
    if (!window.confirm(`هل تريد حذف ${label}؟${extra}`)) return
    if (kind === 'attendance') deleteAtt.mutate(id)
    if (kind === 'leave') deleteLeave.mutate(id)
    if (kind === 'salary') deleteSal.mutate(id)
  }

  return (
    <div className="page-layout">
      <PageHeader
        title="الموارد البشرية"
        subtitle="موظفون، حضور، إجازات، وسجلات رواتب"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ListSearchInput value={search.q} onChange={search.setQ} />
            <ExcelExportButton path={`/exports/${excelModuleForHrTab(tab)}`} />
            {canManage && <Button variant="primary" onClick={openCreate}>إضافة</Button>}
          </div>
        }
      />
      <Tabs
        tabs={[
          { id: 'employees', label: 'الموظفون' },
          { id: 'attendance', label: 'الحضور' },
          { id: 'leaves', label: 'الإجازات' },
          { id: 'salaries', label: 'الرواتب' },
        ]}
        active={tab}
        onChange={(id) => { setTab(id); closeModal() }}
      />
      <Msg message={msg.message} error={msg.error} />

      {search.debouncedQ && tab === 'employees' && !(employees.data || []).length ? (
        <EmptyState title="لا توجد نتائج مطابقة" />
      ) : null}
      {search.debouncedQ && tab === 'attendance' && !(attendances.data || []).length ? (
        <EmptyState title="لا توجد نتائج مطابقة" />
      ) : null}
      {search.debouncedQ && tab === 'leaves' && !(leaves.data || []).length ? (
        <EmptyState title="لا توجد نتائج مطابقة" />
      ) : null}
      {search.debouncedQ && tab === 'salaries' && !(salaries.data || []).length ? (
        <EmptyState title="لا توجد نتائج مطابقة" />
      ) : null}

      {tab === 'employees' && (
        <Panel>
          <table className="w-full text-sm">
            <thead className="bg-mist text-right text-black/60">
              <tr><th className="px-4 py-3">رقم</th><th className="px-4 py-3">الاسم</th><th className="px-4 py-3">المسمى</th><th className="px-4 py-3">الراتب</th></tr>
            </thead>
            <tbody>
              {(employees.data || []).map((e: { id: number; employee_number: string; name: string; job_title?: string; basic_salary: number }) => (
                <tr
                  key={e.id}
                  className="row-clickable border-t border-black/5"
                  onClick={() => {
                    if (!canManage) return
                    setEditingId(e.id)
                    setEmp({
                      employee_number: e.employee_number,
                      name: e.name,
                      job_title: e.job_title || '',
                      basic_salary: String(e.basic_salary),
                    })
                    setModalOpen(true)
                  }}
                  tabIndex={0}
                >
                  <td className="px-4 py-3 font-mono">{e.employee_number}</td>
                  <td className="px-4 py-3">{e.name}</td>
                  <td className="px-4 py-3">{e.job_title || '—'}</td>
                  <td className="px-4 py-3">{e.basic_salary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {tab === 'attendance' && (
        <Panel>
          <table className="w-full text-sm">
            <thead className="bg-mist text-right text-black/60">
              <tr>
                <th className="px-4 py-3">موظف</th>
                <th className="px-4 py-3">تاريخ</th>
                <th className="px-4 py-3">حالة</th>
                {canManage && <th className="px-4 py-3"></th>}
              </tr>
            </thead>
            <tbody>
              {(attendances.data || []).map((a: AttendanceRow) => (
                <tr
                  key={a.id}
                  className="row-clickable border-t border-black/5"
                  onClick={() => { if (canManage) openEditAttendance(a) }}
                  tabIndex={0}
                >
                  <td className="px-4 py-3">{a.employee?.name}</td>
                  <td className="px-4 py-3">{ymd(a.attendance_date)}</td>
                  <td className="px-4 py-3">{attStatusLabel[a.status] || a.status}</td>
                  {canManage && (
                    <td className="px-4 py-3">
                      <TableActions>
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openEditAttendance(a) }}>تعديل</button>
                        <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('attendance', a.id) }}>حذف</button>
                      </TableActions>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {tab === 'leaves' && (
        <Panel>
          <table className="w-full text-sm">
            <thead className="bg-mist text-right text-black/60">
              <tr>
                <th className="px-4 py-3">موظف</th>
                <th className="px-4 py-3">من</th>
                <th className="px-4 py-3">إلى</th>
                <th className="px-4 py-3">حالة</th>
                {canManage && <th className="px-4 py-3"></th>}
              </tr>
            </thead>
            <tbody>
              {(leaves.data || []).map((l: LeaveRow) => (
                <tr
                  key={l.id}
                  className="row-clickable border-t border-black/5"
                  onClick={() => { if (canManage) openEditLeave(l) }}
                  tabIndex={0}
                >
                  <td className="px-4 py-3">{l.employee?.name}</td>
                  <td className="px-4 py-3">{ymd(l.from_date)}</td>
                  <td className="px-4 py-3">{ymd(l.to_date)}</td>
                  <td className="px-4 py-3">{leaveStatusLabel[l.status] || l.status}</td>
                  {canManage && (
                    <td className="px-4 py-3">
                      <TableActions>
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openEditLeave(l) }}>تعديل</button>
                        <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('leave', l.id) }}>حذف</button>
                      </TableActions>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      {tab === 'salaries' && (
        <Panel>
          <table className="w-full text-sm">
            <thead className="bg-mist text-right text-black/60">
              <tr>
                <th className="px-4 py-3">موظف</th>
                <th className="px-4 py-3">فترة</th>
                <th className="px-4 py-3">صافي</th>
                <th className="px-4 py-3">حالة</th>
                {canManage && <th className="px-4 py-3"></th>}
              </tr>
            </thead>
            <tbody>
              {(salaries.data || []).map((s: SalaryRow) => (
                <tr
                  key={s.id}
                  className="row-clickable border-t border-black/5"
                  onClick={() => { if (canManage) openEditSalary(s) }}
                  tabIndex={0}
                >
                  <td className="px-4 py-3">{s.employee?.name}</td>
                  <td className="px-4 py-3">{s.period}</td>
                  <td className="px-4 py-3">{s.net_salary}</td>
                  <td className="px-4 py-3">{salaryStatusLabel[s.status] || s.status}</td>
                  {canManage && (
                    <td className="px-4 py-3">
                      <TableActions>
                        <button type="button" className="text-xs text-teal" onClick={(e) => { e.stopPropagation(); openEditSalary(s) }}>تعديل</button>
                        <button type="button" className="text-xs text-rose-600" onClick={(e) => { e.stopPropagation(); askDelete('salary', s.id, s.status === 'posted') }}>حذف</button>
                      </TableActions>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      <Modal
        open={modalOpen && tab === 'employees'}
        onClose={closeModal}
        title={editingId ? 'تعديل موظف' : 'موظف جديد'}
        footer={
          <>
            <Button variant="secondary" onClick={closeModal}>إلغاء</Button>
            <Button variant="primary" disabled={saveEmp.isPending} onClick={() => saveEmp.mutate()}>حفظ</Button>
          </>
        }
      >
        <div className="form-stack">
          <div className="form-grid-2">
            <Field label="الرقم الوظيفي"><input className={inputClass} value={emp.employee_number} onChange={(e) => setEmp({ ...emp, employee_number: e.target.value })} required /></Field>
            <Field label="الاسم"><input className={inputClass} value={emp.name} onChange={(e) => setEmp({ ...emp, name: e.target.value })} required /></Field>
            <Field label="المسمى"><input className={inputClass} value={emp.job_title} onChange={(e) => setEmp({ ...emp, job_title: e.target.value })} /></Field>
            <Field label="الراتب الأساسي"><NumericInput value={emp.basic_salary} onChange={(v) => setEmp((prev) => ({ ...prev, basic_salary: v }))} /></Field>
          </div>
        </div>
      </Modal>

      <Modal
        open={modalOpen && tab === 'attendance'}
        onClose={closeModal}
        title={editingId ? 'تعديل حضور' : 'تسجيل حضور'}
        footer={
          <>
            {editingId && canManage && (
              <Button variant="danger" disabled={deleteAtt.isPending} onClick={() => askDelete('attendance', editingId)}>حذف</Button>
            )}
            <Button variant="secondary" onClick={closeModal}>إلغاء</Button>
            <Button variant="primary" disabled={saveAtt.isPending} onClick={() => saveAtt.mutate()}>حفظ</Button>
          </>
        }
      >
        <div className="form-stack">
          <div className="form-grid-3">
            <Field label="موظف"><select className={inputClass} value={att.employee_id} onChange={(e) => setAtt({ ...att, employee_id: e.target.value })} required><option value="">—</option>{(employees.data || []).map((e: { id: number; name: string }) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field>
            <Field label="تاريخ"><input type="date" className={inputClass} value={att.attendance_date} onChange={(e) => setAtt({ ...att, attendance_date: e.target.value })} /></Field>
            <Field label="حالة"><select className={inputClass} value={att.status} onChange={(e) => setAtt({ ...att, status: e.target.value })}><option value="present">حاضر</option><option value="absent">غائب</option><option value="leave">إجازة</option></select></Field>
          </div>
          <Field label="ملاحظة"><input className={inputClass} value={att.notes} onChange={(e) => setAtt({ ...att, notes: e.target.value })} /></Field>
        </div>
      </Modal>

      <Modal
        open={modalOpen && tab === 'leaves'}
        onClose={closeModal}
        title={editingId ? 'تعديل إجازة' : 'طلب إجازة'}
        footer={
          <>
            {editingId && canManage && (
              <Button variant="danger" disabled={deleteLeave.isPending} onClick={() => askDelete('leave', editingId)}>حذف</Button>
            )}
            <Button variant="secondary" onClick={closeModal}>إلغاء</Button>
            <Button variant="primary" disabled={saveLeave.isPending} onClick={() => saveLeave.mutate()}>حفظ</Button>
          </>
        }
      >
        <div className="form-stack">
          <Field label="موظف"><select className={inputClass} value={leave.employee_id} onChange={(e) => setLeave({ ...leave, employee_id: e.target.value })} required><option value="">—</option>{(employees.data || []).map((e: { id: number; name: string }) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field>
          <div className="form-grid-2">
            <Field label="من"><input type="date" className={inputClass} value={leave.from_date} onChange={(e) => setLeave({ ...leave, from_date: e.target.value })} /></Field>
            <Field label="إلى"><input type="date" className={inputClass} value={leave.to_date} onChange={(e) => setLeave({ ...leave, to_date: e.target.value })} /></Field>
            <Field label="النوع">
              <select className={inputClass} value={leave.leave_type} onChange={(e) => setLeave({ ...leave, leave_type: e.target.value })}>
                {Object.entries(leaveTypeLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="الحالة">
              <select className={inputClass} value={leave.status} onChange={(e) => setLeave({ ...leave, status: e.target.value })}>
                {Object.entries(leaveStatusLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          </div>
          <Field label="السبب"><input className={inputClass} value={leave.reason} onChange={(e) => setLeave({ ...leave, reason: e.target.value })} /></Field>
        </div>
      </Modal>

      <Modal
        open={modalOpen && tab === 'salaries'}
        onClose={closeModal}
        title={editingId ? 'تعديل راتب' : 'تسجيل راتب'}
        footer={
          <>
            {editingId && canManage && (
              <Button variant="danger" disabled={deleteSal.isPending} onClick={() => askDelete('salary', editingId, sal.status === 'posted')}>حذف</Button>
            )}
            <Button variant="secondary" onClick={closeModal}>إلغاء</Button>
            <Button variant="primary" disabled={saveSal.isPending} onClick={() => saveSal.mutate()}>{editingId ? 'حفظ' : 'ترحيل الراتب'}</Button>
          </>
        }
      >
        <div className="form-stack">
          <div className="form-grid-2">
            <Field label="موظف"><select className={inputClass} value={sal.employee_id} onChange={(e) => {
              const employee = (employees.data || []).find((row: { id: number; basic_salary: number }) => String(row.id) === e.target.value)
              setSal({ ...sal, employee_id: e.target.value, basic_salary: employee ? String(employee.basic_salary) : sal.basic_salary })
            }} required><option value="">—</option>{(employees.data || []).map((e: { id: number; name: string }) => <option key={e.id} value={e.id}>{e.name}</option>)}</select></Field>
            <Field label="الفترة (YYYY-MM)"><input className={inputClass} value={sal.period} onChange={(e) => setSal({ ...sal, period: e.target.value })} /></Field>
            <Field label="الراتب الأساسي"><NumericInput value={sal.basic_salary} onChange={(v) => setSal((prev) => ({ ...prev, basic_salary: v }))} /></Field>
            <Field label="بدلات"><NumericInput value={sal.allowances} onChange={(v) => setSal((prev) => ({ ...prev, allowances: v }))} /></Field>
            <Field label="خصومات"><NumericInput value={sal.deductions} onChange={(v) => setSal((prev) => ({ ...prev, deductions: v }))} /></Field>
          </div>
        </div>
      </Modal>
    </div>
  )
}
