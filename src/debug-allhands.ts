import { chromium } from 'playwright'

const STEALTH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=ChromeWhatsNewUI',
  '--disable-web-security',
  '--window-size=1920,1080',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
]

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: STEALTH_ARGS,
  })

  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
  })

  await context.addInitScript(() => {
    delete (navigator as Record<string, unknown>).webdriver
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] as unknown as PluginArray })
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] })
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' })
  })

  const page = await context.newPage()

  page.on('response', async (response) => {
    const url = response.url()
    if (url.includes('/api/') && response.status() === 200) {
      try {
        const body = await response.text()
        console.log(`\n=== ${response.request().method()} ${url} ===`)
        console.log(body.slice(0, 2000))
      } catch {}
    }
  })

  page.on('request', request => {
    const url = request.url()
    if (url.includes('/api/') || url.includes('/config') || url.includes('/settings')) {
      console.log(`\n>> ${request.method()} ${url}`)
      console.log('Headers:', JSON.stringify(request.headers(), null, 2))
    }
  })

  console.log('Navigating to all-hands.dev settings...')
  await page.goto('https://app.all-hands.dev/settings', {
    waitUntil: 'networkidle',
    timeout: 30000,
  }).catch(e => console.error('Navigation error:', e.message))

  await page.waitForTimeout(3000)

  console.log('\n\n=== PAGE CONTENT ===')
  const text = await page.evaluate(() => document.body?.innerText?.slice(0, 5000) || 'no content')
  console.log(text)

  console.log('\n\n=== COOKIES ===')
  const cookies = await context.cookies()
  console.log(JSON.stringify(cookies.map(c => ({ name: c.name, domain: c.domain })), null, 2))

  await browser.close()
}

main().catch(console.error)
