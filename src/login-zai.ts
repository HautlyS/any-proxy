import { chromium } from 'playwright'

async function main() {
  console.log('Opening Z.ai login page...')
  const browser = await chromium.launch({ headless: false })
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto('https://chat.z.ai/auth', { waitUntil: 'networkidle' })
  console.log('Please log in to Z.ai in the browser window.')
  console.log('After logging in, press Ctrl+C to save the session.')

  await page.waitForURL('https://chat.z.ai/', { timeout: 0 }).catch(() => {})
  console.log('Login detected! Session saved.')
  await context.storageState({ path: './zai_profile' })
  await browser.close()
}

main().catch(console.error)
