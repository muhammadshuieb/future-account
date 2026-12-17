<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        if (! Schema::hasTable('cash_box_opening_entries')) {
            Schema::create('cash_box_opening_entries', function (Blueprint $table) {
                $table->id();
                $table->foreignId('cash_box_id')->constrained('cash_boxes')->cascadeOnDelete();
                $table->decimal('amount', 18, 2);
                $table->string('note', 500)->nullable();
                $table->unsignedInteger('sort_order')->default(0);
                $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
                $table->timestamps();

                $table->index(['cash_box_id', 'sort_order']);
            });
        }

        // Preserve existing opening balances as a single legacy line (once).
        if (DB::table('cash_box_opening_entries')->count() > 0) {
            return;
        }

        $boxes = DB::table('cash_boxes')
            ->select(['id', 'opening_balance'])
            ->where('opening_balance', '!=', 0)
            ->get();

        $now = now();
        foreach ($boxes as $box) {
            DB::table('cash_box_opening_entries')->insert([
                'cash_box_id' => $box->id,
                'amount' => $box->opening_balance,
                'note' => 'رصيد افتتاحي',
                'sort_order' => 1,
                'created_by' => null,
                'created_at' => $now,
                'updated_at' => $now,
            ]);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('cash_box_opening_entries');
    }
};
