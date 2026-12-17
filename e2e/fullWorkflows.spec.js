import { expect, test } from '@playwright/test';

function trackBrowserErrors(page) {
  const pageErrors = [];
  const consoleErrors = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err?.message || String(err));
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  return {
    assertZeroErrors() {
      expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join('; ')}`).toEqual([]);
      expect(consoleErrors, `Console errors: ${consoleErrors.join('; ')}`).toEqual([]);
    }
  };
}

function futureIsoDate(daysAhead = 5) {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  return dt.toISOString().slice(0, 10);
}

async function signIn(page, email, password, expectedUrlPattern) {
  await page.goto('/login');
  await page.locator('#auth-email').fill(email);
  await page.locator('#auth-password').fill(password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(expectedUrlPattern);
}

async function signOut(page) {
  await page.locator('#nav-logout-btn').click();
  await expect(page).toHaveURL(/\/login$/);
}

test.describe('Thames & Mayfair Full Browser Workflows', () => {
  test('Journey 1: Skip-link a11y, /book live quote & Stripe Checkout handoff, and /guest-lookup', async ({
    page
  }) => {
    const errors = trackBrowserErrors(page);

    // 1. Skip link accessibility from home page
    await page.goto('/');
    await page.keyboard.press('Tab');
    const skipLink = page.locator('.skip-link');
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toHaveAttribute('href', '#main-content');
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();

    // 2. /book live GBP quote & production Stripe Checkout button (no dev test-card inputs)
    await page.goto('/book');
    const liveTotal = page.locator('#live-quote-total');
    await expect(liveTotal).toBeVisible();
    await expect(liveTotal).toContainText('£');
    const initialQuoteText = await liveTotal.textContent();

    await page.locator('#select-service-deep').click();
    await page.locator('#addon-toggle-oven-deep-clean').click();
    await expect(liveTotal).not.toHaveText(initialQuoteText || '');
    await expect(liveTotal).toContainText('£');

    await page.locator('#booking-next-btn').click();
    await page.locator('#booking-address-1').fill('14 Belgrave Square');
    await page.locator('#booking-postcode').fill('SW1X 8HT');
    await page.locator('#booking-date').fill(futureIsoDate(5));
    await page.locator('#booking-next-btn').click();

    await page.locator('#guest-name-input').fill('Charlotte Hughes');
    await page.locator('#guest-email-input').fill('charlotte.hughes@example.co.uk');
    await page.locator('#guest-phone-input').fill('+44 7700 900299');
    await page.locator('#booking-next-btn').click();

    await expect(page.locator('#stripe-checkout-handoff-card')).toBeVisible();
    await expect(page.locator('#checkout-submit-btn')).toContainText(
      'Proceed to Stripe Checkout'
    );
    await expect(page.locator('#checkout-card-number')).toHaveCount(0);
    await expect(page.locator('#fill-visa-test-card')).toHaveCount(0);

    // 3. /guest-lookup seeded guest booking lookup
    await page.goto('/guest-lookup');
    await page.locator('#guest-ref-input').fill('TMC-2026-1008');
    await page.locator('#guest-email-input').fill('charlotte.hughes@example.co.uk');
    await page.locator('#guest-lookup-submit').click();

    await expect(page.locator('#guest-lookup-page')).toContainText('TMC-2026-1008');
    await expect(page.locator('#guest-lookup-page')).toContainText('Deep Spring Clean');
    await expect(page.locator('#guest-lookup-page')).toContainText(
      '12 Exhibition Road, South Kensington'
    );
    await expect(page.locator('#guest-lookup-page')).toContainText('SW7 2AZ');

    errors.assertZeroErrors();
  });

  test('Journey 2: Customer cookie auth, Security & Claim Guest modals Escape close, and Sign Out', async ({
    page
  }) => {
    const errors = trackBrowserErrors(page);

    await signIn(
      page,
      'oliver.bennett@example.co.uk',
      'LondonClean2026!',
      /\/customer$/
    );

    await expect(page.locator('#customer-dashboard-page')).toBeVisible();
    await expect(page.locator('#customer-booking-TMC-2026-1001')).toBeVisible();

    // Open Security modal and close via Escape
    await page.locator('#nav-security-btn').click();
    await expect(page.locator('#account-security-modal-title')).toBeVisible();
    await expect(page.locator('#security-email-heading')).toHaveText('Email Verification');
    await expect(page.locator('#security-password-heading')).toHaveText('Change Password');

    await page.keyboard.press('Escape');
    await expect(page.locator('#account-security-modal-title')).toHaveCount(0);

    // Open Claim Guest Booking modal (2-step OTP UI) and close via Escape
    await page.locator('#customer-open-claim-btn').click();
    await expect(page.locator('#claim-modal-title')).toHaveText('Claim Guest Booking');
    await expect(page.locator('#claim-modal-ref')).toBeVisible();
    await expect(page.locator('#claim-send-otp-btn')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('#claim-modal-title')).toHaveCount(0);

    await signOut(page);
    errors.assertZeroErrors();
  });

  test('Journey 3: Cleaner Join as Staff portal, active jobs, Sunday weekly availability, and Sign Out', async ({
    page
  }) => {
    const errors = trackBrowserErrors(page);

    await page.goto('/login');
    await expect(page.locator('#auth-google-btn')).toContainText('Continue with Google');
    await expect(page.locator('#auth-join-staff-btn')).toContainText('Join as Staff');

    // Switch to dedicated Staff & Operations Sign In view
    await page.locator('#auth-join-staff-btn').click();
    await expect(
      page.getByRole('heading', { name: /Staff & Operations Sign In/i })
    ).toBeVisible();
    await expect(page.locator('#auth-back-to-customer-btn')).toBeVisible();
    await expect(page.locator('#auth-google-btn')).toHaveCount(0);

    await page.locator('#auth-email').fill('amelia.clark@thamesmayfair.co.uk');
    await page.locator('#auth-password').fill('LondonClean2026!');
    await page.locator('#auth-submit-btn').click();
    await expect(page).toHaveURL(/\/cleaner$/);

    await expect(page.locator('#cleaner-profile-name')).toContainText('Amelia Clark');
    await expect(page.locator('#cleaner-tab-active')).toBeVisible();
    await expect(page.locator('#cleaner-tab-upcoming')).toBeVisible();

    await page.locator('#cleaner-tab-upcoming').click();
    await expect(page.locator('.cleaner-jobs-grid')).toContainText('TMC-2026-1002');

    // Switch to Availability tab (My Schedule) and verify Sunday is present
    await page.locator('#cleaner-tab-schedule').click();
    await expect(
      page.getByRole('heading', { name: /Weekly Working Hours \(Monday – Sunday\)/i })
    ).toBeVisible();
    await expect(page.locator('.cleaner-weekly-list')).toContainText('Sunday');

    await signOut(page);
    errors.assertZeroErrors();
  });

  test('Journey 4: Manager decomposed portal tab navigation, Booking Control modal Escape close, and Sign Out', async ({
    page
  }) => {
    const errors = trackBrowserErrors(page);

    await signIn(
      page,
      'manager@thamesmayfair.co.uk',
      'LondonClean2026!',
      /\/manager$/
    );

    await expect(page.locator('#mgr-tab-overview')).toBeVisible();

    // Navigate across all decomposed tabs
    await page.locator('#mgr-tab-cleaners').click();
    await expect(page.locator('#mgr-tab-cleaners')).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.locator('#main-content')).toContainText('Amelia Clark');

    await page.locator('#mgr-tab-customers').click();
    await expect(page.locator('#mgr-tab-customers')).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.locator('#main-content')).toContainText('Oliver Bennett');

    await page.locator('#mgr-tab-services').click();
    await expect(page.locator('#mgr-tab-services')).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.locator('#main-content')).toContainText('House Cleaning');

    await page.locator('#mgr-tab-reports').click();
    await expect(page.locator('#mgr-tab-reports')).toHaveAttribute(
      'aria-selected',
      'true'
    );

    await page.locator('#mgr-tab-financials').click();
    await expect(page.locator('#mgr-tab-financials')).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.locator('#main-content')).toContainText('TMC-2026-');

    // Back to Overview & Bookings, show All bookings, open Booking Control modal and close via Escape
    await page.locator('#mgr-tab-overview').click();
    await page.locator('#view-btn-all').click();
    const manageBtn = page.locator('button[id^="btn-manage-booking-"]').first();
    await expect(manageBtn).toBeVisible();
    await manageBtn.click();

    await expect(page.locator('#booking-control-title')).toBeVisible();
    await expect(page.locator('#booking-control-title')).toContainText('TMC-2026-');

    await page.keyboard.press('Escape');
    await expect(page.locator('#booking-control-title')).toHaveCount(0);

    await signOut(page);
    errors.assertZeroErrors();
  });
});
