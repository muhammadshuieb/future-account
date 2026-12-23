<?php

namespace App\Services;

use App\Models\Currency;
use App\Models\ExchangeRate;
use App\Models\Setting;
use Illuminate\Support\Carbon;
use Illuminate\Validation\ValidationException;

class CurrencyService
{
    public function baseCurrency(): string
    {
        return strtoupper((string) Setting::getValue('currency', 'USD'));
    }

    public function supportedCodes(): array
    {
        return Currency::query()
            ->where('is_active', true)
            ->orderBy('code')
            ->pluck('code')
            ->all();
    }

    /**
     * Rate meaning: 1 unit of $fromCurrency = $rate units of $toCurrency.
     */
    public function getRate(string $fromCurrency, string $toCurrency, ?string $asOf = null): float
    {
        $from = strtoupper($fromCurrency);
        $to = strtoupper($toCurrency);

        if ($from === $to) {
            return 1.0;
        }

        $asOf = $asOf ?: now()->toDateString();

        $direct = ExchangeRate::query()
            ->where('from_currency', $from)
            ->where('to_currency', $to)
            ->whereDate('rate_date', '<=', $asOf)
            ->orderByDesc('rate_date')
            ->value('rate');

        if ($direct !== null) {
            return (float) $direct;
        }

        $inverse = ExchangeRate::query()
            ->where('from_currency', $to)
            ->where('to_currency', $from)
            ->whereDate('rate_date', '<=', $asOf)
            ->orderByDesc('rate_date')
            ->value('rate');

        if ($inverse !== null && (float) $inverse != 0.0) {
            return round(1 / (float) $inverse, 8);
        }

        // Cross via base currency
        $base = $this->baseCurrency();
        if ($from !== $base && $to !== $base) {
            $toBase = $this->getRate($from, $base, $asOf);
            $fromBase = $this->getRate($base, $to, $asOf);

            return round($toBase * $fromBase, 8);
        }

        throw ValidationException::withMessages([
            'exchange_rate' => ["لا يوجد سعر صرف من {$from} إلى {$to} بتاريخ {$asOf}."],
        ]);
    }

    public function convert(float $amount, string $fromCurrency, string $toCurrency, ?string $asOf = null, ?float $overrideRate = null): float
    {
        $rate = $overrideRate ?? $this->getRate($fromCurrency, $toCurrency, $asOf);

        return round($amount * $rate, 2);
    }

    /**
     * Resolve document FX fields relative to system base currency.
     *
     * @return array{currency: string, exchange_rate: float, base_amount: float}
     */
    public function resolveDocumentFx(
        float $documentAmount,
        ?string $currency = null,
        ?float $exchangeRate = null,
        ?string $asOf = null,
    ): array {
        $base = $this->baseCurrency();
        $currency = strtoupper($currency ?: $base);
        $asOf = $asOf ?: now()->toDateString();

        if ($currency === $base) {
            $rate = 1.0;
        } else {
            $provided = $exchangeRate !== null && $exchangeRate > 0 ? (float) $exchangeRate : null;
            // Forms default the rate to 1. For foreign currency that would post native
            // amounts into the USD ledger (e.g. 25,000 SYP → 25,000 USD on trial balance).
            if ($provided !== null && abs($provided - 1.0) > 0.0000001) {
                $rate = $provided;
            } else {
                $rate = $this->getRate($currency, $base, $asOf);
            }
        }

        return [
            'currency' => $currency,
            'exchange_rate' => round($rate, 8),
            'base_amount' => round($documentAmount * $rate, 2),
        ];
    }

    public function ensureSeeded(): void
    {
        // USD is the system base; SYP, TRY, CNY, and SAR are secondary.
        $defaults = [
            ['code' => 'USD', 'name' => 'الدولار الأمريكي', 'name_en' => 'US Dollar', 'symbol' => '$', 'decimal_places' => 2],
            ['code' => 'SYP', 'name' => 'الليرة السورية', 'name_en' => 'Syrian Pound', 'symbol' => 'ل.س', 'decimal_places' => 2],
            ['code' => 'TRY', 'name' => 'الليرة التركية', 'name_en' => 'Turkish Lira', 'symbol' => '₺', 'decimal_places' => 2],
            ['code' => 'CNY', 'name' => 'اليوان الصيني', 'name_en' => 'Chinese Yuan', 'symbol' => 'CN¥', 'decimal_places' => 2],
            ['code' => 'SAR', 'name' => 'الريال السعودي', 'name_en' => 'Saudi Riyal', 'symbol' => 'ر.س', 'decimal_places' => 2],
        ];

        foreach ($defaults as $row) {
            Currency::query()->updateOrCreate(['code' => $row['code']], $row + ['is_active' => true]);
        }
    }

    public function seedDemoRates(?Carbon $date = null): void
    {
        $date = ($date ?? now())->toDateString();
        $this->ensureSeeded();

        // Rates: 1 FROM = rate TO. Base is USD (1 USD = 1 base).
        // Secondary currencies quoted relative to USD
        // (demo: 1 USD = 15000 SYP, 1 USD ≈ 33.333 TRY, 1 USD = 6.75 CNY, 1 USD = 3.75 SAR).
        $usdToSyp = 15000;
        $usdToTry = round(15000 / 450, 8);
        $usdToCny = 6.75;
        $usdToSar = 3.75;
        $cnyToSyp = round($usdToSyp / $usdToCny, 8);
        $cnyToTry = round($usdToTry / $usdToCny, 8);
        $sarToSyp = round($usdToSyp / $usdToSar, 8);
        $sarToTry = round($usdToTry / $usdToSar, 8);
        $sarToCny = round($usdToCny / $usdToSar, 8);
        $rows = [
            ['from_currency' => 'USD', 'to_currency' => 'SYP', 'rate' => $usdToSyp],
            ['from_currency' => 'SYP', 'to_currency' => 'USD', 'rate' => round(1 / $usdToSyp, 8)],
            ['from_currency' => 'USD', 'to_currency' => 'TRY', 'rate' => $usdToTry],
            ['from_currency' => 'TRY', 'to_currency' => 'USD', 'rate' => round(1 / $usdToTry, 8)],
            ['from_currency' => 'TRY', 'to_currency' => 'SYP', 'rate' => 450],
            ['from_currency' => 'SYP', 'to_currency' => 'TRY', 'rate' => round(1 / 450, 8)],
            ['from_currency' => 'USD', 'to_currency' => 'CNY', 'rate' => $usdToCny],
            ['from_currency' => 'CNY', 'to_currency' => 'USD', 'rate' => round(1 / $usdToCny, 8)],
            ['from_currency' => 'CNY', 'to_currency' => 'SYP', 'rate' => $cnyToSyp],
            ['from_currency' => 'SYP', 'to_currency' => 'CNY', 'rate' => round(1 / $cnyToSyp, 8)],
            ['from_currency' => 'CNY', 'to_currency' => 'TRY', 'rate' => $cnyToTry],
            ['from_currency' => 'TRY', 'to_currency' => 'CNY', 'rate' => round(1 / $cnyToTry, 8)],
            ['from_currency' => 'USD', 'to_currency' => 'SAR', 'rate' => $usdToSar],
            ['from_currency' => 'SAR', 'to_currency' => 'USD', 'rate' => round(1 / $usdToSar, 8)],
            ['from_currency' => 'SAR', 'to_currency' => 'SYP', 'rate' => $sarToSyp],
            ['from_currency' => 'SYP', 'to_currency' => 'SAR', 'rate' => round(1 / $sarToSyp, 8)],
            ['from_currency' => 'SAR', 'to_currency' => 'TRY', 'rate' => $sarToTry],
            ['from_currency' => 'TRY', 'to_currency' => 'SAR', 'rate' => round(1 / $sarToTry, 8)],
            ['from_currency' => 'SAR', 'to_currency' => 'CNY', 'rate' => $sarToCny],
            ['from_currency' => 'CNY', 'to_currency' => 'SAR', 'rate' => round(1 / $sarToCny, 8)],
        ];

        foreach ($rows as $row) {
            ExchangeRate::query()->updateOrCreate(
                [
                    'from_currency' => $row['from_currency'],
                    'to_currency' => $row['to_currency'],
                    'rate_date' => $date,
                ],
                [
                    'rate' => $row['rate'],
                    'notes' => 'سعر تجريبي',
                ]
            );
        }
    }
}
