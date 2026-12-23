# scrcpy-server 1.19-ws9（本地修補版）

來源：https://github.com/NetrisTV/scrcpy 分支 feature/websocket-v1.19.x（a965ae3，1.19-ws8）
＋ `1.19-ws9-android13-clipboard.patch`：IClipboard 改依名稱與參數形狀反射，支援 Android 13/14 的新簽名
（原版在 Android 13 設剪貼簿丟 NoSuchMethodException，瀏覽器貼上與 Set clipboard 都失效）。
原版（1.19-ws8）：git 歷史中 7de2f01 的 vendor/Genymobile/scrcpy/scrcpy-server.jar。

## 重建（2026-12-23 實際跑過；不用 gradle，它的 AGP 4.0.1/jcenter 太舊）
1. clone 上述分支、套 patch。
2. 依 server/build_without_gradle.sh 的步驟：BuildConfig.VERSION_NAME="1.19-ws9"、aidl（build-tools 34.0.0）、
   javac -source/-target 1.8，bootclasspath = platforms/android-31/android.jar，
   classpath 加 Maven Central 的 Java-WebSocket 1.4.0、slf4j-api 1.7.25、slf4j-android 1.7.25-1。
3. d8 --release --min-api 21 --lib android-31/android.jar 所有 .class＋三個依賴 jar → classes.dex。
4. 複製原 jar，用 `zip new.jar classes.dex` 換掉 classes.dex。
5. src/common/Constants.ts 的 SERVER_VERSION 要與 VERSION_NAME 一致（ws-scrcpy 看版本較新才會殺舊 server）。
