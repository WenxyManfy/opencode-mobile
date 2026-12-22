package dev.ocmobile.app.preview

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// The non-exportable Keystore key protects a separate, per-installation data key for Bun.
// Only the wrapped data key is saved. The launcher passes the plaintext once through a pipe.
internal object ProviderKey {
    private const val STORE = "AndroidKeyStore"
    private const val ALIAS = "opencode.provider.v1"
    private const val IV_SIZE = 12
    private const val KEY_SIZE = 32

    private fun createKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
            init(spec)
            generateKey()
        }
    }

    fun load(context: Context): ByteArray {
        val file = AtomicFile(File(context.noBackupFilesDir, "provider-key.v1"))
        val store = KeyStore.getInstance(STORE).apply { load(null) }
        val wrapping = store.getKey(ALIAS, null) as? SecretKey
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        if (file.baseFile.exists()) {
            val blob = file.readFully()
            check(blob.size == IV_SIZE + KEY_SIZE + 16)
            cipher.init(Cipher.DECRYPT_MODE, checkNotNull(wrapping), GCMParameterSpec(128, blob, 0, IV_SIZE))
            return cipher.doFinal(blob, IV_SIZE, blob.size - IV_SIZE)
        }
        cipher.init(Cipher.ENCRYPT_MODE, wrapping ?: createKey())
        check(cipher.iv.size == IV_SIZE)
        val key = ByteArray(KEY_SIZE).also { SecureRandom().nextBytes(it) }
        val wrapped = cipher.iv + cipher.doFinal(key)
        val stream = file.startWrite()
        try {
            stream.write(wrapped)
            file.finishWrite(stream)
        } catch (e: Exception) {
            file.failWrite(stream)
            key.fill(0)
            throw e
        }
        return key
    }
}
