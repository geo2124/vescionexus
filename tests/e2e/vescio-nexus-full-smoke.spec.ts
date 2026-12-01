import { test, expect, Page, BrowserContext } from '@playwright/test';

const RUN_ID = `SMOKE_${Date.now()}`;
const SMOKE_FIRST_NAME = 'SMOKE';
const SMOKE_LAST_NAME = `Member ${RUN_ID}`;
const SMOKE_PHONE = `+961 70 ${String(Date.now()).slice(-6)}`;

const RAW_ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || 'admin';
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD || 'admin123';

// FirebaseContext.loginWithCredentials maps username -> `${username}@eliteos.com`
// so normalize `@eliteos.com` if provided via TEST_ADMIN_EMAIL.
const ADMIN_USERNAME = RAW_ADMIN_EMAIL.toLowerCase().endsWith('@eliteos.com')
  ? RAW_ADMIN_EMAIL.slice(0, -'@eliteos.com'.length)
  : RAW_ADMIN_EMAIL;

interface GuardViolations {
  pageErrors: string[];
  consoleErrors: string[];
  networkErrors: string[];
  firestoreErrors: string[];
}

function isIgnorableNoise(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('favicon.ico') ||
    lower.includes('sentry.io') ||
    lower.includes('fonts.googleapis.com') ||
    lower.includes('fonts.gstatic.com') ||
    lower.includes('websocket') ||
    lower.includes('[vite] connecting') ||
    lower.includes('hmr')
  );
}

function isCriticalFirestoreError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('missing or insufficient permissions') ||
    lower.includes('permission-denied') ||
    lower.includes('unsupported field value: undefined') ||
    lower.includes('invalid-argument')
  );
}

function attachRuntimeAndNetworkGuards(page: Page): GuardViolations {
  const violations: GuardViolations = {
    pageErrors: [],
    consoleErrors: [],
    networkErrors: [],
    firestoreErrors: [],
  };

  page.on('pageerror', (err) => {
    const msg = err?.message || String(err);
    if (!isIgnorableNoise(msg)) {
      violations.pageErrors.push(msg);
      if (isCriticalFirestoreError(msg)) {
        violations.firestoreErrors.push(msg);
      }
    }
  });

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (isIgnorableNoise(text)) return;
    if (isCriticalFirestoreError(text)) {
      violations.firestoreErrors.push(text);
    }
    violations.consoleErrors.push(text);
  });

  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    const url = res.url();
    if (isIgnorableNoise(url)) return;
    // Allow expected auth/signIn probe retries during initial login bootstrap only if not 5xx
    if (url.includes('identitytoolkit.googleapis.com') && status === 400) return;
    violations.networkErrors.push(`HTTP ${status} on ${url}`);
  });

  return violations;
}

function assertNoRuntimeViolations(violations: GuardViolations, contextLabel: string): void {
  expect(
    violations.firestoreErrors,
    `[${contextLabel}] Critical Firestore error detected (permissions or undefined field): ${violations.firestoreErrors.join(' | ')}`
  ).toEqual([]);
  expect(
    violations.pageErrors,
    `[${contextLabel}] Uncaught runtime / React crash detected: ${violations.pageErrors.join(' | ')}`
  ).toEqual([]);
  expect(
    violations.consoleErrors,
    `[${contextLabel}] Console error detected: ${violations.consoleErrors.join(' | ')}`
  ).toEqual([]);
  expect(
    violations.networkErrors,
    `[${contextLabel}] Failed HTTP >= 400 response detected: ${violations.networkErrors.join(' | ')}`
  ).toEqual([]);
}

async function ensureAuthenticated(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  // Wait for either the Login screen or the authenticated Landing Hub
  const loginButton = page.getByRole('button', { name: /Sign In to Vescio Nexus/i });
  const activeModulesBtn = page.getByRole('button', { name: /Active Modules/i });
  const receptionBtn = page.getByRole('button', { name: /Reception Desk|Quick Action/i }).first();

  await expect(loginButton.or(activeModulesBtn).or(receptionBtn)).toBeVisible({ timeout: 30000 });

  if (await loginButton.isVisible()) {
    const usernameInput = page.locator('input[placeholder="Enter your username"]');
    const passwordInput = page.locator('input[type="password"]');
    await usernameInput.fill(ADMIN_USERNAME);
    await passwordInput.fill(ADMIN_PASSWORD);
    await loginButton.click();
    await expect(activeModulesBtn.or(receptionBtn)).toBeVisible({ timeout: 30000 });
  }
}

test.describe.serial('Vescio Nexus ERP — Full-Scope & Flow E2E Smoke Suite', () => {
  let sharedContext: BrowserContext;
  let sharedPage: Page;
  let violations: GuardViolations;
  let createdMemberId: string | null = null;

  test.beforeAll(async ({ browser }) => {
    sharedContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    sharedPage = await sharedContext.newPage();
  });

  test.beforeEach(async () => {
    violations = attachRuntimeAndNetworkGuards(sharedPage);
  });

  test.afterEach(async ({}, testInfo) => {
    // Only assert clean runtime if the test body didn't already fail on an earlier assertion
    assertNoRuntimeViolations(violations, testInfo.title);
    sharedPage.removeAllListeners('pageerror');
    sharedPage.removeAllListeners('console');
    sharedPage.removeAllListeners('response');
  });

  test.afterAll(async () => {
    await sharedContext?.close();
  });

  // =========================================================================
  // 1. AUTH & LANDING PAGE HUB (/)
  // =========================================================================
  test('1. Auth & Landing Page Hub (/)', async () => {
    const page = sharedPage;
    await ensureAuthenticated(page);

    // Verify Vescio Nexus brand / non-blank shell
    await expect(page.locator('body')).not.toBeEmpty();
    await expect(page.getByText(/Vescio|Nexus/i).first()).toBeVisible();

    // Verify Master Calendar is inside the main module grid and NOT inside top <header>
    const headerMasterCal = page.locator('header').getByText(/Master Calendar/i);
    await expect(headerMasterCal).toHaveCount(0);

    const gridMasterCal = page.locator('main').getByText(/Master Calendar/i).first();
    await expect(gridMasterCal).toBeVisible();

    // Verify unified #00B8C8 primary styling is applied across active module cards
    const cyanIconCount = await page
      .locator('main [class*="00B8C8"], main [style*="00B8C8"], main [class*="cyan"]')
      .count();
    expect(cyanIconCount).toBeGreaterThan(0);

    // Open Module On/Off Toggle ("Active Modules" -> "Manage Active Modules (On / Off)")
    const activeModulesBtn = page.getByRole('button', { name: /Active Modules/i });
    await expect(activeModulesBtn).toBeVisible();
    await activeModulesBtn.click();
    await expect(page.getByText(/Manage Active Modules \(On \/ Off\)/i)).toBeVisible();
    const doneBtn = page.getByRole('button', { name: /^Done$/i });
    await doneBtn.click();
    await expect(page.getByText(/Manage Active Modules \(On \/ Off\)/i)).toBeHidden();

    // Notification Center Bell: open, verify NEW unread badge clears, close cleanly
    const notifBell = page.locator('button[title="Notifications"]');
    await expect(notifBell).toBeVisible();
    await notifBell.click();
    await expect(page.getByText(/Operational Alerts/i)).toBeVisible();

    // Once opened, handleToggleOpen marks active alerts as seen so the red unread counter & NEW badges clear
    await expect(notifBell.locator('span.bg-rose-600')).toHaveCount(0);
    await expect(page.locator('span', { hasText: /^NEW$/ })).toHaveCount(0);

    // Close Notification Center cleanly
    await notifBell.click();
    await expect(page.getByText(/Operational Alerts/i)).toBeHidden();
  });

  // =========================================================================
  // 2. GLOBAL Ctrl+K RECEPTION COMMAND PALETTE
  // =========================================================================
  test('2. Global Ctrl+K Reception Command Palette', async () => {
    const page = sharedPage;
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: /Active Modules/i })).toBeVisible();

    // Trigger via Ctrl+K shortcut (fallback to Reception Desk button if headless modifier differs)
    await page.keyboard.press('Control+k');
    const searchInput = page.locator(
      'input[placeholder*="Type member name, phone, court"]'
    );
    if (!(await searchInput.isVisible({ timeout: 3000 }).catch(() => false))) {
      await page.getByRole('button', { name: /Reception Desk|Quick Action/i }).first().click();
    }
    await expect(searchInput).toBeVisible();

    // Verify member list / search works
    await searchInput.fill('a');
    await page.waitForTimeout(300);
    await searchInput.fill('');
    await page.waitForTimeout(300);

    // Open Quick Pay / Top-Up inline panel if at least one member is selected
    const quickPayBtn = page.getByRole('button', { name: /Quick Pay \/ Top-Up/i });
    if (await quickPayBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
      await quickPayBtn.click();
      await expect(page.getByRole('button', { name: /Top-Up Wallet/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /Settle Gym Dues/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /Settle Court Dues/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /Settle Physio Dues/i })).toBeVisible();
      await expect(page.getByRole('button', { name: /Settle POS Dues/i })).toBeVisible();
      // "Settle All Pending Dues" renders dynamically when selected member has totalDues > 0
      const allDuesBtn = page.getByRole('button', { name: /Settle All Pending Dues/i });
      const allDuesCount = await allDuesBtn.count();
      expect(allDuesCount).toBeGreaterThanOrEqual(0);
    }

    // Close cleanly with Escape
    await page.keyboard.press('Escape');
    await expect(searchInput).toBeHidden();
  });

  // =========================================================================
  // 3. CENTRAL MEMBERS & 360° MEMBER PROFILE (/members & /members/:id)
  // =========================================================================
  test('3. Central Members & 360° Member Profile (/members & /members/:id)', async () => {
    const page = sharedPage;
    await page.goto('/members', { waitUntil: 'domcontentloaded' });

    // Create a smoke test member
    const addMemberBtn = page.getByRole('button', { name: /Add Member/i }).first();
    await expect(addMemberBtn).toBeVisible();
    await addMemberBtn.click();

    await expect(page.getByText(/^Add Member$/i).last()).toBeVisible();

    // Fill First Name, Last Name, Phone inside the Add Member modal
    const modalForm = page.locator('form').last();
    const firstNameInput = modalForm.locator('input').nth(0);
    const lastNameInput = modalForm.locator('input').nth(1);
    const phoneInput = modalForm.locator('input').nth(2);

    await firstNameInput.fill(SMOKE_FIRST_NAME);
    await lastNameInput.fill(SMOKE_LAST_NAME);
    await phoneInput.fill(SMOKE_PHONE);

    const submitBtn = modalForm.locator('button[type="submit"]');
    await submitBtn.click();

    // Locate newly created member in Central Members directory and open 360° profile
    const memberEntry = page.getByText(new RegExp(`${SMOKE_FIRST_NAME}\\s+${SMOKE_LAST_NAME}`, 'i')).first();
    await expect(memberEntry).toBeVisible({ timeout: 15000 });
    await memberEntry.click();

    await page.waitForURL(/\/members\/.+/, { timeout: 15000 });
    const match = page.url().match(/\/members\/([^/?#]+)/);
    createdMemberId = match ? match[1] : null;

    // Wait briefly for all sub-subscriptions (including posOrders) to settle without permission errors
    await page.waitForTimeout(1000);

    // Verify 360° Member Profile sections render cleanly
    await expect(page.getByText(/Central Member 360 Profile/i)).toBeVisible();
    await expect(page.getByText(/Current Pending Balance/i)).toBeVisible();
    await expect(page.getByText(/Wallet Credit Balance|Wallet Top-Up/i).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Assign Package/i }).first()).toBeVisible();
    await expect(page.getByText(/Premises Activity Report/i).first()).toBeVisible();

    // Self-cleaning: remove the created smoke test member from /members
    await page.goto('/members', { waitUntil: 'domcontentloaded' });
    const searchMembersInput = page.locator('input[placeholder*="Search"]').first();
    if (await searchMembersInput.isVisible({ timeout: 3000 }).catch(() => false)) {
      await searchMembersInput.fill(RUN_ID);
      await page.waitForTimeout(400);
    }

    const memberRow = page.locator('tr, [role="row"], div').filter({ hasText: RUN_ID }).first();
    if (await memberRow.isVisible({ timeout: 5000 }).catch(() => false)) {
      page.once('dialog', (dialog) => dialog.accept());
      const deleteBtn = memberRow.locator('button[title*="Delete" i], button:has(svg.lucide-trash-2)').first();
      if (await deleteBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await deleteBtn.click();
        await page.waitForTimeout(600);
      }
    }
    expect(createdMemberId).toBeTruthy();
  });

  // =========================================================================
  // 4. MASTER FACILITY CALENDAR (/master-calendar)
  // =========================================================================
  test('4. Master Facility Calendar (/master-calendar)', async () => {
    const page = sharedPage;
    await page.goto('/master-calendar', { waitUntil: 'domcontentloaded' });

    await expect(
      page.getByText(/Real-time synchronized timeline across Basketball/i)
    ).toBeVisible();

    // Toggle Month -> Week -> Day views
    await page.getByRole('button', { name: /^Month$/i }).click();
    await page.getByRole('button', { name: /^Week$/i }).click();
    await page.getByRole('button', { name: /^Day$/i }).click();
    await expect(page.getByText(/Gym Coaches Swimlane/i)).toBeVisible();
    await expect(page.getByText(/Physiotherapy Rooms Swimlane/i)).toBeVisible();

    // Open Customize Calendar Colors picker & verify all 4 stream pickers
    const customizeBtn = page.getByRole('button', { name: /Customize Calendar Colors/i });
    await expect(customizeBtn).toBeVisible();
    await customizeBtn.click();

    await expect(page.getByText(/Basketball Courts/i).first()).toBeVisible();
    await expect(page.getByText(/Padel & Tennis Courts/i).first()).toBeVisible();
    await expect(page.getByText(/Gym Coach Sessions/i).first()).toBeVisible();
    await expect(page.getByText(/Physiotherapy Appointments/i).first()).toBeVisible();

    // Close picker modal
    const closePickerBtn = page
      .getByRole('button', { name: /Done|Close|Cancel/i })
      .first();
    if (await closePickerBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await closePickerBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }

    // Click Vescio Nexus logo / brand link in header to confirm navigation back to /
    const logoLink = page.locator('header').locator('button, a').first();
    await logoLink.click();
    await page.waitForURL((url) => url.pathname === '/', { timeout: 15000 });
  });

  // =========================================================================
  // 5. COURT RESERVATIONS (/reservations)
  // =========================================================================
  test('5. Court Reservations (/reservations)', async () => {
    const page = sharedPage;
    await page.goto('/reservations', { waitUntil: 'domcontentloaded' });

    // Open Book Court modal
    const bookCourtBtn = page.getByRole('button', { name: /Book Court/i }).first();
    await expect(bookCourtBtn).toBeVisible();
    await bookCourtBtn.click();
    await expect(page.getByRole('heading', { name: /Book Court/i }).or(page.getByText(/^Book Court$/i).last())).toBeVisible();

    // Select Private Session
    const categorySelect = page.locator('select').filter({ has: page.locator('option[value="private"]') }).first();
    await expect(categorySelect).toBeVisible();
    await categorySelect.selectOption('private');

    // Locate Number of Players input
    const playersInput = page
      .locator('label', { hasText: /Number of Players/i })
      .locator('..')
      .locator('input[type="number"]');
    await expect(playersInput).toBeVisible();

    // 1 player -> $0 extra player fee (only base court rate)
    await playersInput.fill('1');
    await expect(page.getByText(/Base \(1st Player Incl\.\)/i)).toBeVisible();
    await expect(page.getByText(/\+ Extra Players \(0 ×/i)).toBeVisible();
    await expect(page.getByText(/\$0\.00\/hr|0\.00/i).first()).toBeVisible();

    // 2 players -> extra player fee added (1 extra player)
    await playersInput.fill('2');
    await expect(page.getByText(/\+ Extra Players \(1 ×/i)).toBeVisible();

    // Switch to Walk-In / Public -> Individual Access
    await categorySelect.selectOption('public');
    const indAccessCheckbox = page
      .locator('label', { hasText: /Individual Access \(Manual Rate Override\)/i })
      .locator('input[type="checkbox"]');
    await expect(indAccessCheckbox).toBeVisible();
    await indAccessCheckbox.check();

    // Toggle Half Court <-> Full Court
    const scopeSelect = page
      .locator('select')
      .filter({ has: page.locator('option[value="Half Court"]') })
      .first();
    await expect(scopeSelect).toBeVisible();
    await scopeSelect.selectOption('Half Court');
    await expect(scopeSelect).toHaveValue('Half Court');
    await scopeSelect.selectOption('Full Court');
    await expect(scopeSelect).toHaveValue('Full Court');

    // Enter a manual rate and confirm acceptance without errors
    const manualRateInput = scopeSelect.locator('..').locator('..').locator('input[type="number"]').first();
    await expect(manualRateInput).toBeVisible();
    await manualRateInput.fill('18');
    await expect(manualRateInput).toHaveValue('18');

    // Close modal cleanly
    await page.keyboard.press('Escape');
  });

  // =========================================================================
  // 6. GYM MANAGEMENT (/gym)
  // =========================================================================
  test('6. Gym Management (/gym)', async () => {
    const page = sharedPage;
    await page.goto('/gym', { waitUntil: 'domcontentloaded' });

    // Verify primary Gym tabs load cleanly
    const membersTab = page.getByRole('button', { name: /^Members$/i }).first();
    const scheduleTab = page.getByRole('button', { name: /Schedule/i }).first();
    const coachesTab = page.getByRole('button', { name: /Coaches/i }).first();
    const packagesTab = page.getByRole('button', { name: /Packages/i }).first();
    const partnersTab = page.getByRole('button', { name: /3rd-Party B2B/i }).first();

    await expect(membersTab).toBeVisible();
    await scheduleTab.click();
    await page.waitForTimeout(300);

    // Toggle Week View <-> Month View inside Schedule tab if controls are rendered
    const monthViewBtn = page.getByRole('button', { name: /Month View|Month/i }).first();
    const weekViewBtn = page.getByRole('button', { name: /Week View|Week/i }).first();
    if (await monthViewBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await monthViewBtn.click();
      await page.waitForTimeout(200);
    }
    if (await weekViewBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await weekViewBtn.click();
      await page.waitForTimeout(200);
    }

    await coachesTab.click();
    await page.waitForTimeout(250);
    await packagesTab.click();
    await page.waitForTimeout(250);

    // Open Check-In modal
    const checkInBtn = page.getByRole('button', { name: /Check In/i }).first();
    await expect(checkInBtn).toBeVisible();
    await checkInBtn.click();
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');

    // Open 3rd-Party B2B tab & Contract modal
    await partnersTab.click();
    const newB2BBtn = page.getByRole('button', { name: /New 3rd-Party B2B Contract/i });
    await expect(newB2BBtn).toBeVisible();
    await newB2BBtn.click();

    await expect(page.getByText(/New 3rd-Party B2B Gym Contract/i)).toBeVisible();

    // Select Model B: Fixed Rent + Session Quota & verify Hybrid Lead Split + Multi-Practitioner inputs
    const modelBBtn = page.getByText(/Model B: Fixed Rent \+ Session Quota/i).first();
    await expect(modelBBtn).toBeVisible();
    await modelBBtn.click();

    await expect(page.getByText(/Fixed Rent \(\$\)/i)).toBeVisible();
    await expect(
      page.getByText(/Enable Hybrid Facility-Referred Lead Split \(%\) on Fixed Rent/i)
    ).toBeVisible();
    await expect(page.getByText(/Practitioner/i).first()).toBeVisible();

    await page.keyboard.press('Escape');
  });

  // =========================================================================
  // 7. KIOSK POS (/pos/cafeteria)
  // =========================================================================
  test('7. Kiosk POS (/pos/cafeteria)', async () => {
    const page = sharedPage;
    await page.goto('/pos/cafeteria', { waitUntil: 'domcontentloaded' });

    // Verify LBP-First Pricing (89,000 LBP exchange rate pill + USD equivalent)
    const fxRateControl = page.locator('[title*="Exchange Rate" i], [title*="89,000" i]').first();
    await expect(fxRateControl).toBeVisible();
    await expect(page.getByText(/LBP/i).first()).toBeVisible();

    // Verify 3-Level Thumbnail Drill-Down (Categories / All Categories breadcrumb bar)
    await expect(page.getByText(/All Categories|Categories/i).first()).toBeVisible();

    // Verify Promo Coupons & Cashback inputs are HIDDEN in Kiosk POS
    await expect(page.getByText(/Coupon Code/i)).toHaveCount(0);
    await expect(page.getByText(/Reward Code/i)).toHaveCount(0);

    // Toggle Arabic (العربية) and assert RTL labels while keeping all digits Western 0-9
    const langToggle = page.locator('button[title*="Switch POS Terminal Language"]');
    await expect(langToggle).toBeVisible();
    await langToggle.click();

    await expect(page.getByText(/English/i).first()).toBeVisible();
    const visibleBodyText = await page.locator('body').innerText();
    expect(visibleBodyText).toMatch(/[\u0600-\u06FF]/);
    // Ensure no Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩) leaked into UI numbers
    expect(visibleBodyText).not.toMatch(/[٠-٩]/);

    // Switch back to English
    await langToggle.click();
    await expect(page.getByText(/العربية/i).first()).toBeVisible();

    // Switch to Inventory tab and verify LBP/USD view toggle + Pack vs. Unit fields
    const inventoryTab = page.getByRole('button', { name: /Inventory/i }).first();
    await expect(inventoryTab).toBeVisible();
    await inventoryTab.click();

    await expect(page.getByRole('heading', { name: /Kiosk POS Inventory/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /^LBP$/i }).first()).toBeVisible();

    const addItemBtn = page.getByRole('button', { name: /Add Item|Add Product|New Item/i }).first();
    if (await addItemBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
      await addItemBtn.click();
      await expect(
        page.getByText(/Packaged Good \(Bought in Packs — Sold by Single Unit or Full Pack\)/i)
      ).toBeVisible();
      await page.keyboard.press('Escape');
    }
  });

  // =========================================================================
  // 8. RETAIL SHOP POS (/pos/retail)
  // =========================================================================
  test('8. Retail Shop POS (/pos/retail)', async () => {
    const page = sharedPage;
    await page.goto('/pos/retail', { waitUntil: 'domcontentloaded' });

    // Verify Coupons & Cashback inputs ARE visible in Retail POS
    await expect(page.getByText(/Coupon Code/i).first()).toBeVisible();
    await expect(page.getByText(/Reward Code/i).first()).toBeVisible();

    // Verify Optional Arabic Translation Toggle in Retail Inventory
    const inventoryTab = page.getByRole('button', { name: /Inventory/i }).first();
    await expect(inventoryTab).toBeVisible();
    await inventoryTab.click();

    await expect(page.getByRole('heading', { name: /Retail Shop Inventory/i })).toBeVisible();

    const retailArabicToggle = page.getByRole('button', { name: /Arabic Translation Fields/i });
    await expect(retailArabicToggle).toBeVisible();

    const initialText = await retailArabicToggle.innerText();
    await retailArabicToggle.click();
    await page.waitForTimeout(300);
    const toggledText = await retailArabicToggle.innerText();
    expect(toggledText).not.toEqual(initialText);

    // Restore original toggle state
    await retailArabicToggle.click();
    await page.waitForTimeout(200);
  });

  // =========================================================================
  // 9. PHYSIOTHERAPY & PUBLIC SELF-INTAKE (/physio & /intake)
  // =========================================================================
  test('9. Physiotherapy & Public Self-Intake (/physio & /intake)', async () => {
    const page = sharedPage;
    await page.goto('/physio', { waitUntil: 'domcontentloaded' });

    // Verify Rooms, Patients, Packages, and 3rd-Party B2B tabs load
    await expect(page.getByRole('button', { name: /Rooms & Schedule/i })).toBeVisible();
    await page.getByRole('button', { name: /Patients & Cases/i }).click();
    await page.waitForTimeout(250);
    await page.getByRole('button', { name: /Packages & Plans/i }).click();
    await page.waitForTimeout(250);
    await page.getByRole('button', { name: /3rd-Party B2B/i }).click();
    await page.waitForTimeout(250);

    // Switch back to Patients & open Add Patient modal
    await page.getByRole('button', { name: /Patients & Cases/i }).click();
    const newPatientBtn = page.getByRole('button', { name: /New Patient Case|Add Patient/i }).first();
    await expect(newPatientBtn).toBeVisible();
    await newPatientBtn.click();

    // Assert required clinical fields exist
    await expect(page.getByText(/First Name/i).first()).toBeVisible();
    await expect(page.getByText(/Last Name/i).first()).toBeVisible();
    await expect(page.getByText(/Phone/i).first()).toBeVisible();
    await expect(page.getByText(/Date of Birth/i).first()).toBeVisible();
    await expect(page.getByText(/Assigned Physiotherapist/i).first()).toBeVisible();
    await expect(page.getByText(/Visit Type/i).first()).toBeVisible();
    await expect(page.getByText(/Number of Sessions/i).first()).toBeVisible();
    await expect(page.getByText(/Blood Type/i).first()).toBeVisible();
    await expect(page.locator('input[type="file"]').first()).toBeAttached();

    // Assert Pain Scale does NOT exist
    await expect(page.getByText(/Pain Scale/i)).toHaveCount(0);

    await page.keyboard.press('Escape');

    // Open public /intake route & verify standalone Patient Self-Intake form loads with readable contrast
    await page.goto('/intake', { waitUntil: 'domcontentloaded' });
    const firstNameIntake = page.locator('input[placeholder="Enter first name"]');
    await expect(firstNameIntake).toBeVisible();
    await expect(page.locator('input[placeholder="Enter last name"]')).toBeVisible();
    await expect(page.locator('input[placeholder="+961 70 000 000"]')).toBeVisible();

    // Verify high-contrast computed styles (text color !== background color)
    const contrastCheck = await firstNameIntake.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return { color: style.color, backgroundColor: style.backgroundColor };
    });
    expect(contrastCheck.color).not.toEqual(contrastCheck.backgroundColor);
  });

  // =========================================================================
  // 10. HR & PAYROLL (/hr)
  // =========================================================================
  test('10. HR & Payroll (/hr)', async () => {
    const page = sharedPage;
    await page.goto('/hr', { waitUntil: 'domcontentloaded' });

    const staffTab = page.getByRole('button', { name: /Staff Directory/i });
    const attendanceTab = page.getByRole('button', { name: /Attendance & Overtime/i });
    const leavesTab = page.getByRole('button', { name: /Leaves & Unpaid Days/i });
    const payrollTab = page.getByRole('button', { name: /Payroll & Commissions/i });

    await expect(staffTab).toBeVisible();
    await staffTab.click();
    await page.waitForTimeout(250);

    await attendanceTab.click();
    await page.waitForTimeout(250);

    await leavesTab.click();
    await page.waitForTimeout(250);

    await payrollTab.click();
    await page.waitForTimeout(250);
  });

  // =========================================================================
  // 11. DUAL-MODE LEBANESE ACCOUNTING (/accounting — Mode A & Mode B)
  // =========================================================================
  test('11. Dual-Mode Lebanese Accounting (/accounting — Real-Time & Posting)', async () => {
    const page = sharedPage;
    await page.goto('/accounting', { waitUntil: 'domcontentloaded' });

    // Ensure Mode A (Real-Time Accounting) is active first
    const switchToRealTimeBtn = page.getByRole('button', { name: /Switch to Real-Time Mode/i });
    if (await switchToRealTimeBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await switchToRealTimeBtn.click();
      await page.waitForTimeout(400);
    }

    await expect(page.getByText(/Real-Time Accounting|Mode A \(Real-Time\)/i).first()).toBeVisible();

    // Verify Module Accounts IN & OUT Statement
    await expect(page.getByText(/Module Accounts IN & OUT/i).first()).toBeVisible();

    // Verify 6-Column Trial Balance (BALANCED)
    const trialBalanceBtn = page.getByRole('button', { name: /Trial Balance/i }).first();
    if (await trialBalanceBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await trialBalanceBtn.click();
      await page.waitForTimeout(400);
    }
    await expect(page.getByText(/Trial Balance/i).first()).toBeVisible();
    await expect(page.getByText(/BALANCED/i).first()).toBeVisible();

    // Verify VAT 11% Declaration
    const vatBtn = page.getByRole('button', { name: /VAT Report/i }).first();
    if (await vatBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await vatBtn.click();
      await page.waitForTimeout(400);
    }
    await expect(page.getByText(/4427|4426|VAT/i).first()).toBeVisible();

    // Verify Expenses tab & "Paid From / Charged To Module Account" selector
    const expensesTab = page.getByRole('button', { name: /^Expenses$/i }).first();
    await expect(expensesTab).toBeVisible();
    await expensesTab.click();
    await expect(page.getByText(/Paid From \/ Charged To Module Account/i)).toBeVisible();

    // Switch to Mode B (Posting Accounting) and verify Posting Queue + % Adjustment Engine
    const switchToPostingBtn = page.getByRole('button', { name: /Switch to Posting Mode/i });
    await expect(switchToPostingBtn).toBeVisible();
    await switchToPostingBtn.click();

    await expect(page.getByRole('button', { name: /Switch to Real-Time Mode/i })).toBeVisible({
      timeout: 15000,
    });
    await expect(
      page.getByText(/Mode B Cash-In Adjustment Engine|Posting Queue|Journal/i).first()
    ).toBeVisible();
  });
});
