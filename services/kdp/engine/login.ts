import { KDP_ROYALTIES_PAGE, KDP_SIGNIN_PAGE } from './config.ts'
import { saveSessionState, sessionExists } from './session.ts'
import { launchKdpBrowser } from './browser.ts'
import { beginKdpOtpChallenge } from '../otpBroker.js'

let loginInProgress = false
let loginError: string | null = null
let loginPromise: Promise<void> | null = null

export function getLoginState(): { loginInProgress: boolean; loginError: string | null } {
  return { loginInProgress, loginError }
}

function firstVisible(page, selectors: string[]) {
  return (async () => {
    for (const selector of selectors) {
      const locator = page.locator(selector).first()
      try {
        if (await locator.isVisible()) return locator
      } catch { /* A selector may not exist in the current Amazon sign-in step. */ }
    }
    return null
  })()
}

async function clickFirst(page, selectors: string[]): Promise<boolean> {
  const button = await firstVisible(page, selectors)
  if (!button) return false
  await button.click()
  return true
}

const EMAIL_SELECTORS = ['#ap_email', 'input[name="email"]', 'input[type="email"]']
const PASSWORD_SELECTORS = ['#ap_password', 'input[name="password"]', 'input[type="password"]']
const OTP_SELECTORS = [
  '#auth-mfa-otpcode',
  'input[name="otpCode"]',
  'input[autocomplete="one-time-code"]',
  'input[name="code"]',
  'input[id*="otp"]',
]

async function visibleOtpInput(page) {
  return firstVisible(page, OTP_SELECTORS)
}

function isKdpReportsDashboardUrl(value: string): boolean {
  try {
    const url = new URL(value)
    const pathSegments = url.pathname.toLowerCase().split('/').filter(Boolean)
    return url.protocol === 'https:'
      && url.hostname === 'kdpreports.amazon.com'
      && pathSegments[0] === 'reports'
      && !pathSegments.includes('signin')
  } catch {
    return false
  }
}

function isKdpBookshelfUrl(value: string): boolean {
  try {
    const url = new URL(value)
    const pathSegments = url.pathname.toLowerCase().split('/').filter(Boolean)
    return url.protocol === 'https:'
      && url.hostname === 'kdp.amazon.com'
      && pathSegments.includes('bookshelf')
  } catch {
    return false
  }
}

async function waitForOtpInput(page, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const input = await visibleOtpInput(page)
    if (input) return input
    if (isKdpReportsDashboardUrl(page.url()) || isKdpBookshelfUrl(page.url())) return null
    await stopForKnownFailure(page, 'password')
    await page.waitForTimeout(500)
  }
  return null
}

async function isAuthenticated(page): Promise<boolean> {
  if (!isKdpReportsDashboardUrl(page.url())) return false
  const html = await page.content().catch(() => '')
  return html.includes('csrftoken') || html.includes('customerAccountInfoModel')
}

type SignInStage = 'navigation' | 'email' | 'password' | 'otp_delivery' | 'otp_submit' | 'verification' | 'session_save'

const STAGE_FAILURE: Record<SignInStage, string> = {
  navigation: 'Could not open Amazon sign-in; check browser and provider availability.',
  email: 'Amazon did not show the password or verification form after the email step.',
  password: 'Amazon did not reach OTP verification or a signed-in page after password submission.',
  otp_delivery: 'No accepted Amazon SMS arrived in the active challenge. Check the authorized TextBee delivery status.',
  otp_submit: 'The browser could not submit the Amazon verification form.',
  verification: 'Could not verify access to the signed-in KDP reports dashboard.',
  session_save: 'Could not save the verified KDP session in private local storage.',
}

export function classifyKdpLoginPage(text: string, stage: SignInStage, otpVisible = false): string | null {
  if (/enter the characters|robot check|solve (?:this |the )?captcha|sorry, we just need to make sure/i.test(text)) {
    return 'Amazon requires a robot check. Complete it in an authorized Amazon session before retrying.'
  }
  if (/suspicious activity|security check required|approve (?:the|this) (?:notification|sign.in)|passkey required/i.test(text) ||
      (!otpVisible && /verify your identity|confirm your account/i.test(text))) {
    return 'Amazon requires an identity or security verification this flow does not support. Check the account directly in Amazon before retrying.'
  }
  if (/something went wrong|temporarily unavailable|service unavailable|too many (?:requests|attempts)/i.test(text)) {
    return 'Amazon sign-in is unavailable or rate limited. Wait and check provider status before retrying.'
  }
  if (/incorrect.*password|wrong.*password|password.*incorrect|email.*not found|account.*does not exist/i.test(text)) {
    return 'Amazon rejected the sign-in details. Check the configured KDP credentials.'
  }
  if ((stage === 'otp_submit' || stage === 'verification') &&
      /(?:code|otp).{0,30}(?:incorrect|invalid|expired)|(?:incorrect|invalid|expired).{0,30}(?:code|otp)/i.test(text)) {
    return 'Amazon rejected the verification code as invalid or expired. No second code was submitted.'
  }
  return null
}

async function knownSignInFailure(page, stage: SignInStage): Promise<string | null> {
  if (isKdpReportsDashboardUrl(page.url()) || isKdpBookshelfUrl(page.url())) return null
  // Read only enough visible text to classify the step; never return, persist
  // or log provider markup, user inputs, URLs, titles, or browser call logs.
  if (await firstVisible(page, ['#auth-captcha-image', '#captchacharacters', 'input[name="guess"]'])) {
    return 'Amazon requires a robot check. Complete it in an authorized Amazon session before retrying.'
  }
  const text = await page.locator('body').evaluate((body) => body.innerText.slice(0, 12_000), undefined, { timeout: 1_000 }).catch(() => '')
  return classifyKdpLoginPage(text, stage, Boolean(await visibleOtpInput(page)))
}

class KdpLoginFailure extends Error {
  constructor(stage: SignInStage, message = STAGE_FAILURE[stage]) {
    super(`KDP login (${stage}): ${message}`)
    this.name = 'KdpLoginFailure'
  }
}

async function stopForKnownFailure(page, stage: SignInStage): Promise<void> {
  const message = await knownSignInFailure(page, stage)
  if (message) throw new KdpLoginFailure(stage, message)
}

async function runAutomatedLogin(): Promise<void> {
  const username = String(process.env.KDP_USERNAME || '').trim()
  const password = String(process.env.KDP_PASSWORD || '')
  if (!username || !password) throw new Error('KDP_USERNAME and KDP_PASSWORD must be configured in Koyeb secrets.')

  let stage: SignInStage = 'navigation'
  let browser
  let otpChallenge = null
  const startOtpChallenge = () => {
    if (otpChallenge) return
    // Start listening before either credential submission so an immediate
    // TextBee delivery cannot be discarded while the next form loads.
    otpChallenge = beginKdpOtpChallenge()
    void otpChallenge.promise.catch(() => {})
  }

  try {
    browser = await launchKdpBrowser(true)
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    const page = await context.newPage()
    await page.goto(KDP_SIGNIN_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 })

    if (!(await isAuthenticated(page))) {
      stage = 'email'
      await stopForKnownFailure(page, stage)
      const emailInput = await firstVisible(page, EMAIL_SELECTORS)
      if (emailInput) {
        await emailInput.fill(username)
        startOtpChallenge()
        if (!(await clickFirst(page, ['#continue', 'input#continue', 'button[type="submit"]']))) {
          await emailInput.press('Enter')
        }
      }

      let passwordInput = null
      let otpInput = null
      const stepDeadline = Date.now() + 30_000
      while (Date.now() < stepDeadline) {
        await stopForKnownFailure(page, stage)
        passwordInput = await firstVisible(page, PASSWORD_SELECTORS)
        if (passwordInput) break
        otpInput = await visibleOtpInput(page)
        if (otpInput || await isAuthenticated(page) || isKdpBookshelfUrl(page.url())) break
        await page.waitForTimeout(250)
      }

      if (passwordInput) {
        stage = 'password'
        await passwordInput.fill(password)
        startOtpChallenge()
        if (!(await clickFirst(page, ['#signInSubmit', 'input#signInSubmit', 'button[type="submit"]']))) {
          await passwordInput.press('Enter')
        }
        otpInput = await waitForOtpInput(page)
      } else if (!otpInput && !(await isAuthenticated(page)) && !isKdpBookshelfUrl(page.url())) {
        throw new KdpLoginFailure(stage)
      }

      await stopForKnownFailure(page, stage)
      if (otpInput) {
        startOtpChallenge()
        let code = ''
        try {
          stage = 'otp_delivery'
          code = await otpChallenge.promise
          stage = 'otp_submit'
          await stopForKnownFailure(page, stage)
          await otpInput.fill(code)
          code = ''
          if (!(await clickFirst(page, ['#auth-signin-button', 'input#auth-signin-button', 'button[type="submit"]']))) {
            await otpInput.press('Enter')
          }
        } finally {
          code = ''
          otpChallenge.cancel('Amazon sign-in finished before the OTP was consumed.')
        }
      }

      stage = 'verification'
      const deadline = Date.now() + 60_000
      let authenticated = await isAuthenticated(page)
      while (Date.now() < deadline && !authenticated && !isKdpBookshelfUrl(page.url())) {
        await page.waitForTimeout(750)
        authenticated = await isAuthenticated(page)
        if (!authenticated && !isKdpBookshelfUrl(page.url())) await stopForKnownFailure(page, stage)
      }
      if (isKdpBookshelfUrl(page.url())) {
        await page.goto(KDP_ROYALTIES_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        authenticated = await isAuthenticated(page)
      }
      if (!authenticated) {
        if (await visibleOtpInput(page)) {
          throw new KdpLoginFailure(stage, 'Amazon still requires verification after the bounded wait. No second code was submitted.')
        }
        throw new KdpLoginFailure(stage, otpInput ? STAGE_FAILURE.verification : STAGE_FAILURE.password)
      }
      otpChallenge?.cancel('Amazon sign-in completed without consuming an OTP.')
    }

    stage = 'session_save'
    await saveSessionState(await context.storageState())
  } catch (error) {
    if (error instanceof KdpLoginFailure) throw error
    // Playwright errors can embed form arguments, URLs and call logs.
    throw new KdpLoginFailure(stage)
  } finally {
    otpChallenge?.cancel('Amazon sign-in ended before the OTP was consumed.')
    await browser?.close().catch(() => {})
  }
}

export async function ensureKdpLogin(): Promise<void> {
  if (await sessionExists()) return
  if (loginPromise) return loginPromise

  loginInProgress = true
  loginError = null
  loginPromise = runAutomatedLogin()
    .catch((error) => {
      loginError = error instanceof Error ? error.message : 'Unexpected error during Amazon sign-in.'
      throw error
    })
    .finally(() => {
      loginInProgress = false
      loginPromise = null
    })
  return loginPromise
}

export async function startInteractiveLogin(): Promise<void> {
  return ensureKdpLogin()
}
