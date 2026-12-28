import groovy.json.JsonSlurper

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
}

// The version of Nootion itself (package.json of the repository).
val nootion = (JsonSlurper().parse(rootDir.resolve("../../../package.json")) as Map<*, *>)["version"] as String
val keystore: String? = System.getenv("ANDROID_KEYSTORE_FILE")

android {
  namespace = "app.nootion.mobile"
  compileSdk = 36
  defaultConfig {
    applicationId = "app.nootion.mobile"
    minSdk = 29
    targetSdk = 35
    versionCode = System.getenv("VERSION_CODE")?.toInt() ?: 1
    versionName = nootion
  }
  signingConfigs {
    if (keystore != null) {
      create("release") {
        storeFile = file(keystore)
        storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
        keyAlias = System.getenv("ANDROID_KEY_ALIAS")
        keyPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
      }
    }
  }
  buildTypes {
    release {
      isMinifyEnabled = false
      signingConfig = signingConfigs.findByName("release")
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}

dependencies {
  implementation("androidx.activity:activity:1.10.1")
  implementation("androidx.core:core-ktx:1.16.0")
  implementation("androidx.webkit:webkit:1.14.0")
  // Only used when the server has FCM set up.
  implementation("com.google.firebase:firebase-messaging:24.1.2")
  // Firebase brings one from before permissions were asked the way MainActivity does.
  constraints { implementation("androidx.fragment:fragment:1.8.6") }
}
