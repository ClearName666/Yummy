<div align="center">

<img src="src/renderer/icon.png" alt="YummyOLED Logo" width="112" height="112" />

# YummyOLED — Anime Desktop Client

**Современный десктопный аниме-клиент под Windows 10/11 на движке Chromium с абсолютно черным OLED-интерфейсом (`#000000`), мульти-плеером, стопкой активного просмотра, встроенным AdBlock, скачиванием сезонов и нейросетевым GPU-апскейлом Anime4K.**

[![Latest Release](https://img.shields.io/github/v/release/ClearName666/Yummy?style=for-the-badge&color=ff2a5f&label=Скачать%20Setup)](https://github.com/ClearName666/Yummy/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D4?style=for-the-badge&logo=windows)](https://github.com/ClearName666/Yummy/releases/latest)
[![Chromium](https://img.shields.io/badge/Engine-Electron%20%2F%20Chromium-181824?style=for-the-badge&logo=googlechrome)](https://www.electronjs.org/)
[![WebGPU](https://img.shields.io/badge/Upscaler-WebGPU%20Anime4K-00d68f?style=for-the-badge)](https://github.com/ClearName666/Yummy)
[![License](https://img.shields.io/github/license/ClearName666/Yummy?style=for-the-badge&color=8b5cf6)](LICENSE)

[**⬇ Скачать установщик `YummyOLED-Setup-1.0.0.exe`**](https://github.com/ClearName666/Yummy/releases/latest) • [**Сообщить об ошибке**](https://github.com/ClearName666/Yummy/issues)

</div>

---

## ✨ Ключевые возможности

- 🖤 **True OLED `#000000` интерфейс** — контрастный безрамочный дизайн с плавными микро-анимациями, мгновенным живым поиском (`Ctrl+K`) и бесконечной автоподгрузкой ленты при прокрутке (`IntersectionObserver`).
- 🎬 **Мульти-плеер и озвучки** — поддержка всех балансеров (`Kodik`, `Alloha`, `CVH`, `Aksor` и др.), быстрое переключение студий озвучки/субтитров и сохранение выбранного плеера для каждого тайтла.
- 📚 **Стопка активного просмотра и память сессий** — закрепленная панель аниме, которые вы смотрите прямо сейчас, с точным автосохранением серии и секунды остановки для мгновенного возврата в один клик.
- 🛡️ **Трехуровневая защита AdBlock Shield** — блокировка рекламных сетей, VAST/preroll-манифестов, всплывающих окон и баннеров на сетевом уровне Chromium.
- ⚡ **Нейросетевой GPU-апскейл в реальном времени (WebGPU)** — опциональный тумблер под плеером с режимами `Anime4K Mode A (CNN Restore + 2x Upscale)`, `Fast`, `Ultra` и шейдером `Line-Art CAS`. В простое видеокарта загружена на `0%`.
- ⏭ **Умный пропуск опенингов и Режим Марафона** — плавный анимированный пропуск опенингов (таймкоды YummyAnime + AniSkip API) и бесшовное автопереключение серий без выхода из полноэкранного режима.
- 📥 **Пакетное скачивание всего аниме целиком** — встроенный менеджер загрузок на базе `FFmpeg` сохраняет выбранный сезон или диапазон серий в `.mp4` (до `1080p`) в любую выбранную папку.
- 🔄 **Автопроверка обновлений в 1 клик** — при запуске приложение проверяет новые релизы в этом репозитории и выводит кнопку в боковой панели, которая сама скачивает обновление, устанавливает его и перезапускает программу.
- 💿 **Эталонный установщик и деинсталлятор Windows** — современный `Setup .exe` с выбором папки, оценкой свободного места, регистрацией в *«Параметры Windows → Установленные приложения»*, ярлыками Рабочего стола и меню «Пуск», а также `Uninstall-YummyOLED.exe` для полного бесследного удаления или чистой онлайн-переустановки с GitHub.

---

## 🚀 Установка в Windows

1. Перейдите в раздел [**Releases**](https://github.com/ClearName666/Yummy/releases/latest) и скачайте **`YummyOLED-Setup-1.0.0.exe`**.
2. Запустите установщик, при желании выберите папку установки (по умолчанию `%LocalAppData%\Programs\YummyOLED`, права администратора не требуются) и отметьте нужные ярлыки.
3. Нажмите **«Установить YummyOLED →»** — приложение готово к работе!

### Обновление и полное удаление

- **Автообновление:** при выходе новой версии на GitHub в левой боковой панели загорается кнопка **«Обновить vX.Y.Z»** — нажмите её и подтвердите обновление, программа обновится и перезапустится автоматически с сохранением вашей стопки просмотра.
- **Полное удаление или переустановка:** откройте *Параметры Windows → Приложения → Установленные приложения → YummyOLED* (или ярлык *«Удалить YummyOLED»* в меню «Пуск»). Доступны два режима:
  - **Удалить целиком** — завершает процессы, удаляет ярлыки, ветку реестра, кэш/сессии и саму папку программы без остатка.
  - **Переустановить с GitHub** — скачивает свежий релиз и выполняет чистую переустановку.
- Поддерживаются ключи командной строки:
  - `YummyOLED-Setup-1.0.0.exe /S "/D=C:\Path\To\YummyOLED"` — тихая установка.
  - `Uninstall-YummyOLED.exe /S` — тихое полное удаление всех компонентов.
  - `Uninstall-YummyOLED.exe /reinstall` — запуск мастера переустановки.

---

## 🛠 Сборка из исходного кода

### Требования
- **Windows 10 / 11 (x64)**
- **Node.js 20+** и **npm**
- **.NET Framework 4.x** (встроен в Windows: `csc.exe` используется для компиляции нативных `Setup` и `Uninstall` модулей)

### Команды разработчика

```powershell
# 1. Клонирование репозитория
git clone https://github.com/ClearName666/Yummy.git
cd Yummy

# 2. Установка зависимостей (автоматически подготовит локальные бандлы Anime4K, HLS и FFmpeg)
npm install

# 3. Запуск в режиме разработки
npm start

# 4. Автоматическая самопроверка всех подсистем (API, AdBlock, WebGPU WGSL, UI)
npm run selftest

# 5. Полная сборка приложения + современного Windows Setup и Uninstaller в папку release/
npm run dist
```

После выполнения `npm run dist` в папке `release/` будут созданы:
- `YummyOLED-Setup-1.0.0.exe` — однофайловый установщик со встроенным архивом и моделями.
- `Uninstall-YummyOLED.exe` — автономный деинсталлятор/реинсталлятор.
- `SHA256SUMS.txt` — контрольная сумма SHA-256 для проверки целостности.

---

## 📂 Структура проекта

```text
Yummy/
├── assets/
│   └── icon.ico                 # Мультиразмерная иконка Windows (16..256 px)
├── installer/
│   ├── Installer.cs             # Современный OLED Setup Wizard (WinForms + ZIP Stream + Реестр)
│   └── Uninstaller.cs           # Современный деинсталлятор и онлайн-реинсталлятор с GitHub
├── models/
│   ├── anime4k/                 # WGSL-шейдер Line-Art CAS + бандл Anime4K WebGPU
│   └── manifest.json            # Манифест локальных моделей апскейла
├── scripts/
│   ├── stage-models.js          # Автосборка локальных ассетов (Anime4K, HLS, FFmpeg)
│   ├── generate-icon.py         # Генератор фирменной иконки
│   ├── build-exe.js             # Сборка Chromium/Electron пакета (dist/)
│   └── build-installer.js       # Сборка Setup .exe и Uninstall .exe (release/)
└── src/
    ├── main/
    │   ├── main.js              # Главный процесс Electron, IPC и локальный сервер
    │   ├── updaterService.js    # Автопроверка и установка обновлений с GitHub Releases
    │   ├── apiService.js        # Клиент каталога, фильтров, расписания и рекомендаций
    │   ├── streamExtractor.js   # Прямой резолвер потоков HLS/MP4 и таймкодов опенингов
    │   ├── downloadManager.js   # Пакетное скачивание аниме через FFmpeg
    │   ├── sessionStore.js      # Хранилище стопки просмотра, таймкодов и настроек
    │   └── adblock.js           # Сетевой и DOM-блокировщик рекламы
    └── renderer/
        ├── index.html           # Разметка интерфейса, плеера и модального окна обновлений
        ├── styles.css           # OLED Black дизайн-система
        ├── app.js               # Логика каталога, плеера, марафона и автообновлений
        └── gpuEngine.js         # Движок WebGPU Anime4K апскейла
```

---

## 📄 Лицензия

Проект распространяется под лицензией [**MIT License**](LICENSE).  
Видеоматериалы и метаданные предоставляются сторонними публичными источниками и балансерами (`yummyani.me` / `yani.tv`) исключительно для ознакомительного персонального просмотра.
