<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /** @var list<string> */
    private array $tables = [
        'sales_invoice_lines',
        'sales_return_lines',
        'sales_quote_items',
        'sales_order_items',
        'print_invoice_items',
    ];

    public function up(): void
    {
        foreach ($this->tables as $table) {
            Schema::table($table, function (Blueprint $blueprint) {
                $blueprint->decimal('unit_price', 18, 4)->change();
            });
        }

        // SO-2026-00016 was saved as 0.63 because unit prices were limited to 2 decimals.
        // The line total 5,000 for 8,000 units is the unrounded price 0.625.
        $orderId = DB::table('sales_orders')->where('order_number', 'SO-2026-00016')->value('id');
        if ($orderId) {
            DB::table('sales_order_items')
                ->where('sales_order_id', $orderId)
                ->where('quantity', 8000)
                ->where('unit_price', 0.63)
                ->where('line_total', 5000)
                ->update(['unit_price' => 0.625]);
        }
    }

    public function down(): void
    {
        foreach ($this->tables as $table) {
            Schema::table($table, function (Blueprint $blueprint) {
                $blueprint->decimal('unit_price', 18, 2)->change();
            });
        }
    }
};
