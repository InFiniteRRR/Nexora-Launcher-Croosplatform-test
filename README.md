# NEXORA Launcher — Linux & macOS

## الحصول على ملفات جاهزة (بدون سكربتات)
1. أنشئ مستودع GitHub جديد وارفع محتويات هذا المجلد.
2. افتح تبويب **Actions** وانتظر انتهاء البناء (~10 دقايق).
3. نزّل الملفات من **Artifacts**:
   - Linux: `.AppImage` (كليك يمين ← Properties ← Allow executing، ثم دبل كليك) أو `.deb`
   - Mac: `.dmg` (اسحبه إلى Applications. أول مرة: كليك يمين ← Open لأنه غير موقّع)

لنشر نسخة رسمية بروابط تنزيل: أنشئ tag مثل `v1.1.0` وتنرفع الملفات تلقائياً في Releases.

## ملاحظات
- يحتاج Java 17 أو 21 حسب نسخة ماينكرافت.
- Linux: حفظ تسجيل Microsoft يحتاج gnome-keyring أو KWallet.
- بناء يدوي بديل: `npm install && npm run dist:linux` أو `dist:mac` (على Mac).
