plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing comes from repo secrets via environment variables (see .github/workflows/android.yml).
// The key is never in this public repo. A build without them falls back to the debug key.
val ksPath: String? = System.getenv("KEYSTORE_PATH")

android {
    namespace = "com.harborapps.snap"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.harborapps.snap"
        minSdk = 26
        targetSdk = 35
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("VERSION_NAME") ?: "1.0.0"
    }

    signingConfigs {
        if (ksPath != null) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = System.getenv("KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KEY_ALIAS")
                keyPassword = System.getenv("KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (ksPath != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    // The app is the web app in ../docs, shipped inside the APK and served from a secure local origin.
    sourceSets {
        getByName("main") { assets.srcDir(layout.buildDirectory.dir("webassets")) }
    }
}

val syncWeb by tasks.registering(Sync::class) {
    from(rootProject.file("../docs")) { exclude("sw.js", "data/**") }
    into(layout.buildDirectory.dir("webassets/web"))
}
tasks.named("preBuild") { dependsOn(syncWeb) }

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
}
