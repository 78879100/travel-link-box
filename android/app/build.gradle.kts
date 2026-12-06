plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.mclink.box"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.mclink.box"
        minSdk = 26
        targetSdk = 34
        versionCode = 3
        versionName = "1.0.2"
        ndk {
            // WebRTC 原生库只提供这几个 ABI
            abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64")
        }
    }

    // 正式签名：本地有 keystore 才启用，否则回退到 debug 签名（CI / 源码构建也能直接出 APK）
    val releaseKeystore = rootProject.file("keystore/travellinkbox-release.jks")
    val legacyKeystore = rootProject.file("keystore/mclink-release.jks")
    val keystore = if (releaseKeystore.exists()) releaseKeystore else legacyKeystore

    signingConfigs {
        if (keystore.exists()) {
            create("release") {
                storeFile = keystore
                storePassword = System.getenv("TLB_STORE_PASS") ?: "MCLink2026"
                keyAlias = System.getenv("TLB_KEY_ALIAS") ?: "mclink"
                keyPassword = System.getenv("TLB_KEY_PASS") ?: "MCLink2026"
                storeType = "jks"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = if (keystore.exists()) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            applicationIdSuffix = ".debug"
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module", "META-INF/DEPENDENCIES", "META-INF/LICENSE*")
        jniLibs.useLegacyPackaging = false
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.core:core-ktx:1.12.0")
    // WebRTC 原生库：优先用本地 AAR（构建更快）；没有则从 Maven 拉预编译包
    val localWebrtc = file("libs/webrtc-android.aar")
    if (localWebrtc.exists()) implementation(files(localWebrtc))
    else implementation("io.github.webrtc-sdk:android:125.6422.07")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
