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
