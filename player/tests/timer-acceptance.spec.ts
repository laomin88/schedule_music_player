import { test, expect, Page, Locator } from '@playwright/test';

/**
 * Timer acceptance spec (temporary).
 *
 * Run with:
 *   MOBILE_RUNTIME_TEST_PORT=4183 npx playwright test tests/timer-acceptance.spec.ts
 *
 * Conventions: emulate time only via page.clock; real media must advance.
 */

const DEVICE = { width: 1100, height: 1100 };

type Screen = 'iphone' | 'pixel';

async function boot(page: Page, opts?: { device?: Screen }) {
  await page.clock.setFixedTime(new Date(2026, 9, 1, 23, 58, 0));
  await page.goto('/');
  await page.waitForSelector('[data-testid="device-screen"]');
  // iPhone is the initial device; switch only when asked.
  if (opts?.device === 'pixel') {
    await page.getByTestId('device-picker').click();
    await page.getByTestId('device-option-pixel-10').click();
  }
  // Reused <video>, initially evening.mp4 paused at 92s.
  const video = page.locator('video');
  await expect
    .poll(async () => video.evaluate((v: HTMLVideoElement) => v.readyState), {
      timeout: 15_000,
    })
    .toBeGreaterThanOrEqual(1);
  return video;
}

async function mediaState(page: Page) {
  return page.locator('video').evaluate((v: HTMLVideoElement) => ({
    paused: v.paused,
    rate: v.playbackRate,
    currentTime: v.currentTime,
    ended: v.ended,
    src: v.currentSrc || v.src,
  }));
}

async function openTimerSheet(page: Page) {
  await page.locator('.ty-secondary-btn').first().click();
  const sheet = page.locator('.bottom-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('定时', { exact: true })).toBeVisible();
  return sheet;
}

/**
 * Confirming or cancelling closes the sheet itself, so never send Escape while
 * that exit animation is running - just wait it out.
 */
async function waitSheetGone(page: Page) {
  await expect(page.locator('.bottom-sheet')).toHaveCount(0, { timeout: 5_000 });
  // Let the exit animation and its toast settle before touching controls.
  await page.waitForTimeout(600);
}

/** Dismiss a still-open sheet (e.g. unconfirmed edits) with a single Escape. */
async function dismissSheet(page: Page) {
  await page.keyboard.press('Escape');
  await waitSheetGone(page);
}

async function confirmPrimary(page: Page, sheet: Locator) {
  await sheet.locator('.ty-primary-block').click();
  await waitSheetGone(page);
}

async function cancelTimer(page: Page, sheet: Locator) {
  await sheet.locator('.ty-danger-block').click();
  await waitSheetGone(page);
}

async function setRate(page: Page, label: string) {
  // Second secondary control is 倍速.
  await page.locator('.ty-secondary-btn').nth(1).click();
  const sheet = page.locator('.bottom-sheet');
  await expect(sheet).toBeVisible();
  await sheet.locator('.ty-speed-row').filter({ hasText: label }).click();
  await waitSheetGone(page);
}

async function videoModeSelected(page: Page) {
  return (
    (await page
      .getByRole('tab', { name: '视频', exact: true })
      .getAttribute('aria-selected')) === 'true'
  );
}

async function pickTime(
  page: Page,
  sheet: Locator,
  hour: number,
  minute: number,
) {
  const selects = sheet.locator('select');
  await selects.nth(0).selectOption({ index: hour });
  await selects.nth(1).selectOption({ index: minute });
}

async function expectConfirmMinutes(sheet: Locator, pattern: RegExp) {
  await expect(sheet.locator('.ty-primary-block')).toContainText(pattern);
}

async function advanceTo(page: Page, date: Date) {
  await page.clock.setFixedTime(date);
  // Simulate returning to a visible tab after the clock jump.
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function expectPlayingAndAdvancing(page: Page) {
  // Media is async: wait for play() to resolve before measuring progress.
  await expect
    .poll(async () => (await mediaState(page)).paused, { timeout: 8_000 })
    .toBe(false);
  const before = await mediaState(page);
  await expect
    .poll(async () => (await mediaState(page)).currentTime, {
      timeout: 5_000,
    })
    .toBeGreaterThan(before.currentTime);
}

async function expectPaused(page: Page) {
  await expect
    .poll(async () => (await mediaState(page)).paused, { timeout: 5_000 })
    .toBe(true);
}

async function expectProgressStable(page: Page) {
  const a = await mediaState(page);
  await page.waitForTimeout(500);
  const b = await mediaState(page);
  expect(b.paused).toBe(true);
  expect(b.currentTime).toBeCloseTo(a.currentTime, 1);
}

test.describe('timer acceptance', () => {
  test.use({ viewport: DEVICE });

  test('cross-day 00:01 schedule stays paused at 23:59, resumes once at 00:01', async ({
    page,
  }) => {
    await boot(page);
    await expectPaused(page);

    const sheet = await openTimerSheet(page);
    // Default is 定时播放 (play at time); the two choices are tabs.
    await expect(
      sheet.getByRole('tab', { name: '定时播放', exact: true }),
    ).toBeVisible();
    await pickTime(page, sheet, 0, 1); // 00:01 next day
    await expectConfirmMinutes(sheet, /明天\s*00:01/);
    await confirmPrimary(page, sheet);

    // At 23:59 the next-day 00:01 alarm must not have fired yet.
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expectPaused(page);
    await expectProgressStable(page);

    // At 00:01 it resumes and real media time advances.
    await advanceTo(page, new Date(2026, 9, 2, 0, 1, 0));
    await expectPlayingAndAdvancing(page);

    // Manual pause after the timer fired; the one-shot alarm must not re-fire.
    await page.getByTestId('play-toggle').click();
    await expectPaused(page);
    const pausedAt = (await mediaState(page)).currentTime;
    await advanceTo(page, new Date(2026, 9, 2, 0, 2, 0));
    await page.waitForTimeout(700);
    const after = await mediaState(page);
    expect(after.paused).toBe(true);
    expect(after.currentTime).toBeCloseTo(pausedAt, 1);
  });

  test('same-day schedule and cancel; panel exit without confirm keeps state', async ({
    page,
  }) => {
    await boot(page);

    // At 23:58, picking the current minute resolves to tomorrow, not today.
    let sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 58);
    await expectConfirmMinutes(sheet, /明天\s*23:58/);

    // Schedule 23:59 today.
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    // Still at 23:58 (before the deadline): open, change the time but leave
    // without confirming. The pending edit must be discarded.
    sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 22, 0);
    await dismissSheet(page);

    // Reopening still shows the committed 23:59 today, then cancel it.
    sheet = await openTimerSheet(page);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await expect(sheet.locator('.ty-danger-block')).toBeVisible();
    await cancelTimer(page, sheet);

    // Cancelling the only alarm means nothing fires past 23:59.
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 30));
    await expectPaused(page);
    await expectProgressStable(page);
  });

  test('a new schedule replaces the previous one', async ({ page }) => {
    await boot(page);

    let sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    // 22:00 is already behind the 23:58 clock, so it means tomorrow.
    sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 22, 0);
    await expectConfirmMinutes(sheet, /明天\s*22:00/);
    await confirmPrimary(page, sheet);

    // Original 23:59 alarm is gone.
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expectPaused(page);
    await expectProgressStable(page);
  });

  test('15-minute sleep timer pauses playback, does not restart from 0', async ({
    page,
  }) => {
    await boot(page);

    // Start playing first.
    await page.getByTestId('play-toggle').click();
    await expectPlayingAndAdvancing(page);

    const sheet = await openTimerSheet(page);
    await sheet.getByRole('tab', { name: '定时关闭', exact: true }).click();
    await expect(sheet.locator('.ty-option-card').first()).toBeVisible();
    await sheet.getByText('15 分钟', { exact: true }).click();
    // Choosing a preset confirms and closes the sheet immediately.
    await waitSheetGone(page);

    await expectPlayingAndAdvancing(page);

    // 15 minutes later (23:58 -> 00:13) playback pauses without rewinding.
    const beforePause = await mediaState(page);
    expect(beforePause.paused).toBe(false);
    expect(beforePause.currentTime).toBeGreaterThan(0);
    await advanceTo(page, new Date(2026, 9, 2, 0, 13, 30));
    await expectPaused(page);
    const afterPause = await mediaState(page);
    expect(afterPause.currentTime).toBeGreaterThan(0);
    expect(afterPause.currentTime).toBeGreaterThanOrEqual(
      beforePause.currentTime,
    );
  });

  test('track switch after scheduling: next auto-plays, timer resumes that track', async ({
    page,
  }) => {
    await boot(page);
    const firstSrc = (await mediaState(page)).src;

    // Schedule the play timer first, while the first track is paused.
    let sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    // Then switch track; the next one auto-plays (reused video, new source).
    await page.getByLabel('下一首').click();
    await expect
      .poll(async () => (await mediaState(page)).src, { timeout: 10_000 })
      .not.toBe(firstSrc);
    await expectPlayingAndAdvancing(page);

    // Pause on the new track and let the timer resume it in place.
    await page.getByTestId('play-toggle').click();
    await expectPaused(page);
    const pausedState = await mediaState(page);
    expect(pausedState.src).not.toBe(firstSrc);

    await page.clock.setFixedTime(new Date(2026, 9, 1, 23, 59, 0));
    await expectPlayingAndAdvancing(page);
    const resumed = await mediaState(page);
    // Resumes the current (second) track from where it was, not from 0.
    expect(resumed.src).toBe(pausedState.src);
    expect(resumed.currentTime).toBeGreaterThanOrEqual(
      pausedState.currentTime,
    );
  });

  test('already playing at deadline keeps progress, video mode and rate', async ({
    page,
  }) => {
    await boot(page);

    // Already in video mode with a non-default speed before the alarm.
    await page.getByRole('tab', { name: '视频', exact: true }).click();
    expect(await videoModeSelected(page)).toBe(true);
    await setRate(page, '1.50x');
    expect((await mediaState(page)).rate).toBeCloseTo(1.5, 2);

    await page.getByTestId('play-toggle').click();
    await expectPlayingAndAdvancing(page);

    const sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    await expectPlayingAndAdvancing(page);
    const before = await mediaState(page);
    expect(before.paused).toBe(false);
    expect(before.rate).toBeCloseTo(1.5, 2);
    expect(await videoModeSelected(page)).toBe(true);

    // At the deadline playback is already running: it must keep going from the
    // same position, with the same source, mode and rate (no restart).
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expect
      .poll(async () => (await mediaState(page)).currentTime, {
        timeout: 5_000,
      })
      .toBeGreaterThan(before.currentTime);

    const after = await mediaState(page);
    expect(after.paused).toBe(false);
    expect(after.src).toBe(before.src);
    expect(after.currentTime).toBeGreaterThanOrEqual(before.currentTime);
    expect(after.rate).toBeCloseTo(1.5, 2);
    expect(await videoModeSelected(page)).toBe(true);
  });

  test('autoplay rejection shows the browser block message', async ({
    page,
  }) => {
    await boot(page);

    // Only this test makes play() reject with NotAllowedError.
    await page.locator('video').evaluate((v: HTMLVideoElement) => {
      v.play = () =>
        Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    });

    const sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expect(page.getByText(/浏览器拦截了自动播放/)).toBeVisible({
      timeout: 10_000,
    });
  });

  test('timer entry state and runtime controls; iPhone + Pixel screenshots', async ({
    page,
  }) => {
    await boot(page);

    // Entry reflects the scheduled state once set.
    let sheet = await openTimerSheet(page);
    await pickTime(page, sheet, 23, 59);
    await expectConfirmMinutes(sheet, /今天\s*23:59/);
    await confirmPrimary(page, sheet);

    // Runtime controls are present and usable.
    await expect(page.getByTestId('track-title')).toBeVisible();
    await expect(page.getByTestId('play-toggle')).toBeVisible();
    await expect(page.getByLabel('下一首')).toBeVisible();
    await expect(page.locator('.ty-secondary-badge')).toHaveText('23:59');

    // iPhone timer panel screenshot (sheet still open, so dismiss with Esc).
    sheet = await openTimerSheet(page);
    await expect(sheet.locator('.ty-primary-block')).toBeVisible();
    await page.waitForTimeout(600);
    await page.getByTestId('device-screen').screenshot({
      path: 'test-results/timer-iphone.png',
    });
    await dismissSheet(page);

    // Pixel panel screenshot.
    await page.getByTestId('device-picker').click();
    await page.getByTestId('device-option-pixel-10').click();
    sheet = await openTimerSheet(page);
    await page.waitForTimeout(600);
    await page.getByTestId('device-screen').screenshot({
      path: 'test-results/timer-pixel.png',
    });
    await expect(sheet).toBeVisible();
  });
});
