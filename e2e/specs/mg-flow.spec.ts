import { expect, test } from '@playwright/test';
import { FLOW_EVENT_START, MgSeeder } from '../helpers/mg-seed';
import { MgEventAdminPage, MgPlayerPage } from '../pages/mg-flow.page';

const ADMIN_NAME = process.env['E2E_DISPLAY_NAME'] ?? 'E2E Admin';

/**
 * MG lifecycle on ERA008-DEMO: registration -> automatic selection -> publication -> player view.
 * Each test seeds its own event (far-future Monday, distinct from the correction spec) as
 * e2e_admin and deletes it afterwards, registrations and selections included (cascade).
 */
test.describe('MG registration, selection and publication', () => {
  let seeder: MgSeeder;

  test.beforeAll(async () => {
    seeder = await MgSeeder.open();
  });

  test.afterAll(async () => {
    await seeder.cleanup(FLOW_EVENT_START);
    await seeder.close();
  });

  test.beforeEach(async () => {
    await seeder.cleanup(FLOW_EVENT_START);
  });

  test.afterEach(async () => {
    await seeder.cleanup(FLOW_EVENT_START);
  });

  test('should let a player register and withdraw, and show the registration to admins, when registration is open', async ({
    page,
  }) => {
    // Given an event whose registration is open
    const eventId = await seeder.seedFlowEvent();
    const player = new MgPlayerPage(page);
    await player.open();
    await expect(player.registerButton).toBeVisible();

    // When the player registers
    await player.register();

    // Then they see they are registered and can withdraw
    await expect(player.registeredBadge).toBeVisible();
    await expect(player.unregisterButton).toBeVisible();
    expect(await seeder.countRegistrations(eventId)).toBe(1);

    // And admins see the registration
    const admin = new MgEventAdminPage(page);
    await admin.open();
    await expect(admin.statusChip).toHaveText('Registration open');
    await expect(admin.countChip).toHaveText('1 registered');
    await expect(admin.poolRow(ADMIN_NAME)).toBeVisible();

    // When the player withdraws
    await player.open();
    await player.unregister();

    // Then the registration is gone and they can register again
    await expect(player.registerButton).toBeVisible();
    expect(await seeder.countRegistrations(eventId)).toBe(0);
  });

  test('should show a waiting message to players and block publication when registration is closed but no selection exists', async ({
    page,
  }) => {
    // Given an event whose registration has closed with one registrant
    const eventId = await seeder.seedFlowEvent({ registeredPlayers: ['Demo Player 1'] });
    await seeder.closeRegistration(eventId);

    // Then players only see the waiting message, with no way to register
    const player = new MgPlayerPage(page);
    await player.open();
    await expect(player.waitingMessage).toBeVisible();
    await expect(player.registerButton).toHaveCount(0);
    await expect(player.selectionTitle).toHaveCount(0);

    // And admins cannot publish before a selection is saved
    const admin = new MgEventAdminPage(page);
    await admin.open();
    await expect(admin.statusChip).toHaveText('Registration closed');
    await expect(admin.publish).toBeDisabled();
  });

  test('should show the selected players and the FFA slots to players when an admin publishes the generated selection', async ({
    page,
  }) => {
    // Given a closed registration with two registrants and an automatic, 10-slot server
    const eventId = await seeder.seedFlowEvent({ registeredPlayers: ['Demo Player 1', 'Demo Player 2'] });
    await seeder.closeRegistration(eventId);
    const admin = new MgEventAdminPage(page);
    await admin.open();
    await expect(admin.countChip).toHaveText('2 registered');

    // When the admin generates the selection, saves it and publishes it
    await admin.generate.click();

    // Then the draft holds both registrants (top N by leaderboard score, N >= registrants)
    await expect(admin.selection).toContainText('Selected players (2/10)');
    await expect(admin.draftPlayers()).toHaveCount(2);
    expect((await admin.draftPlayers().allTextContents()).map(n => n.trim()).sort()).toEqual([
      'Demo Player 1',
      'Demo Player 2',
    ]);
    await admin.save.click();
    await expect(page.getByText('Selection saved.')).toBeVisible();
    await expect(admin.publish).toBeEnabled();
    await admin.publish.click();
    await expect(page.getByText('Selection published successfully.')).toBeVisible();

    // Then the event is published and its selection is locked for admins
    await expect(admin.statusChip).toHaveText('Selection published');
    await expect(admin.selection).toContainText('The selection is published and locked');
    await expect(admin.registrationsPanel).toContainText('Registrations (2)');
    expect(await seeder.eventStatus(eventId)).toBe('selection_published');

    // And players see the published list with the remaining FFA slots
    const player = new MgPlayerPage(page);
    await player.open();
    await expect(player.selectionTitle).toBeVisible();
    await expect(player.publishedPlayers()).toHaveCount(2);
    expect((await player.publishedPlayers().allTextContents()).map(n => n.trim()).sort()).toEqual([
      'Demo Player 1',
      'Demo Player 2',
    ]);
    await expect(player.ffaInfo).toContainText('8 FFA slot(s) available');
    await expect(player.registerButton).toHaveCount(0);
  });

  test('should keep ranks contiguous and empty-slot labels from draft to published view when an admin adds renamed empty slots before publishing', async ({
    page,
  }) => {
    // Given a closed registration with two registrants and an automatic, 10-slot server
    const eventId = await seeder.seedFlowEvent({ registeredPlayers: ['Demo Player 1', 'Demo Player 2'] });
    await seeder.closeRegistration(eventId);
    const admin = new MgEventAdminPage(page);
    await admin.open();
    await expect(admin.addEmptyButton).toBeVisible();

    // When the admin composes [player, 3 renamed empty slots, player] in draft
    await admin.addFromPool('Demo Player 1');
    for (let i = 0; i < 3; i++) await admin.addEmptySlot();
    await admin.addFromPool('Demo Player 2');
    await expect(admin.draftRows()).toHaveCount(5);
    const labels = ['E2E Empty A', 'E2E Empty B', 'E2E Empty C'];
    for (const [i, label] of labels.entries()) await admin.emptySlotInputs().nth(i).fill(label);

    // Then ranks are contiguous 1..5 and the slot is counted in the draft header
    await expect(admin.draftRows().locator('.rank')).toHaveText(['1', '2', '3', '4', '5']);
    await expect(admin.selection).toContainText('(5/10)');

    // When the admin saves and publishes
    await admin.save.click();
    await expect(page.getByText('Selection saved.')).toBeVisible();
    await admin.publish.click();
    await expect(page.getByText('Selection published successfully.')).toBeVisible();

    // Then the stored selection has contiguous ranks, typed empty slots and their labels, no user
    await expect(admin.statusChip).toHaveText('Selection published');
    const saved = await seeder.loadSelection(eventId);
    // (publication also materialises the 5 remaining FFA rows, ranks 6..10, right after the placed rows)
    expect(saved.map(r => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const placed = saved.slice(0, 5);
    expect(placed.map(r => r.selection_type)).toEqual(['selected', 'empty', 'empty', 'empty', 'selected']);
    expect(saved.slice(5).every(r => r.selection_type === 'ffa')).toBe(true);
    expect(placed.map(r => r.label ?? r.display_name)).toEqual([
      'Demo Player 1',
      ...labels,
      'Demo Player 2',
    ]);
    expect(placed.filter(r => r.selection_type === 'empty').map(r => r.display_name)).toEqual([null, null, null]);

    // And the admin view is read-only: no add-empty button, no editable slot names
    await expect(admin.selection).toContainText('The selection is published and locked');
    await expect(admin.addEmptyButton).toHaveCount(0);
    await expect(admin.emptySlotInputs()).toHaveCount(0);

    // And players see the list in order with the empty slots labelled, plus 5 remaining FFA slots
    const player = new MgPlayerPage(page);
    await player.open();
    await expect(player.selectionTitle).toBeVisible();
    await expect(player.publishedPlayers()).toHaveText(['Demo Player 1', ...labels, 'Demo Player 2']);
    await expect(player.ffaInfo).toContainText('5 FFA slot(s) available');
  });
});
