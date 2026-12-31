# Oriant Photos for Android

The Android app bundles the same React interface locally with Capacitor. It does not load the website from Vercel.

- The frontend is packaged into the APK.
- Large media and ZIP uploads go directly to the Railway Photos 003 worker using multipart uploads.
- Small authenticated library and account requests continue to use the existing API endpoint.
- No storage credentials or database secrets are embedded in the APK.

## Build

Open the repository's **Actions → Build Oriant Photos for Android** workflow and choose **Run workflow**. Download the `oriant-photos-android` artifact from the completed run and extract `app-debug.apk`.

Install the APK on Android. If Android asks, allow installation from the browser or file manager used to open it.

This is a debug-signed APK for personal testing, not a Play Store release.
