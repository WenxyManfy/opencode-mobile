#define _GNU_SOURCE
#include <jni.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

// Android's public Java API lacks RENAME_NOREPLACE. Pass UTF-8 bytes to preserve supplementary
// characters in file names (JNI's GetStringUTFChars returns modified UTF-8).
static int name(JNIEnv *env, jbyteArray bytes, char *out) {
    if (!bytes) return 0;
    jsize length = (*env)->GetArrayLength(env, bytes);
    if (length < 1 || length > NAME_MAX) return 0;
    (*env)->GetByteArrayRegion(env, bytes, 0, length, (jbyte *)out);
    if ((*env)->ExceptionCheck(env)) return 0;
    out[length] = 0;
    return !memchr(out, 0, length) && !strchr(out, '/') && strcmp(out, ".") && strcmp(out, "..");
}

JNIEXPORT jboolean JNICALL Java_dev_ocmobile_app_preview_ProjectDocuments_renameEntry(
    JNIEnv *env, jobject provider, jint parent, jbyteArray from, jbyteArray to) {
    (void)provider;
    char src[NAME_MAX + 1], dst[NAME_MAX + 1];
    return parent >= 0 && name(env, from, src) && name(env, to, dst) &&
           renameat2(parent, src, parent, dst, RENAME_NOREPLACE) == 0;
}
