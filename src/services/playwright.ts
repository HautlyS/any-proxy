import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { config } from '../config.ts'

let browser: Browser | null = null
let context: BrowserContext | null = null

const STEALTH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=ChromeWhatsNewUI',
  '--disable-web-security',
  '--disable-features=IsolateOrigins,site-per-process',
  '--disable-site-isolation-trials',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
  '--disable-popup-blocking',
  '--window-size=1920,1080',
]

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export async function getBrowser(): Promise<Browser> {
  if (!browser?.isConnected()) {
    browser = await chromium.launch({
      headless: config.playwright.headless,
      args: STEALTH_ARGS,
    })
  }
  return browser
}

export async function getContext(): Promise<BrowserContext> {
  if (!context?.browser()?.isConnected()) {
    const br = await getBrowser()
    context = await br.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      permissions: ['clipboard-read', 'clipboard-write'],
    })

    await context.addInitScript(() => {
      delete (navigator as Record<string, unknown>).webdriver
      Object.defineProperty(navigator, 'plugins', {
        get: () => [1, 2, 3, 4, 5] as unknown as PluginArray,
      })
      Object.defineProperty(navigator, 'languages', {
        get: () => ['en-US', 'en'],
      })
      Object.defineProperty(navigator, 'platform', {
        get: () => 'Win32',
      })
      Object.defineProperty(navigator, 'hardwareConcurrency', {
        get: () => 8,
      })
      Object.defineProperty(navigator, 'deviceMemory', {
        get: () => 8,
      })
      Object.defineProperty(navigator, 'maxTouchPoints', {
        get: () => 1,
      })
    })
  }
  return context
}

export async function newPage(): Promise<Page> {
  const ctx = await getContext()
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 1920, height: 1080 })
  return page
}

export async function stealthPage(): Promise<Page> {
  const page = await newPage()

  await page.addInitScript(() => {
    const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions)
    window.navigator.permissions.query = (desc: PermissionDescriptor) => {
      if (desc.name === 'notifications' || desc.name === 'clipboard-read' || desc.name === 'clipboard-write') {
        return Promise.resolve({ state: 'granted', onchange: null } as PermissionStatus)
      }
      return originalQuery(desc)
    }
  })

  return page
}

export async function closeBrowser() {
  if (context) await context.close().catch(() => {})
  if (browser) await browser.close().catch(() => {})
  browser = null
  context = null
}
