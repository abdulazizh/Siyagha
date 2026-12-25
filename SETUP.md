# تشغيل نسخة جديدة من صياغة على Windows

ثبّت Node.js 22 ثم نفّذ الأوامر التالية في مجلد المشروع.

```powershell
npm ci
npm ci --prefix tooling
if (!(Test-Path server/license-config.cjs)) {
  Copy-Item server/license-config.example.cjs server/license-config.cjs
}
```

على جهاز جديد فقط، اضبط عنوان خدمة التراخيص والمفتاح العام في النسخة المحلية أو عرّف متغيري البيئة
`SIYAGHA_LICENSE_URL` و`SIYAGHA_LICENSE_PUBLIC_KEY`. لا تستخدم مفتاح الإدارة. احتفظ بالإعدادات المحلية خارج Git.

نفّذ `npm run build` ثم `npm start`. افتح http://127.0.0.1:47831/ وأكمل التفعيل.
تحتاج خدمة الهاتف إلى شهادة جديدة خاصة بشبكة المحل. راجع [دليل الهاتف](P0-PHONE-TEST.md).

المستودع يحتوي على مصدر التطبيق ومخطط قاعدة البيانات واختبارات ببيانات وهمية. احفظ نسخ بيانات المحل الاحتياطية ومفاتيح الاسترداد بصورة مستقلة.

## بناء مثبّت الإصدار

على ويندوز، وبعد `npm ci` و`npm ci --prefix tooling` و`npm run build`:

```powershell
npm --prefix tooling run setup-build   # مرة واحدة: يثبت electron وelectron-builder
# عرّف عنوان خدمة التراخيص والمفتاح القابل للنشر (أو أنشئ server/license-config.cjs)
$env:SIYAGHA_LICENSE_URL = 'https://<project>.supabase.co'
$env:SIYAGHA_LICENSE_PUBLIC_KEY = 'sb_publishable_...'
node tooling/build.cjs                 # ينتج release/Siyagha-Desktop-Setup-x64.exe
```

المثبّت يعرض اتفاقية الاستخدام والترخيص (`build/license.txt`، ونسختها `LICENSE-AR.md`) ولا يبدأ نسخ الملفات قبل الموافقة عليها وإدخال كود ترخيص صالح يُتحقق منه عبر خدمة التراخيص. في التثبيت الصامت مرّر `/LICENSEKEY=<الكود>`. يُحفظ الكود المعلّق في `%APPDATA%\Siyagha\security\install-license.json` ثم يعيد التطبيق التحقق منه أونلاين عند أول تشغيل قبل اعتماده وتشفيره عبر `safeStorage` وحذف الملف المعلّق، ويطلب كود الترخيص عند التشغيل إذا لم يكن الترخيص صالحاً. تظهر شاشة سبلاش بهوية «صياغة» أثناء بدء التشغيل.

الإصدار الرسمي يُبنى ويُنشر آلياً عبر GitHub Actions عند الدمج في `main` (راجع `.github/workflows/release.yml`)، ويتحقق من النسخة المحزّبة بوضع `--p0-test` قبل النشر. وسم الإصدار مشتق من `version` في `package.json`، ولتجاوز الوسم شغّل السير يدوياً من تبويب Actions مع تحديد وسم جديد.
