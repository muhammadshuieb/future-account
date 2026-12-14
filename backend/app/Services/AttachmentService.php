<?php

namespace App\Services;

use App\Models\Attachment;
use App\Models\CurrencyExchange;
use App\Models\Expense;
use App\Models\PurchaseInvoice;
use App\Models\Receipt;
use App\Models\SalesInvoice;
use App\Models\SalesOrder;
use App\Models\SupplierPayment;
use App\Models\User;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Storage;
use Illuminate\Validation\ValidationException;

class AttachmentService
{
    /** Max upload size in bytes (matches nginx client_max_body_size). */
    public const MAX_BYTES = 20 * 1024 * 1024;

    /** Long-edge cap for stored images — sharp enough for receipts/docs. */
    public const IMAGE_MAX_EDGE = 3200;

    /** JPEG/WebP encode quality (0–100). High to avoid visible loss. */
    public const IMAGE_QUALITY = 90;

    /** @var array<string, class-string<Model>> */
    public const TYPE_MAP = [
        'sales_invoice' => SalesInvoice::class,
        'sales_order' => SalesOrder::class,
        'purchase_invoice' => PurchaseInvoice::class,
        'currency_exchange' => CurrencyExchange::class,
        'receipt' => Receipt::class,
        'supplier_payment' => SupplierPayment::class,
        'expense' => Expense::class,
    ];

    /** @var array<string, string|list<string>> */
    public const PERMISSION_MAP = [
        'sales_invoice' => 'sales.manage',
        'sales_order' => ['sales.manage', 'sales.orders.edit'],
        'purchase_invoice' => 'purchases.manage',
        'currency_exchange' => 'cash.manage',
        'receipt' => 'sales.manage',
        'supplier_payment' => 'purchases.manage',
        'expense' => 'expenses.manage',
    ];

    /** @var array<string, string|list<string>> */
    public const VIEW_PERMISSION_MAP = [
        'sales_invoice' => 'sales.view',
        'sales_order' => ['sales.view', 'sales.orders.edit'],
        'purchase_invoice' => 'purchases.view',
        'currency_exchange' => 'cash.view',
        'receipt' => 'sales.view',
        'supplier_payment' => 'purchases.view',
        'expense' => 'expenses.view',
    ];

    public function resolveType(string $type): string
    {
        $key = strtolower(trim($type));
        if (! isset(self::TYPE_MAP[$key])) {
            throw ValidationException::withMessages([
                'attachable_type' => ['نوع المرفق غير مدعوم.'],
            ]);
        }

        return $key;
    }

    public function resolveModel(string $type, int $id): Model
    {
        $key = $this->resolveType($type);
        $class = self::TYPE_MAP[$key];

        return $class::query()->findOrFail($id);
    }

    public function managePermission(string $type): string
    {
        $perm = self::PERMISSION_MAP[$this->resolveType($type)];

        return is_array($perm) ? (string) ($perm[0] ?? '') : $perm;
    }

    /** @return list<string> */
    public function managePermissions(string $type): array
    {
        $perm = self::PERMISSION_MAP[$this->resolveType($type)];

        return is_array($perm) ? array_values($perm) : [$perm];
    }

    public function viewPermission(string $type): string
    {
        $perm = self::VIEW_PERMISSION_MAP[$this->resolveType($type)];

        return is_array($perm) ? (string) ($perm[0] ?? '') : $perm;
    }

    /** @return list<string> */
    public function viewPermissions(string $type): array
    {
        $perm = self::VIEW_PERMISSION_MAP[$this->resolveType($type)];

        return is_array($perm) ? array_values($perm) : [$perm];
    }

    public function store(Model $attachable, UploadedFile $file, User $user): Attachment
    {
        $this->assertValidFile($file);
        $file = $this->optimizeImageIfNeeded($file);
        $this->assertValidFile($file);

        $disk = 'attachments';
        $dir = class_basename($attachable).'/'.$attachable->getKey();
        $path = $file->store($dir, $disk);

        if (! $path) {
            throw ValidationException::withMessages(['file' => ['تعذر حفظ الملف.']]);
        }

        return Attachment::query()->create([
            'attachable_type' => $attachable::class,
            'attachable_id' => $attachable->getKey(),
            'disk' => $disk,
            'path' => $path,
            'original_name' => $file->getClientOriginalName(),
            'mime_type' => $file->getMimeType() ?: $file->getClientMimeType(),
            'size' => $file->getSize() ?: 0,
            'uploaded_by' => $user->id,
        ]);
    }

    public function delete(Attachment $attachment): void
    {
        Storage::disk($attachment->disk)->delete($attachment->path);
        $attachment->delete();
    }

    protected function assertValidFile(UploadedFile $file): void
    {
        if (($file->getSize() ?: 0) > self::MAX_BYTES) {
            throw ValidationException::withMessages([
                'file' => ['حجم الملف يجب ألا يتجاوز 20 ميغابايت.'],
            ]);
        }

        $allowed = [
            'image/jpeg', 'image/png', 'image/webp', 'application/pdf',
            'application/vnd.ms-excel',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ];
        $mime = $file->getMimeType() ?: $file->getClientMimeType();
        $ext = strtolower($file->getClientOriginalExtension());
        $allowedExt = ['jpg', 'jpeg', 'png', 'webp', 'pdf', 'xls', 'xlsx'];

        if ((! $mime || ! in_array($mime, $allowed, true)) && ! in_array($ext, $allowedExt, true)) {
            throw ValidationException::withMessages([
                'file' => ['يُسمح بصور JPG/PNG/WebP أو ملفات PDF أو Excel فقط.'],
            ]);
        }
    }

    /**
     * Downscale / re-encode large images with GD while keeping high visual quality.
     * Non-images and tiny images are returned unchanged.
     */
    protected function optimizeImageIfNeeded(UploadedFile $file): UploadedFile
    {
        if (! extension_loaded('gd') || ! function_exists('imagecreatetruecolor')) {
            return $file;
        }

        $mime = strtolower((string) ($file->getMimeType() ?: $file->getClientMimeType() ?: ''));
        $ext = strtolower($file->getClientOriginalExtension());
        $isJpeg = in_array($mime, ['image/jpeg', 'image/jpg'], true) || in_array($ext, ['jpg', 'jpeg'], true);
        $isPng = $mime === 'image/png' || $ext === 'png';
        $isWebp = $mime === 'image/webp' || $ext === 'webp';

        if (! $isJpeg && ! $isPng && ! $isWebp) {
            return $file;
        }

        $path = $file->getRealPath();
        if (! $path || ! is_readable($path)) {
            return $file;
        }

        $info = @getimagesize($path);
        if (! $info || empty($info[0]) || empty($info[1])) {
            return $file;
        }

        $width = (int) $info[0];
        $height = (int) $info[1];
        $longEdge = max($width, $height);
        $size = (int) ($file->getSize() ?: 0);
        $needsResize = $longEdge > self::IMAGE_MAX_EDGE;
        $needsCompress = $size > (2 * 1024 * 1024) || $needsResize;

        if (! $needsCompress) {
            return $file;
        }

        // Large truecolor buffers need headroom beyond the default 128M CLI limit.
        $currentLimit = ini_get('memory_limit');
        if (is_string($currentLimit) && $currentLimit !== '' && $currentLimit !== '-1') {
            @ini_set('memory_limit', '256M');
        }

        $source = match (true) {
            $isJpeg => @imagecreatefromjpeg($path),
            $isPng => @imagecreatefrompng($path),
            $isWebp && function_exists('imagecreatefromwebp') => @imagecreatefromwebp($path),
            default => false,
        };

        if ($source === false) {
            return $file;
        }

        $scale = $needsResize ? (self::IMAGE_MAX_EDGE / $longEdge) : 1.0;
        $newW = max(1, (int) round($width * $scale));
        $newH = max(1, (int) round($height * $scale));

        $canvas = imagecreatetruecolor($newW, $newH);
        if ($canvas === false) {
            imagedestroy($source);

            return $file;
        }

        // Preserve PNG transparency when keeping PNG; JPEG path fills white.
        $keepPng = $isPng && $size <= (6 * 1024 * 1024) && ! $needsResize;
        if ($keepPng) {
            imagealphablending($canvas, false);
            imagesavealpha($canvas, true);
            $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
            imagefilledrectangle($canvas, 0, 0, $newW, $newH, $transparent);
        } else {
            $white = imagecolorallocate($canvas, 255, 255, 255);
            imagefilledrectangle($canvas, 0, 0, $newW, $newH, $white);
        }

        imagecopyresampled($canvas, $source, 0, 0, 0, 0, $newW, $newH, $width, $height);
        imagedestroy($source);

        $tmp = tempnam(sys_get_temp_dir(), 'attimg');
        if ($tmp === false) {
            imagedestroy($canvas);

            return $file;
        }

        $outName = $file->getClientOriginalName();
        $outMime = $mime;

        if ($keepPng) {
            imagepng($canvas, $tmp, 6);
            $outMime = 'image/png';
            if (! str_ends_with(strtolower($outName), '.png')) {
                $outName = preg_replace('/\.[^.]+$/', '', $outName).'.png';
            }
        } elseif ($isWebp && function_exists('imagewebp')) {
            imagewebp($canvas, $tmp, self::IMAGE_QUALITY);
            $outMime = 'image/webp';
            $outName = preg_replace('/\.[^.]+$/', '', $outName).'.webp';
        } else {
            imagejpeg($canvas, $tmp, self::IMAGE_QUALITY);
            $outMime = 'image/jpeg';
            $outName = preg_replace('/\.[^.]+$/', '', $outName).'.jpg';
        }

        imagedestroy($canvas);

        $optimizedSize = filesize($tmp) ?: 0;
        // Keep original if optimization somehow grew the file and we did not need a resize.
        if ($optimizedSize <= 0 || ($optimizedSize >= $size && ! $needsResize)) {
            @unlink($tmp);

            return $file;
        }

        return new UploadedFile(
            $tmp,
            is_string($outName) ? $outName : 'image.jpg',
            $outMime,
            null,
            true,
        );
    }
}
