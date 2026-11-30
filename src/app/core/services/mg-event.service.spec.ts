import { describe, it, expect, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import type { MgRegistration, MgLeaderboardEntry, MgSelectionPayload, ServerMgSlotConfig } from '@shared/models';
import { MgEventService } from './mg-event.service';
import { SupabaseService } from './supabase.service';
import { AuthService } from './auth.service';
import { buildMgSlotRows, resolveSlotForRank, type MgSlotRow } from '@shared/utils/mg-slot.util';
import { getWeekStart } from '@shared/utils/date.util';
import { MG_ACTIVE_STATUSES, MG_NON_CANCELLED_STATUSES } from '@shared/constants/mg-calendar.constant';

function generateAutoSelectionPayload(
  mgEventId: string,
  registrations: MgRegistration[],
  scores: MgLeaderboardEntry[],
  capacity: number,
  slotRows: MgSlotRow[]
): MgSelectionPayload[] {
  const scoreByUserId = new Map(scores.map(s => [s.user_id, s.total_points]));
  const sorted = [...registrations].sort(
    (a, b) => (scoreByUserId.get(b.user_id) ?? 0) - (scoreByUserId.get(a.user_id) ?? 0)
  );
  const selected = sorted.slice(0, capacity);
  const ffaCount = Math.max(0, capacity - selected.length);
  const payloads: MgSelectionPayload[] = selected.map((reg, i) => ({
    mg_event_id: mgEventId,
    user_id: reg.user_id,
    rank: i + 1,
    selection_type: 'selected' as const,
    selected_by: 'automatic' as const,
    cost: resolveSlotForRank(i + 1, slotRows)?.cost ?? 0,
  }));
  for (let i = 0; i < ffaCount; i++) {
    payloads.push({
      mg_event_id: mgEventId,
      user_id: null,
      rank: selected.length + i + 1,
      selection_type: 'ffa' as const,
      selected_by: 'automatic' as const,
      cost: 0,
    });
  }
  return payloads;
}

const makeReg = (userId: string): MgRegistration => ({
  id: userId + '-reg',
  mg_event_id: 'event-1',
  user_id: userId,
  registered_at: new Date().toISOString(),
  desired_slot_order: null,
  comment: null,
});

const makeScore = (userId: string, total: number): MgLeaderboardEntry => ({
  user_id: userId,
  display_name: userId,
  total_points: total,
});

const defaultSlotRows = buildMgSlotRows([]);

describe('generateAutoSelectionPayload', () => {
  it('should select top N by score', () => {
    const regs = [makeReg('a'), makeReg('b'), makeReg('c')];
    const scores = [makeScore('a', 10), makeScore('b', 30), makeScore('c', 20)];
    const result = generateAutoSelectionPayload('event-1', regs, scores, 2, defaultSlotRows);
    expect(result).toHaveLength(2);
    expect(result[0].user_id).toBe('b');
    expect(result[0].rank).toBe(1);
    expect(result[1].user_id).toBe('c');
    expect(result[1].rank).toBe(2);
    expect(result.every(r => r.selection_type === 'selected')).toBe(true);
  });

  it('should fill FFA slots when fewer registrations than capacity', () => {
    const regs = [makeReg('a'), makeReg('b')];
    const scores = [makeScore('a', 10), makeScore('b', 5)];
    const result = generateAutoSelectionPayload('event-1', regs, scores, 5, defaultSlotRows);
    expect(result).toHaveLength(5);
    const selected = result.filter(r => r.selection_type === 'selected');
    const ffa = result.filter(r => r.selection_type === 'ffa');
    expect(selected).toHaveLength(2);
    expect(ffa).toHaveLength(3);
    expect(ffa.every(r => r.user_id === null)).toBe(true);
  });

  it('should produce 100% FFA when no registrations', () => {
    const result = generateAutoSelectionPayload('event-1', [], [], 10, defaultSlotRows);
    expect(result).toHaveLength(10);
    expect(result.every(r => r.selection_type === 'ffa')).toBe(true);
    expect(result.every(r => r.user_id === null)).toBe(true);
  });

  it('should have ranks 1-based and contiguous', () => {
    const regs = [makeReg('a'), makeReg('b'), makeReg('c')];
    const scores = [makeScore('a', 1), makeScore('b', 2), makeScore('c', 3)];
    const result = generateAutoSelectionPayload('event-1', regs, scores, 5, defaultSlotRows);
    expect(result.map(r => r.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('should handle players with no score (defaults to 0)', () => {
    const regs = [makeReg('a'), makeReg('unknown')];
    const scores = [makeScore('a', 10)];
    const result = generateAutoSelectionPayload('event-1', regs, scores, 2, defaultSlotRows);
    expect(result[0].user_id).toBe('a');
    expect(result[1].user_id).toBe('unknown');
  });

  it('should assign each selected slot the cost resolved from its rank', () => {
    const regs = [makeReg('a'), makeReg('b'), makeReg('c')];
    const scores = [makeScore('a', 30), makeScore('b', 20), makeScore('c', 10)];
    const result = generateAutoSelectionPayload('event-1', regs, scores, 3, defaultSlotRows);
    expect(result[0].cost).toBe(150); // rank 1
    expect(result[1].cost).toBe(140); // rank 2
    expect(result[2].cost).toBe(130); // rank 3
  });

  it('should assign cost 0 to FFA slots', () => {
    const result = generateAutoSelectionPayload('event-1', [], [], 2, defaultSlotRows);
    expect(result.every(r => r.cost === 0)).toBe(true);
  });
});

const makeSlotConfigRow = (overrides: Partial<ServerMgSlotConfig> = {}): ServerMgSlotConfig => ({
  id: 'slot-1',
  server_id: 'server-1',
  slot_order: 1,
  cost: 150,
  target_min: 30,
  target_max: 30,
  created_at: '2026-05-01T00:00:00Z',
  updated_at: '2026-05-01T00:00:00Z',
  ...overrides,
});

describe('MgEventService', () => {
  let service: MgEventService;
  let fromMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fromMock = vi.fn();

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        MgEventService,
        { provide: SupabaseService, useValue: { from: fromMock } },
        {
          provide: AuthService,
          useValue: { getServerId: vi.fn().mockReturnValue(null), getUserId: vi.fn().mockReturnValue(null) },
        },
      ],
    });

    service = TestBed.inject(MgEventService);
  });

  // ============================================
  describe('saveServerConfig', () => {
    it.each([true, false])('should persist dkp_enabled=%s with the rest of the config', async dkpEnabled => {
      // Arrange
      const upsert = vi.fn().mockResolvedValue({ error: null });
      fromMock.mockReturnValue({ upsert });

      // Act
      const result = await service.saveServerConfig('server-1', {
        capacity: 50,
        assignment_mode: 'manual',
        dkp_enabled: dkpEnabled,
      });

      // Assert
      expect(result.error).toBeNull();
      expect(fromMock).toHaveBeenCalledWith('server_mg_config');
      expect(upsert).toHaveBeenCalledWith(
        { server_id: 'server-1', capacity: 50, assignment_mode: 'manual', dkp_enabled: dkpEnabled },
        { onConflict: 'server_id' }
      );
    });

    it('should return the Supabase error when the upsert fails', async () => {
      // Arrange
      const upsert = vi.fn().mockResolvedValue({ error: { message: 'DB error' } });
      fromMock.mockReturnValue({ upsert });

      // Act
      const result = await service.saveServerConfig('server-1', {
        capacity: 10,
        assignment_mode: 'automatic',
        dkp_enabled: true,
      });

      // Assert
      expect(result.error).toEqual({ message: 'DB error' });
    });
  });

  // ============================================
  describe('loadSlotConfig', () => {
    it('should return the slot config rows ordered by slot_order on success', async () => {
      // Arrange
      const rows = [
        makeSlotConfigRow({ id: 'slot-1', slot_order: 1 }),
        makeSlotConfigRow({ id: 'slot-2', slot_order: 2 }),
      ];
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockResolvedValue({ data: rows, error: null });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadSlotConfig('server-1');

      // Assert
      expect(result).toEqual(rows);
      expect(chain['eq']).toHaveBeenCalledWith('server_id', 'server-1');
      expect(chain['order']).toHaveBeenCalledWith('slot_order', { ascending: true });
    });

    it('should return an empty array on Supabase error', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockResolvedValue({ data: null, error: { message: 'DB error' } });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadSlotConfig('server-1');

      // Assert
      expect(result).toEqual([]);
    });
  });

  // ============================================
  describe('saveSlotConfig', () => {
    it('should upsert the rows with server_id attached and return no error on success', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['upsert'] = vi.fn().mockResolvedValue({ error: null });
      fromMock.mockReturnValue(chain);
      const rows = [{ slot_order: 1, cost: 150, target_min: 30, target_max: 30 }];

      // Act
      const result = await service.saveSlotConfig('server-1', rows);

      // Assert
      expect(result.error).toBeNull();
      expect(chain['upsert']).toHaveBeenCalledWith(
        [{ server_id: 'server-1', slot_order: 1, cost: 150, target_min: 30, target_max: 30 }],
        { onConflict: 'server_id,slot_order' }
      );
    });

    it('should pass through the Supabase error on failure', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['upsert'] = vi.fn().mockResolvedValue({ error: { message: 'constraint violation' } });
      fromMock.mockReturnValue(chain);
      const rows = [{ slot_order: 1, cost: 150, target_min: 30, target_max: 30 }];

      // Act
      const result = await service.saveSlotConfig('server-1', rows);

      // Assert
      expect(result.error).toEqual({ message: 'constraint violation' });
    });
  });

  // ============================================
  describe('registerPlayer', () => {
    it('should insert a registration row with desired_slot_order and comment', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['insert'] = vi.fn().mockResolvedValue({ error: null });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.registerPlayer('event-1', 'user-1', {
        desired_slot_order: 3,
        comment: 'Aiming for top 5',
      });

      // Assert
      expect(result.error).toBeNull();
      expect(chain['insert']).toHaveBeenCalledWith({
        mg_event_id: 'event-1',
        user_id: 'user-1',
        desired_slot_order: 3,
        comment: 'Aiming for top 5',
      });
    });

    it('should pass a null comment through unchanged', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['insert'] = vi.fn().mockResolvedValue({ error: null });
      fromMock.mockReturnValue(chain);

      // Act
      await service.registerPlayer('event-1', 'user-1', { desired_slot_order: 1, comment: null });

      // Assert
      expect(chain['insert']).toHaveBeenCalledWith(expect.objectContaining({ desired_slot_order: 1, comment: null }));
    });

    it('should pass through the Supabase error on failure', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['insert'] = vi.fn().mockResolvedValue({ error: { message: 'constraint violation' } });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.registerPlayer('event-1', 'user-1', { desired_slot_order: 5, comment: null });

      // Assert
      expect(result.error).toEqual({ message: 'constraint violation' });
    });
  });

  // ============================================
  describe('loadSpends', () => {
    const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
    const pastWeekStart = (() => {
      const d = new Date();
      d.setDate(d.getDate() - 30);
      return toIsoDate(d);
    })();
    const futureWeekStart = (() => {
      const d = new Date();
      d.setDate(d.getDate() + 30);
      return toIsoDate(d);
    })();

    it('should return one raw spend per row for events whose week has already ended', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['not'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockResolvedValue({
        data: [
          { user_id: 'a', cost: 150, mg_events: { start_date: pastWeekStart } },
          { user_id: 'a', cost: 90, mg_events: { start_date: pastWeekStart } },
          { user_id: 'b', cost: 100, mg_events: { start_date: pastWeekStart } },
        ],
        error: null,
      });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadSpends('server-1', new Date(0));

      // Assert — spends are returned un-summed; eventWeekStartMs is the Monday 00:00 UTC of the event week.
      expect(result).toHaveLength(3);
      expect(
        result
          .filter(s => s.userId === 'a')
          .map(s => s.cost)
          .sort((x, y) => x - y)
      ).toEqual([90, 150]);
      expect(result.find(s => s.userId === 'b')?.cost).toBe(100);
      const expectedWeekMs = getWeekStart(new Date(pastWeekStart)).getTime();
      expect(result.every(s => s.eventWeekStartMs === expectedWeekMs)).toBe(true);
    });

    it('should exclude events whose week has not ended yet', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['not'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockResolvedValue({
        data: [{ user_id: 'a', cost: 150, mg_events: { start_date: futureWeekStart } }],
        error: null,
      });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadSpends('server-1', new Date(0));

      // Assert
      expect(result).toHaveLength(0);
    });

    it('should return an empty array on Supabase error', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['not'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockResolvedValue({ data: null, error: { message: 'DB error' } });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadSpends('server-1', new Date(0));

      // Assert
      expect(result).toHaveLength(0);
    });

    it('should only load rows that have a user so empty placeholder slots are never billed', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['not'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockResolvedValue({ data: [], error: null });
      fromMock.mockReturnValue(chain);

      // Act
      await service.loadSpends('server-1', new Date(0));

      // Assert
      expect(chain['not']).toHaveBeenCalledWith('user_id', 'is', null);
    });

    it('should restrict spends to non-cancelled events', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['not'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockResolvedValue({ data: [], error: null });
      fromMock.mockReturnValue(chain);

      // Act
      await service.loadSpends('server-1', new Date(0));

      // Assert
      const [column, statuses] = chain['in'].mock.calls[0] as [string, string[]];
      expect(column).toBe('mg_events.status');
      expect(statuses).toEqual([...MG_NON_CANCELLED_STATUSES]);
      expect(statuses).not.toContain('cancelled');
    });
  });

  // ============================================
  describe('saveSelection', () => {
    const payloads: MgSelectionPayload[] = [
      {
        mg_event_id: 'event-1',
        user_id: 'a',
        rank: 1,
        selection_type: 'selected',
        selected_by: 'manual',
        cost: 150,
      },
    ];

    /** Queues one Supabase chain per from() call, in call order. */
    const queueChains = (...chains: Record<string, ReturnType<typeof vi.fn>>[]) => {
      chains.forEach(chain => fromMock.mockReturnValueOnce(chain));
    };
    const loadChain = (data: { id: string }[] | null, error: unknown = null) => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data, error }),
    });
    const insertChain = (data: { id: string }[] | null, error: unknown = null) => ({
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data, error }),
    });
    const deleteChain = (error: unknown = null) => ({
      delete: vi.fn().mockReturnThis(),
      in: vi.fn().mockResolvedValue({ error }),
    });

    it('should insert the new rows and then delete the previous ones', async () => {
      // Arrange
      const load = loadChain([{ id: 'old-1' }]);
      const insert = insertChain([{ id: 'new-1' }]);
      const del = deleteChain();
      queueChains(load, insert, del);

      // Act
      const result = await service.saveSelection('event-1', payloads);

      // Assert
      expect(result.error).toBeNull();
      expect(insert.insert).toHaveBeenCalledWith(payloads);
      expect(del.in).toHaveBeenCalledWith('id', ['old-1']);
    });

    it('should keep the previous selection untouched when the insert fails', async () => {
      // Arrange
      const insert = insertChain(null, { message: 'insert failed' });
      queueChains(loadChain([{ id: 'old-1' }]), insert);

      // Act
      const result = await service.saveSelection('event-1', payloads);

      // Assert — no delete call was ever made (only load + insert)
      expect(result.error).toEqual({ message: 'insert failed' });
      expect(fromMock).toHaveBeenCalledTimes(2);
    });

    it('should roll back the inserted rows when deleting the previous ones fails', async () => {
      // Arrange
      const rollback = deleteChain();
      queueChains(
        loadChain([{ id: 'old-1' }]),
        insertChain([{ id: 'new-1' }]),
        deleteChain({ message: 'delete failed' }),
        rollback
      );

      // Act
      const result = await service.saveSelection('event-1', payloads);

      // Assert
      expect(result.error).toEqual({ message: 'delete failed' });
      expect(rollback.in).toHaveBeenCalledWith('id', ['new-1']);
    });

    it('should not delete anything when the event had no selection yet', async () => {
      // Arrange
      queueChains(loadChain([]), insertChain([{ id: 'new-1' }]));

      // Act
      const result = await service.saveSelection('event-1', payloads);

      // Assert
      expect(result.error).toBeNull();
      expect(fromMock).toHaveBeenCalledTimes(2);
    });

    it('should only delete the previous rows when saving an empty selection', async () => {
      // Arrange
      const del = deleteChain();
      queueChains(loadChain([{ id: 'old-1' }]), del);

      // Act
      const result = await service.saveSelection('event-1', []);

      // Assert
      expect(result.error).toBeNull();
      expect(del.in).toHaveBeenCalledWith('id', ['old-1']);
    });

    it('should return the error without writing when loading the previous rows fails', async () => {
      // Arrange
      queueChains(loadChain(null, { message: 'load failed' }));

      // Act
      const result = await service.saveSelection('event-1', payloads);

      // Assert
      expect(result.error).toEqual({ message: 'load failed' });
      expect(fromMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('publishSelection', () => {
    // snapshot chain: from('mg_selections').select().eq().eq().is() → rows lacking approval
    const snapshotLoadChain = (rows: { id: string; rank: number; cost: number }[], error: unknown = null) => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockResolvedValue({ data: rows, error }),
    });
    // per-row update chain: from('mg_selections').update().eq()
    const updateChain = () => {
      const eq = vi.fn().mockResolvedValue({ error: null });
      return { update: vi.fn().mockReturnValue({ eq }), _eq: eq };
    };
    // event status flip: from('mg_events').update().eq()
    const eventUpdateChain = (error: unknown = null) => {
      const eq = vi.fn().mockResolvedValue({ error });
      return { update: vi.fn().mockReturnValue({ eq }), _eq: eq };
    };

    it('should stamp approved_rank/approved_cost on un-snapshotted selected rows, then flip status', async () => {
      // Arrange
      const rowA = updateChain();
      const rowB = updateChain();
      const eventUpdate = eventUpdateChain();
      fromMock
        .mockReturnValueOnce(
          snapshotLoadChain([
            { id: 's1', rank: 1, cost: 150 },
            { id: 's2', rank: 2, cost: 140 },
          ])
        )
        .mockReturnValueOnce(rowA)
        .mockReturnValueOnce(rowB)
        .mockReturnValueOnce(eventUpdate);

      // Act
      const result = await service.publishSelection('event-1');

      // Assert
      expect(result.error).toBeNull();
      expect(rowA.update).toHaveBeenCalledWith({ approved_rank: 1, approved_cost: 150 });
      expect(rowB.update).toHaveBeenCalledWith({ approved_rank: 2, approved_cost: 140 });
      expect(eventUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'selection_published' }));
    });

    it('should only snapshot rows of type selected so empty placeholder slots are not stamped', async () => {
      // Arrange
      const loadChain = snapshotLoadChain([]);
      fromMock.mockReturnValueOnce(loadChain).mockReturnValueOnce(eventUpdateChain());

      // Act
      await service.publishSelection('event-1');

      // Assert
      expect(loadChain.eq).toHaveBeenCalledWith('selection_type', 'selected');
    });

    it('should still flip status when there is nothing to snapshot', async () => {
      // Arrange — no rows missing an approval (re-publish)
      const eventUpdate = eventUpdateChain();
      fromMock.mockReturnValueOnce(snapshotLoadChain([])).mockReturnValueOnce(eventUpdate);

      // Act
      const result = await service.publishSelection('event-1');

      // Assert
      expect(result.error).toBeNull();
      expect(eventUpdate.update).toHaveBeenCalled();
    });

    it('should still publish when the snapshot load errors (best-effort)', async () => {
      // Arrange
      const eventUpdate = eventUpdateChain();
      fromMock.mockReturnValueOnce(snapshotLoadChain([], { message: 'load failed' })).mockReturnValueOnce(eventUpdate);

      // Act
      const result = await service.publishSelection('event-1');

      // Assert — status flip still happened, no error surfaced
      expect(result.error).toBeNull();
      expect(eventUpdate.update).toHaveBeenCalled();
    });
  });

  // ============================================
  describe('loadLastFinishedEvent', () => {
    it('should return the most recent finished event of the server', async () => {
      // Arrange
      const event = { id: 'event-9', status: 'finished' };
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockReturnThis();
      chain['limit'] = vi.fn().mockReturnThis();
      chain['maybeSingle'] = vi.fn().mockResolvedValue({ data: event, error: null });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadLastFinishedEvent('server-1');

      // Assert
      expect(result).toEqual(event);
      expect(chain['eq']).toHaveBeenCalledWith('status', 'finished');
      expect(chain['order']).toHaveBeenCalledWith('start_date', { ascending: false });
    });

    it('should return null on Supabase error', async () => {
      // Arrange
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockReturnThis();
      chain['limit'] = vi.fn().mockReturnThis();
      chain['maybeSingle'] = vi.fn().mockResolvedValue({ data: null, error: { message: 'DB error' } });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadLastFinishedEvent('server-1');

      // Assert
      expect(result).toBeNull();
    });
  });

  // ============================================
  describe('loadCurrentEvent / loadCurrentEventStrict', () => {
    const makeChain = (result: { data: unknown; error: unknown }) => {
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['in'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockReturnThis();
      chain['limit'] = vi.fn().mockReturnThis();
      chain['maybeSingle'] = vi.fn().mockResolvedValue(result);
      return chain;
    };

    it('should query active statuses by ascending start_date with limit 1', async () => {
      // Arrange
      const event = { id: 'event-1', status: 'upcoming' };
      const chain = makeChain({ data: event, error: null });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadCurrentEvent('server-1');

      // Assert
      expect(result).toEqual(event);
      expect(chain['eq']).toHaveBeenCalledWith('server_id', 'server-1');
      expect(chain['order']).toHaveBeenCalledWith('start_date', { ascending: true });
      expect(chain['limit']).toHaveBeenCalledWith(1);
    });

    it('should filter with an inclusion list that never contains cancelled or finished', async () => {
      // Arrange
      const chain = makeChain({ data: null, error: null });
      fromMock.mockReturnValue(chain);

      // Act
      await service.loadCurrentEvent('server-1');

      // Assert
      const [column, statuses] = chain['in'].mock.calls[0] as [string, string[]];
      expect(column).toBe('status');
      expect(statuses).toEqual([...MG_ACTIVE_STATUSES]);
      expect(statuses).not.toContain('cancelled');
      expect(statuses).not.toContain('finished');
    });

    it('should return null on Supabase error for the lenient variant', async () => {
      // Arrange
      fromMock.mockReturnValue(makeChain({ data: null, error: { message: 'DB error' } }));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      // Act
      const result = await service.loadCurrentEvent('server-1');

      // Assert
      expect(result).toBeNull();
    });

    it('should throw on Supabase error for the strict variant', async () => {
      // Arrange
      const error = { message: 'DB error' };
      fromMock.mockReturnValue(makeChain({ data: null, error }));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      // Act / Assert
      await expect(service.loadCurrentEventStrict('server-1')).rejects.toBe(error);
    });

    it('should return the event for the strict variant on success', async () => {
      // Arrange
      const event = { id: 'event-2', status: 'ongoing' };
      fromMock.mockReturnValue(makeChain({ data: event, error: null }));

      // Act
      const result = await service.loadCurrentEventStrict('server-1');

      // Assert
      expect(result).toEqual(event);
    });
  });

  // ============================================
  describe('loadRecentCancelledEvent', () => {
    const makeChain = (result: { data: unknown; error: unknown }) => {
      const chain: Record<string, ReturnType<typeof vi.fn>> = {};
      chain['select'] = vi.fn().mockReturnThis();
      chain['eq'] = vi.fn().mockReturnThis();
      chain['gte'] = vi.fn().mockReturnThis();
      chain['order'] = vi.fn().mockReturnThis();
      chain['limit'] = vi.fn().mockReturnThis();
      chain['maybeSingle'] = vi.fn().mockResolvedValue(result);
      return chain;
    };

    it('should query cancelled events ending today or later, latest start first', async () => {
      // Arrange
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2027-06-10T22:00:00Z'));
      const event = { id: 'event-3', status: 'cancelled' };
      const chain = makeChain({ data: event, error: null });
      fromMock.mockReturnValue(chain);

      // Act
      const result = await service.loadRecentCancelledEvent('server-1');
      vi.useRealTimers();

      // Assert
      expect(result).toEqual(event);
      expect(chain['eq']).toHaveBeenCalledWith('server_id', 'server-1');
      expect(chain['eq']).toHaveBeenCalledWith('status', 'cancelled');
      expect(chain['gte']).toHaveBeenCalledWith('end_date', '2027-06-10');
      expect(chain['order']).toHaveBeenCalledWith('start_date', { ascending: false });
      expect(chain['limit']).toHaveBeenCalledWith(1);
    });

    it('should return null on Supabase error', async () => {
      // Arrange
      fromMock.mockReturnValue(makeChain({ data: null, error: { message: 'DB error' } }));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      // Act
      const result = await service.loadRecentCancelledEvent('server-1');

      // Assert
      expect(result).toBeNull();
    });
  });
});
