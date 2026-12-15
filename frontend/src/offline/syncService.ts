import { db, LocalSyncQueueItem } from './db';
import { networkService } from './networkService';
import { syncApiService } from '../services/syncApiService';
import { offlineProgressRepository } from './offlineProgressRepository';
import { offlineStudentRepository } from './offlineStudentRepository';

type SyncEventListener = () => void;
const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const BATCH_SIZE = 50;

class SyncService {
  private isProcessing = false;
  private listeners: Set<SyncEventListener> = new Set();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    networkService.subscribe((isOnline) => {
      if (isOnline) void this.processQueue();
    });
    void this.recoverProcessingItems();
  }

  private async recoverProcessingItems(): Promise<void> {
    await db.syncQueue.where('status').equals('PROCESSING').modify({
      status: 'FAILED',
      nextAttemptAt: new Date().toISOString(),
      lastError: 'Recovered after an interrupted synchronization.'
    });
    if (networkService.isOnline()) void this.processQueue();
  }

  public subscribe(listener: SyncEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(): void {
    this.listeners.forEach((listener) => listener());
  }

  public notifyQueueChanged(): void {
    this.notifyListeners();
  }

  public async enqueueAction(actionType: string, payload: any): Promise<string> {
    const queueId = `queue-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const item: LocalSyncQueueItem = {
      id: queueId,
      actionType,
      payload: JSON.stringify(payload),
      createdAt: new Date().toISOString(),
      status: 'PENDING',
      retryCount: 0,
      nextAttemptAt: new Date().toISOString()
    };
    await db.syncQueue.add(item);
    this.notifyListeners();
    if (networkService.isOnline()) void this.processQueue();
    return queueId;
  }

  public async getPendingCount(): Promise<number> {
    return db.syncQueue.where('status').equals('PENDING').or('status').equals('FAILED').count();
  }

  public async getLastSyncTime(): Promise<string | null> {
    const setting = await db.settings.get('last_sync_time');
    return setting?.value ?? null;
  }

  private parsePayload(item: LocalSyncQueueItem): Record<string, any> {
    try { return JSON.parse(item.payload) as Record<string, any>; } catch { return {}; }
  }

  private backoff(retryCount: number): number {
    const cap = Math.min(1000 * (2 ** Math.max(0, retryCount - 1)), MAX_RETRY_DELAY_MS);
    return Math.round(cap * (0.5 + Math.random() * 0.5));
  }

  private async scheduleRetry(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (networkService.isOffline()) return;
    const failed = await db.syncQueue.where('status').equals('FAILED').toArray();
    const pending = await db.syncQueue.where('status').equals('PENDING').toArray();
    const futureDates = [...failed, ...pending]
      .map((item) => item.nextAttemptAt ? Date.parse(item.nextAttemptAt) : Date.now())
      .filter((time) => Number.isFinite(time));
    if (!futureDates.length) return;
    const delay = Math.max(0, Math.min(...futureDates) - Date.now());
    this.retryTimer = setTimeout(() => { void this.processQueue(); }, delay);
  }

  private async markFailed(items: LocalSyncQueueItem[], error: string): Promise<void> {
    for (const item of items) {
      const retryCount = (item.retryCount || 0) + 1;
      await db.syncQueue.update(item.id, {
        status: 'FAILED',
        retryCount,
        nextAttemptAt: new Date(Date.now() + this.backoff(retryCount)).toISOString(),
        lastError: error.slice(0, 500)
      });
    }
  }

  public async processQueue(): Promise<void> {
    if (this.isProcessing || networkService.isOffline()) return;
    this.isProcessing = true;
    let activeBatch: LocalSyncQueueItem[] = [];
    try {
      const now = Date.now();
      const candidates = await db.syncQueue
        .where('status').equals('PENDING').or('status').equals('FAILED').toArray();
      const due = candidates.filter((item) => !item.nextAttemptAt || Date.parse(item.nextAttemptAt) <= now);
      if (!due.length) return;

      // One authenticated sync request may contain only the student's own queue records.
      const studentId = Number(this.parsePayload(due[0]).studentId);
      if (!Number.isFinite(studentId) || studentId <= 0) {
        await db.syncQueue.update(due[0].id, { status: 'REJECTED', lastError: 'Invalid student owner.' });
        return;
      }
      const batch = due.filter((item) => Number(this.parsePayload(item).studentId) === studentId).slice(0, BATCH_SIZE);
      activeBatch = batch;

      for (const item of batch) await db.syncQueue.update(item.id, { status: 'PROCESSING' });
      this.notifyListeners();

      const items = batch.map((item) => {
        const payload = this.parsePayload(item);
        return {
          id: item.id,
          actionType: item.actionType,
          studentId,
          activityId: Number(payload.activityId),
          score: payload.score == null ? undefined : Number(payload.score),
          completedAt: payload.completedAt,
          payload: item.payload
        };
      });

      const response = await syncApiService.sendSyncRequest({ studentId, items });
      const succeeded = new Set(response?.syncedItems || []);
      const results = new Map(response.results?.map(result => [result.id, result]));
      for (const item of batch) {
        const result = results.get(item.id);
        if (!succeeded.has(item.id)) {
          const message = result?.message || 'Server did not acknowledge this action.';
          if (result?.status === 'REJECTED') {
            await db.syncQueue.update(item.id, { status: 'REJECTED', lastError: message });
          } else {
            await this.markFailed([item], message);
          }
          continue;
        }
        const payload = this.parsePayload(item);
        await db.transaction('rw', [db.syncQueue, db.progress, db.xpTransactions, db.students], async () => {
          if (item.actionType !== 'EARN_XP') {
            const progress = await db.progress.get(`${payload.studentId}-${payload.activityId}`);
            if (progress && progress.version === payload.version) await offlineProgressRepository.markProgressSynced(progress.id);
          }
          if (payload.xpTransactionId) {
            const xp = await db.xpTransactions.get(payload.xpTransactionId);
            if (xp && !xp.synced) {
              await db.xpTransactions.update(xp.id, { synced: true });
              await offlineStudentRepository.addXpToCachedProfile(xp.studentId, xp.xp);
            }
          }
          await db.syncQueue.delete(item.id);
        });
      }
      if (succeeded.size > 0) await db.settings.put({ key: 'last_sync_time', value: new Date().toISOString() });
    } catch (error) {
      console.error('Error during auto-sync:', error);
      await this.markFailed(activeBatch, error instanceof Error ? error.message : 'Synchronization failed.');
    } finally {
      this.isProcessing = false;
      this.notifyListeners();
      await this.scheduleRetry();
    }
  }
}

export const syncService = new SyncService();
