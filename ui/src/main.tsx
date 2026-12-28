import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { clearStartupOverlay } from './boot/init'
import { LocaleProvider } from './components/shell/locale-provider'
import { FALLBACK_LOCALE, loadCatalog, readStoredLocale } from './lib/i18n'
import { readSplashEnabled } from './lib/splash-setting'
import { NotificationWindow } from './components/notifications/notification-window'
import { isSpringFestivalActive } from './lib/spring-festival'

async function bootstrap() {
  if (isSpringFestivalActive()) {
    document.documentElement.dataset.festival = "true"
  }

  const notifyId = new URLSearchParams(window.location.search).get("notify")
  if (notifyId) {
    createRoot(document.getElementById("root")!).render(<NotificationWindow id={notifyId} />)
    return
  }
  const splashEnabled = readSplashEnabled()
  if (splashEnabled) {
    // 启动动画（自运行 IIFE）先接管首屏；加载失败也要继续渲染主界面
    try {
      await import('./boot/dsh-splash.js')
    } catch (err) {
      console.warn('[boot] splash module failed to load, continuing to main UI', err)
      clearStartupOverlay()
    }
  } else {
    // 设置里关掉了「启动器启动动画」：不导入 splash，直接出主界面
    clearStartupOverlay()
    // 没有 dsh-startup:done 事件，App 不能一直等它
    ;(window as unknown as Record<string, unknown>).__EVEJS_SPLASH_SKIPPED__ = true
  }

  let locale = readStoredLocale()
  try {
    await loadCatalog(locale)
  } catch {
    // 本地 chunk 损坏时退回英文；英文也读不到就回中文源语言，至少不白屏。
    locale = FALLBACK_LOCALE
    try {
      await loadCatalog(locale)
    } catch {
      locale = "zh"
    }
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {/* 语言提供者放在最外层：App 自己的 hooks（环境自检等）也要能取到当前语言 */}
      <LocaleProvider initialLocale={locale}>
        <App />
      </LocaleProvider>
    </StrictMode>,
  )
}

void bootstrap()
