# The release build's R8 (build.gradle.kts). The host's classes stay as they are, names, members and all: libmbui.so
# (src/host/android_host.c, stillfail_host_android.c, core_secure_android.c) finds them, their methods and their fields by name over JNI, and their
# native methods are bound by name (Java_dev_mbui_…).
-keep class dev.mbui.** { *; }
# Keep local crash stacks readable without a mapping file.
-dontobfuscate
-keepattributes SourceFile,LineNumberTable
