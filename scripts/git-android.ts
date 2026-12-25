// Cross-compile Git's standalone commands. Nothing is linked into Desktop or the JVM.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import pins from "../android/git.json"
import { android, llvm, sdk, target } from "./native"
import { dirs, ensure, run, sha, work } from "./tools"

const build = join(work, "git-android")
const slash = (path: string) => path.replaceAll("\\", "/")
const ndk = join(sdk, "ndk", android.ndk)
const files = {
  "libgit.so": "git/git",
  "libgit_remote_http.so": "git/git-remote-http",
  "Git.txt": "git/COPYING",
  "curl.txt": "curl/COPYING",
  "MbedTLS.txt": "tls/LICENSE",
}

// Use the same archives for building locally and for the source kit next to the APK.
async function source(item: (typeof pins.sources)[number]) {
  const zip = join(work, item.archive)
  if (!existsSync(zip)) {
    const tmp = mkdtempSync(join(work, "fetch-git-"))
    try {
      const git = (...args: string[]) => run(["git", "-c", "core.autocrlf=false", ...args], tmp)
      git("init", "--quiet")
      git("fetch", "--quiet", "--depth=1", "--no-tags", item.url, item.commit)
      assert.equal(git("rev-parse", "FETCH_HEAD"), item.commit)
      git("archive", "--format=zip", `--output=${zip}`, item.commit)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  assert.equal(await sha(zip), item.sha256, `Check ${zip} or extract the pinned Git source kit into .build`)
  return zip
}

function compile() {
  const git = slash(
    process.env.OCM_GIT_ROOT ?? dirname(dirname(run(["where.exe", "git.exe"]).split(/\r?\n/)[0])),
  )
  const vs =
    "C:/Program Files (x86)/Microsoft Visual Studio/2019/BuildTools/Common7/IDE/CommonExtensions/Microsoft/CMake"
  const cmake = process.env.OCM_CMAKE ?? `${vs}/CMake/bin/cmake.exe`
  const ninja = process.env.OCM_NINJA ?? `${vs}/Ninja/ninja.exe`
  const make = join(ndk, "prebuilt/windows-x86_64/bin/make.exe")
  const shell = `${git}/usr/bin/sh.exe`
  ensure([shell, cmake, ninja, make, join(llvm, "clang.exe")])
  const path = `${git}/usr/bin;${git}/mingw64/bin;${llvm};${process.env.PATH}`
  function exec(args: string[], gitBuild = false) {
    const p = Bun.spawnSync(args, {
      cwd: gitBuild ? join(build, "git") : build,
      env: {
        ...process.env,
        Path: path,
        PATH: path,
        ...(gitBuild ? { SHELL: shell, MSYS2_ARG_CONV_EXCL: "*" } : {}),
      },
      maxBuffer: 32 << 20,
    })
    const output = p.stdout.toString() + "\n" + p.stderr.toString()
    if (!p.success) throw Error(`${args[0]}: ${p.exitCode}\n${output.slice(-3200)}`)
    return output
  }
  const tls = slash(join(build, "tls-dist"))
  function library(name: string, flags: string[]) {
    const log = exec([
      cmake,
      "-S",
      name,
      "-B",
      `${name}-build`,
      "-G",
      "Ninja",
      `-DCMAKE_MAKE_PROGRAM=${slash(ninja)}`,
      `-DCMAKE_TOOLCHAIN_FILE=${slash(ndk)}/build/cmake/android.toolchain.cmake`,
      `-DANDROID_ABI=${android.abi}`,
      `-DANDROID_PLATFORM=android-${android.min}`,
      `-DCMAKE_INSTALL_PREFIX=${slash(build)}/${name}-dist`,
      // mbedTLS records __FILE__ in diagnostics. Keep local paths out of the APK.
      `-DCMAKE_C_FLAGS=-ffile-prefix-map="${slash(build)}"=.`,
      "-DCMAKE_BUILD_TYPE=MinSizeRel",
      "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
      "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON",
      "-DBUILD_SHARED_LIBS=OFF",
      "-DBUILD_TESTING=OFF",
      ...flags,
    ])
    if (name === "curl") {
      assert.match(log, /^-- Protocols: http https\s*$/m, log.slice(-900))
      assert.match(log, /Enabled SSL backends: mbedTLS/)
      assert.match(
        readFileSync(join(build, "curl-build/lib/curl_config.h"), "utf8"),
        /#define CURL_CA_PATH "\/system\/etc\/security\/cacerts"/,
      )
    }
    exec([cmake, "--build", `${name}-build`, "--target", "install", "--parallel", "4"])
  }
  library("tls", ["-DENABLE_PROGRAMS=OFF", "-DENABLE_TESTING=OFF", "-DMBEDTLS_FATAL_WARNINGS=OFF"])
  // curl 8.24 no longer honors the old HTTP_ONLY switch.
  const disabled = [
    "DICT",
    "FILE",
    "FTP",
    "GOPHER",
    "IMAP",
    "IPFS",
    "LDAP",
    "LDAPS",
    "MQTT",
    "POP3",
    "RTSP",
    "SMTP",
    "TELNET",
    "TFTP",
    "WEBSOCKETS",
  ]
  library("curl", [
    ...disabled.map((name) => `-DCURL_DISABLE_${name}=ON`),
    "-DBUILD_STATIC_LIBS=ON",
    "-DBUILD_CURL_EXE=OFF",
    "-DBUILD_LIBCURL_DOCS=OFF",
    "-DCURL_USE_MBEDTLS=ON",
    "-DCURL_USE_OPENSSL=OFF",
    "-DCURL_USE_LIBPSL=OFF",
    "-DCURL_USE_LIBSSH2=OFF",
    "-DUSE_LIBIDN2=OFF",
    "-DCURL_ZSTD=OFF",
    "-DCURL_BROTLI=OFF",
    "-DUSE_NGHTTP2=OFF",
    "-DCURL_CA_BUNDLE=none",
    "-DCURL_CA_PATH=/system/etc/security/cacerts",
    "-DCURL_USE_PKGCONFIG=OFF",
    `-DMBEDTLS_INCLUDE_DIR=${tls}/include`,
    ...["mbedtls", "mbedx509", "mbedcrypto"].map(
      (name) => `-D${name.toUpperCase()}_LIBRARY=${tls}/lib/lib${name}.a`,
    ),
  ])
  // Host generators need Git Bash. The generated binaries must invoke Android's shell.
  exec(
    [
      make,
      "-j4",
      "git",
      "git-remote-http",
      "uname_S=Android",
      "uname_O=Android",
      "uname_M=aarch64",
      `SHELL=${shell}`,
      "SHELL_PATH=sh",
      'SHELL_PATH_CQ="/system/bin/sh"',
      `CC=clang --target=${target}${android.min}`,
      "AR=llvm-ar",
      "prefix=/system",
      `GIT_VERSION=${pins.version}`,
      `GIT_BUILT_FROM_COMMIT=${pins.sources[0].commit}`,
      "GIT_DATE=2026-10-17",
      "CFLAGS=-Os -fPIC -ffunction-sections -fdata-sections -DNO_GETDOMAINNAME",
      "LDFLAGS=-Wl,-z,max-page-size=16384 -Wl,--gc-sections -s -pie",
      "NO_RUST=1",
      "NO_GETTEXT=1",
      "NO_ICONV=1",
      "NO_TCLTK=1",
      "NO_PERL=1",
      "NO_PYTHON=1",
      "NO_EXPAT=1",
      "NO_OPENSSL=1",
      "NO_REGEX=1",
      "NO_GECOS_IN_PWENT=1",
      "NO_INSTALL_HARDLINKS=1",
      "NO_PTHREADS=1",
      "PTHREAD_LIBS=",
      "NO_SYS_POLL_H=1",
      "HAVE_DEV_TTY=1",
      "HAVE_CLOCK_GETTIME=1",
      "HAVE_CLOCK_MONOTONIC=1",
      "HAVE_GETDELIM=1",
      "CSPRNG_METHOD=getrandom",
      "HAVE_ALLOCA_H=1",
      "CURL_CONFIG=sh ../curl-dist/bin/curl-config",
      "CURL_CFLAGS=-I../curl-dist/include -DCURL_STATICLIB",
      "CURL_LDFLAGS=../curl-dist/lib/libcurl.a ../tls-dist/lib/libmbedtls.a ../tls-dist/lib/libmbedx509.a ../tls-dist/lib/libmbedcrypto.a -lz",
    ],
    true,
  )
}

export async function androidGit() {
  dirs(work)
  const archives = await Promise.all(pins.sources.map(source))
  const inputs = JSON.stringify([await sha(import.meta.path), pins, android.ndk, android.min, target])
  const stamp = join(build, "verified.json")
  const result = Object.entries(files).map(([name, path]) => ({ name, path: join(build, path) }))
  const state = async () =>
    JSON.stringify({ inputs, hashes: await Promise.all(result.map((file) => sha(file.path))) })
  if (
    existsSync(stamp) &&
    result.every((f) => existsSync(f.path)) &&
    readFileSync(stamp, "utf8") === (await state())
  )
    return result
  rmSync(build, { recursive: true, force: true })
  for (const [i, item] of pins.sources.entries()) {
    const out = join(build, item.directory)
    dirs(out)
    run(["jar", "xf", archives[i]], out)
  }
  compile()
  for (const item of result.filter((f) => f.name.endsWith(".so"))) {
    const elf = readFileSync(item.path)
    assert.ok(!elf.includes(slash(build)) && !elf.includes(build), `Build path in ${item.name}`)
  }
  await Bun.write(stamp, await state())
  return result
}

if (import.meta.main) {
  for (const file of await androidGit()) console.log(file.name, await sha(file.path))
}
