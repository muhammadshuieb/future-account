<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('expense_types', function (Blueprint $table) {
            $table->id();
            $table->string('name')->unique();
            $table->foreignId('account_id')->nullable()->constrained('accounts')->nullOnDelete();
            $table->boolean('is_active')->default(true);
            $table->unsignedInteger('sort_order')->default(0);
            $table->timestamps();
        });

        $rent = DB::table('accounts')->where('code', '5103')->value('id');
        $general = DB::table('accounts')->where('code', '5104')->value('id');

        $defaults = [
            ['name' => 'إيجار', 'account_id' => $rent ?: $general, 'sort_order' => 1],
            ['name' => 'كهرباء', 'account_id' => $general, 'sort_order' => 2],
            ['name' => 'مواصلات', 'account_id' => $general, 'sort_order' => 3],
            ['name' => 'عامة', 'account_id' => $general, 'sort_order' => 4],
        ];

        foreach ($defaults as $row) {
            DB::table('expense_types')->insert($row + [
                'is_active' => true,
                'created_at' => now(),
                'updated_at' => now(),
            ]);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('expense_types');
    }
};
