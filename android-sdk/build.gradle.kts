// MapMatch Android SDK as a library module.
//
// Two ways to use it (see README.md):
//   1. Copy MapMatchClient.kt into your app and add the three dependencies below
//      to your app's build.gradle.kts. You do not need this file then.
//   2. Include this folder as a module: in settings.gradle.kts
//        include(":mapmatch-sdk")
//        project(":mapmatch-sdk").projectDir = file("path/to/android-sdk")
//      and in the app: implementation(project(":mapmatch-sdk")).
//
// Plugin versions come from the root project (the usual
// `id("com.android.library") version "8.x" apply false` there), so none are set here.

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.mapmatch.sdk"
    compileSdk = 34

    defaultConfig {
        minSdk = 24 // ConnectivityManager.registerDefaultNetworkCallback needs API 24
    }
    // A library has no targetSdk of its own (defaultConfig.targetSdk is
    // deprecated for libraries in AGP 8); the app's decides. These make lint
    // and tests check against 34, which is what the SDK was written for.
    lint { targetSdk = 34 }
    testOptions { targetSdk = 34 }

    // The library is one file in this folder, not the usual src/main/kotlin tree.
    sourceSets["main"].apply {
        java.srcDirs(".")
        manifest.srcFile("AndroidManifest.xml")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

// Keep build output out of the source folder, which is also the source root above.
layout.buildDirectory.set(rootProject.layout.buildDirectory.dir("mapmatch-sdk"))

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    // FusedLocationProviderClient. Needs Google Play services on the phone.
    implementation("com.google.android.gms:play-services-location:21.3.0")
}
