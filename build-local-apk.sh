#!/usr/bin/env bash
set -e
echo "=== تحضير وبناء تطبيق مصروفي (APK) ==="
npm install
if [ ! -d "android" ]; then
  npx cap add android
fi
python3 - << 'EOF'
path = "android/app/src/main/AndroidManifest.xml"
with open(path, "r", encoding="utf-8") as f:
    xml = f.read()
for p in [
    "android.permission.INTERNET",
    "android.permission.CAMERA",
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.RECEIVE_SMS",
    "android.permission.READ_SMS"
]:
    if p not in xml:
        xml = xml.replace("<application", f'    <uses-permission android:name="{p}" />
    <application', 1)
with open(path, "w", encoding="utf-8") as f:
    f.write(xml)
EOF
python3 -c 'import glob, os, shutil; shutil.copytree("assets/android-res", "android/app/src/main/res", dirs_exist_ok=True); [os.remove(p) for p in glob.glob("android/app/src/main/res/drawable*/splash.png") + glob.glob("android/app/src/main/res/drawable*/ic_launcher_*.xml")]'
mkdir -p www/assets && cp -f assets/android-res/raw/masroufi_bip.wav www/assets/masroufi_bip.wav
npx cap sync android
node scripts/patch-android-mainactivity.js
cd android
chmod +x gradlew
./gradlew assembleDebug
echo "=== ✅ واجد! الملف راهو هنا: android/app/build/outputs/apk/debug/app-debug.apk ==="
