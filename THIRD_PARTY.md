# Компоненты и лицензии

OpenCode Mobile — независимый порт [OpenCode](https://github.com/anomalyco/opencode). Версии и ревизии исходников зафиксированы в [`versions.json`](versions.json), [`.gitmodules`](.gitmodules) и [`bun.lock`](bun.lock).

| Компонент | Источник и условия |
| --- | --- |
| OpenCode | [MIT · Copyright © 2025 opencode](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/LICENSE) |
| OpenCode Desktop | [MIT · Copyright © 2026 Anomaly](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/desktop/LICENSE) · [Уведомления о сторонних компонентах](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/desktop/THIRD_PARTY_NOTICES.md) |
| Rune | [MIT · Copyright © 2026 Anomaly](https://github.com/anomalyco/rune/blob/68bbb641ccfa3d4f0539004b57fbacc8cc7c52cd/LICENSE) |
| Bun | [Файл лицензий Bun 1.4.4](https://github.com/oven-sh/bun/blob/bun-v1.4.4/LICENSE.md) |
| Public page reader | [Отдельный Cargo.toml](android/public-reader/Cargo.toml) и [Cargo.lock](android/public-reader/Cargo.lock); ureq 3.5.0, rustls 0.23.46; лицензии зависимостей включаются в APK как assets/licenses/PublicReader.txt. |
| Ghostty и ripgrep | [Ghostty](android/licenses/Ghostty.txt) · [ripgrep](android/licenses/ripgrep.txt) |
| Git, cURL и Mbed TLS | [Версии, исходники и SHA-256](android/git.json) · [Сценарий сборки](scripts/git-android.ts) |

Тексты лицензий, включая уведомления для шрифтов и библиотек, помещаются в `assets/licenses/` внутри APK. Список файлов формируется при [сборке](scripts/build.ts).

## Исходный код Git для Android

Рядом с APK в [Releases](https://github.com/WenxyManfy/opencode-mobile/releases) размещён архив `Git-2.56.1-android-sources.zip`. Он содержит исходные архивы Git и библиотек, лицензии и сценарии сборки. Инструкция находится в `README.txt` внутри архива. Файл `.sha256` позволяет проверить загрузку. Команда `bun run check` также сверяет исходные архивы с манифестом в APK.

Условия ниже относятся к указанным компонентам. Отдельная лицензия для самостоятельного кода порта в репозитории не указана.

## Лицензия MIT для кода OpenCode, Desktop и Rune

Copyright (c) 2025 opencode

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
