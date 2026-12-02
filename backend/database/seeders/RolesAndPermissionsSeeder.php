<?php

namespace Database\Seeders;

use Illuminate\Database\Seeder;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

class RolesAndPermissionsSeeder extends Seeder
{
    public function run(): void
    {
        app()[PermissionRegistrar::class]->forgetCachedPermissions();

        $permissions = [
            'dashboard.view',
            'accounts.view',
            'accounts.manage',
            'journals.view',
            'journals.manage',
            'journals.post',
            'settings.manage',
            'sales.view',
            'sales.manage',
            'sales.invoices.edit',
            'sales.orders.edit',
            'expenses.view',
            'expenses.manage',
            'quotes.view',
            'quotes.manage',
            'print_invoices.view',
            'print_invoices.manage',
            'purchases.view',
            'purchases.manage',
            'purchases.invoices.edit',
            'warehouse.view',
            'warehouse.manage',
            'warehouse.products.request',
            'warehouse.adjustments.request',
            'warehouse.transfers.request',
            'warehouse.counts.request',
            'warehouse.master.request',
            'warehouse.approvals.view_own',
            'warehouse.approvals.review',
            'customers.view',
            'customers.manage',
            'suppliers.view',
            'suppliers.manage',
            'cash.view',
            'cash.manage',
            'profit_distributions.view',
            'profit_distributions.manage',
            'hr.view',
            'hr.manage',
            'reports.view',
            // Sensitive financials — not implied by reports.view or elevated “admin-like” custom roles.
            'reports.profits.view',
            'reports.capital.view',
            'ftth.view',
            'ftth.manage',
            'price_lists.view',
            'price_lists.manage',
            // Which price columns a viewer may see (assigned per user or via role).
            'price_lists.prices.retail',
            'price_lists.prices.wholesale',
            'price_lists.prices.super_wholesale',
            'users.manage',
        ];

        foreach ($permissions as $permission) {
            Permission::findOrCreate($permission);
        }

        $admin = Role::findOrCreate('admin');
        // True system admin keeps every permission (including capital + profits).
        $admin->syncPermissions(Permission::all());

        // Defaults are applied only when a role has no permissions yet.
        // Existing customizations (checkbox grants in Settings) must not be wiped on deploy.
        $this->seedRoleDefaults('price_viewer', [
            'price_lists.view',
        ]);

        $this->seedRoleDefaults('accountant', [
            'dashboard.view',
            'accounts.view',
            'accounts.manage',
            'journals.view',
            'journals.manage',
            'journals.post',
            'settings.manage',
            'reports.view',
            'reports.profits.view',
            'reports.capital.view',
            'ftth.view',
            'ftth.manage',
            'customers.view',
            'suppliers.view',
            'cash.view',
            'cash.manage',
            'expenses.view',
            'expenses.manage',
            'profit_distributions.view',
            'profit_distributions.manage',
            'hr.view',
        ]);

        $this->seedRoleDefaults('warehouse', [
            'dashboard.view',
            'warehouse.view',
            'warehouse.manage',
            'reports.view',
            'ftth.view',
            'ftth.manage',
        ]);

        $this->seedRoleDefaults('warehouse_manager', [
            'dashboard.view',
            'warehouse.view',
            'warehouse.products.request',
            'warehouse.adjustments.request',
            'warehouse.transfers.request',
            'warehouse.counts.request',
            'warehouse.master.request',
            'warehouse.approvals.view_own',
        ]);

        $this->seedRoleDefaults('sales', [
            'dashboard.view',
            'sales.view',
            'sales.manage',
            'quotes.view',
            'quotes.manage',
            'print_invoices.view',
            'print_invoices.manage',
            'customers.view',
            'customers.manage',
            'warehouse.view',
            'cash.view',
            'reports.view',
            'ftth.view',
            'ftth.manage',
        ]);

        $this->seedRoleDefaults('purchasing', [
            'dashboard.view',
            'purchases.view',
            'purchases.manage',
            'suppliers.view',
            'suppliers.manage',
            'warehouse.view',
            'cash.view',
            'reports.view',
        ]);
    }

    /**
     * @param  list<string>  $permissions
     */
    protected function seedRoleDefaults(string $name, array $permissions): void
    {
        $role = Role::findOrCreate($name);
        if ($role->permissions()->count() > 0) {
            return;
        }

        $role->syncPermissions($permissions);
    }
}
