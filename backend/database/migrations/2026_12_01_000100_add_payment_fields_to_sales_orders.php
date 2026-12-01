<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('sales_orders', function (Blueprint $table) {
            if (! Schema::hasColumn('sales_orders', 'discount_amount')) {
                $table->decimal('discount_amount', 18, 2)->default(0)->after('subtotal');
            }
            if (! Schema::hasColumn('sales_orders', 'payment_type')) {
                $table->string('payment_type', 20)->default('credit')->after('status');
            }
            if (! Schema::hasColumn('sales_orders', 'paid_amount')) {
                $table->decimal('paid_amount', 18, 2)->default(0)->after('total');
            }
            if (! Schema::hasColumn('sales_orders', 'cash_box_id')) {
                $table->foreignId('cash_box_id')->nullable()->after('warehouse_id')->constrained('cash_boxes')->nullOnDelete();
            }
            if (! Schema::hasColumn('sales_orders', 'payment_splits')) {
                $table->json('payment_splits')->nullable()->after('cash_box_id');
            }
        });
    }

    public function down(): void
    {
        Schema::table('sales_orders', function (Blueprint $table) {
            if (Schema::hasColumn('sales_orders', 'cash_box_id')) {
                $table->dropConstrainedForeignId('cash_box_id');
            }
            foreach (['payment_splits', 'paid_amount', 'payment_type', 'discount_amount'] as $col) {
                if (Schema::hasColumn('sales_orders', $col)) {
                    $table->dropColumn($col);
                }
            }
        });
    }
};
