import type {
  MemoryClassificationResult,
  MemoryInput,
  MemoryItem,
  MemorySearchResult,
  MemoryStats,
  MemoryType,
} from '../../shared/memoryTypes';
import type { AutomaticMemoryJob, AutomaticMemoryWorkerOptions } from './automaticMemoryWorker';
import { ensureVaultStructure, resolveVaultPath } from './vaultPath';
import { generateMemoryId, MemoryStore } from './memoryStore';
import { SecretSanitizer } from './secretSanitizer';
import { MemoryDeduplicator } from './memoryDeduplicator';
import { MemoryRetriever } from './memoryRetriever';
import { MemoryContextBuilder } from './memoryContextBuilder';
import { MemoryClassifier } from './memoryClassifier';
import { AutomaticMemoryWorker } from './automaticMemoryWorker';
import { sessionMemoryEventFromItem, type SessionMemoryEvent } from './sessionAccumulator';
import { developmentPreview, diagnosticTextHash, isDevelopmentDiagnosticsEnabled } from '../debugDiagnostics';
import crypto from 'node:crypto';
import { isExplicitCorrection, normalizeProjectFact, projectFactIdentity, ProjectSessionContext } from './projectFacts';
import { validateCandidateAgainstUserPolarity } from './polarityGuard';
import { projectEntityOfIdentityRecord } from './projectEntityScope';
import { RuleStore, type RuleAction, type RuleIntent, type RuleMutationResult, type RuleRecord } from './ruleStore';
import { resolveForgetTargets } from './forgetResolver';
import { TombstoneStore, forgottenContentFingerprint, type ForgetTombstone } from './tombstoneStore';
import { DailyMemory } from './dailyMemory';
import { KnowledgeStore } from './knowledgeStore';
import { KnowledgeCompiler } from './knowledgeCompiler';
import { extractSemanticSlot } from './semanticSlot';

export interface MemoryManagerOptions {
  vaultPath?: string;
  apiKey?: string;
  automaticWorkerOptions?: AutomaticMemoryWorkerOptions;
  onAutomaticMemoryStats?: (stats: MemoryStats) => void;
  onMemoryEvent?: (event: SessionMemoryEvent) => void;
}

export interface AutomaticMemoryBatchResult {
  items: MemoryItem[];
  writtenIds: string[];
  supersededIds: string[];
}

export type DurableRuleOperationStatus = 'IDLE' | 'PENDING' | 'SUCCESS' | 'FAILURE';

export interface DurableRuleOperationState {
  status: DurableRuleOperationStatus;
  action?: RuleAction;
  ruleId?: string;
  error?: string;
}

export interface DurableRuleStatusSnapshot {
  activeCount: number;
  pendingCount: number;
  lastOperation: {
    status: 'NONE' | DurableRuleOperationStatus;
    action?: RuleAction;
    ruleId?: string;
    error?: string;
  };
}

export class MemoryManager {
  readonly vaultPath: string;
  private readonly store: MemoryStore;
  private readonly apiKey: string;
  private readonly automaticWorker: AutomaticMemoryWorker;
  private readonly ruleStore: RuleStore;
  private readonly onAutomaticMemoryStats?: (stats: MemoryStats) => void;
  private readonly onMemoryEvent?: (event: SessionMemoryEvent) => void;
  private memoryCache: MemoryItem[] = [];
  private tombstones: ForgetTombstone[] = [];
  private readonly projectContext = new ProjectSessionContext();
  private ruleOperationState: DurableRuleOperationState = { status: 'IDLE' };

  observeProjectContext(text: string): void { this.projectContext.observe(text); }
  resetProjectContext(): void { this.projectContext.reset(); }
  private stats: MemoryStats;

  constructor(options?: MemoryManagerOptions) {
    this.vaultPath = resolveVaultPath(options?.vaultPath);
    this.store = new MemoryStore(this.vaultPath);
    this.ruleStore = new RuleStore(this.vaultPath);
    this.apiKey = options?.apiKey || process.env.GEMINI_API_KEY || '';
    this.onAutomaticMemoryStats = options?.onAutomaticMemoryStats;
    this.onMemoryEvent = options?.onMemoryEvent;
    this.automaticWorker = new AutomaticMemoryWorker(
      (job, attempt, maxAttempts) => this.processAutomaticMemoryJob(job, attempt, maxAttempts),
      options?.automaticWorkerOptions,
    );

    this.stats = {
      vaultPath: this.vaultPath,
      status: 'UNINITIALIZED',
      totalCount: 0,
      lastOperation: 'NONE',
      recalledCount: 0,
      lastMemoryIds: [],
    };
  }

  async initializeVault(): Promise<void> {
    try {
      await ensureVaultStructure(this.vaultPath);
      await this.ruleStore.ensureFile();
      const rules = await this.ruleStore.load();
      if (rules.malformed) {
        console.warn('[MEMORY M4] Rules.md load failed safely; active rules omitted');
      } else {
        const active = rules.rules.filter((rule) => rule.status === 'active').length;
        const archived = rules.rules.filter((rule) => rule.status === 'archived').length;
        console.log(`[RULES] load success active=${active} archived=${archived}`);
        console.log(`[RULES] startup context chars=${this.ruleStore.buildPromptContext().length}`);
      }
      await KnowledgeCompiler.recoverConsistency(this.vaultPath).catch(() => undefined);
      await this.rebuildIndex();
      this.stats.status = 'READY';
    } catch (error) {
      console.error('[MemoryManager] Failed to initialize vault:', error);
      this.stats.status = 'ERROR';
      this.stats.errorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  async rebuildIndex(): Promise<void> {
    try {
      this.tombstones = await TombstoneStore.load(this.vaultPath).catch(() => []);
      this.memoryCache = await this.store.readAllMemories(this.tombstones);
      this.stats.totalCount = this.memoryCache.filter((m) => m.status === 'active').length;
    } catch (error) {
      console.error('[MemoryManager] Failed to rebuild index:', error);
      this.stats.status = 'ERROR';
      this.stats.errorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  getTombstones(): ForgetTombstone[] {
    return [...this.tombstones];
  }

  getStats(): MemoryStats {
    return { ...this.stats };
  }

  listActive(): MemoryItem[] {
    return this.memoryCache.filter((m) => m.status === 'active');
  }

  listRecent(limit: number = 10): MemoryItem[] {
    return this.listActive()
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, limit);
  }

  recall(query: string, maxResults?: number): MemorySearchResult[] {
    const results = MemoryRetriever.search(query, this.memoryCache, { maxResults });
    const filtered = this.tombstones.length > 0
      ? results.filter((r) => {
          if (r.item.filePath?.startsWith('70 Daily') || (r.item.type === 'episodic' && r.item.id.startsWith('daily:'))) {
            return true;
          }
          if (r.item.filePath?.startsWith('80 Knowledge') || r.item.id.startsWith('knowledge:')) {
            return true;
          }
          return !TombstoneStore.matchesTombstone(r.item, this.tombstones);
        })
      : results;
    this.stats.lastOperation = 'RECALL';
    this.stats.recalledCount = filtered.length;
    this.stats.lastMemoryIds = filtered.map((r) => r.item.id);
    return filtered;
  }


  search(query: string): MemorySearchResult[] {
    return this.recall(query);
  }

  buildContext(query?: string): string {
    let selectedMemories: MemoryItem[];

    if (query && query.trim()) {
      const searchResults = this.recall(query);
      selectedMemories = searchResults.map((r) => r.item);
    } else {
      // Zero startup memory budget: all durable facts are retrieved on demand.
      return '';
    }

    return MemoryContextBuilder.build(selectedMemories);
  }

  buildHotMemoryContext(): string {
    const active = this.tombstones.length > 0
      ? this.listActive().filter((m) => !TombstoneStore.matchesTombstone(m, this.tombstones))
      : this.listActive();
    return MemoryContextBuilder.buildHotMemory(active);
  }

  buildActiveRulesContext(): string {
    return this.ruleStore.buildPromptContext();
  }

  listRules(): RuleRecord[] {
    return this.ruleStore.listAll();
  }

  getRuleLoadStatus(): { malformed: boolean; error?: string } {
    return this.ruleStore.getLoadStatus();
  }

  getRuleOperationState(): DurableRuleOperationState {
    return { ...this.ruleOperationState };
  }

  /** Authoritative state for rules_list; PENDING exists only during a real mutation. */
  getRuleStatus(): DurableRuleStatusSnapshot {
    const state = this.ruleOperationState;
    return {
      activeCount: this.ruleStore.listActive().length,
      pendingCount: state.status === 'PENDING' ? 1 : 0,
      lastOperation: {
        status: state.status === 'IDLE' ? 'NONE' : state.status,
        ...(state.action ? { action: state.action } : {}),
        ...(state.ruleId ? { ruleId: state.ruleId } : {}),
        ...(state.error ? { error: state.error } : {}),
      },
    };
  }

  async applyRuleIntent(intent: RuleIntent): Promise<RuleMutationResult> {
    this.ruleOperationState = { status: 'PENDING', action: intent.action };
    try {
      const result = await this.ruleStore.apply(intent);
      if (result.ok) {
        this.ruleOperationState = {
          status: 'SUCCESS',
          action: intent.action,
          ruleId: result.rule?.id,
        };
        if (result.changed) {
          if (intent.action === 'remove') {
            console.log(`[RULES] archived id=${result.rule?.id || 'unknown'}`);
          } else if (intent.action === 'update') {
            console.log(`[RULES] update id=${result.rule?.id || 'unknown'}`);
          } else if (intent.action === 'add') {
            console.log(`[RULES] add id=${result.rule?.id || 'unknown'}`);
          }
          console.log('[RULES] write success=true');
          console.log(`[RULES] active=${this.ruleStore.listActive().length}`);
          console.log(`[MEMORY M4] rule operation succeeded: action=${intent.action} changed=${result.changed}`);
        } else if (intent.action === 'list') {
          console.log(`[RULES] list active=${result.rules?.length ?? 0}`);
        }
      } else {
        const reason = (result.error || 'unknown').replace(/[\r\n]+/gu, ' ').slice(0, 160);
        this.ruleOperationState = { status: 'FAILURE', action: intent.action, error: reason };
        console.warn('[RULES] operation failed safely');
        console.warn(`[RULES] reason=${reason}`);
        console.warn(`[MEMORY M4] rule ${intent.action} failed safely`);
      }
      return result;
    } catch (error: unknown) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/gu, ' ').slice(0, 160);
      this.ruleOperationState = { status: 'FAILURE', action: intent.action, error: reason };
      console.warn('[RULES] operation failed safely');
      console.warn(`[RULES] reason=${reason}`);
      console.warn(`[MEMORY M4] rule ${intent.action} failed safely`);
      return { ok: false, changed: false, error: 'RuleStore operation failed safely.' };
    }
  }

  /**
   * Runs only the cheap local gate on the Live turn path, then hands the
   * sanitized candidate to the sequential background worker. This method is
   * intentionally synchronous so the audio response path never awaits memory.
   */
  enqueueAutomaticTurn(
    userText: string,
    assistantText: string,
    turnId?: string | number,
    finalizedTranscriptHash?: string,
  ): boolean {
    const projectEntity = this.projectContext.observe(userText);
    const candidate = MemoryClassifier.automaticCandidate(userText || '');
    console.log(`[MEMORY M1] prefilter: ${candidate.plausible ? 'CLASSIFY' : 'SKIP'}`);
    console.log(`[MEMORY M1] reason: ${candidate.reason}`);
    if (!candidate.plausible) return false;

    const cleanUser = SecretSanitizer.sanitize(userText.trim()).slice(0, 6000);
    const cleanAssistant = SecretSanitizer.sanitize(assistantText.trim()).slice(0, 6000);
    if (!cleanUser) return false;

    if (isDevelopmentDiagnosticsEnabled()) {
      const sourceHash = finalizedTranscriptHash || diagnosticTextHash(userText);
      const jobHash = diagnosticTextHash(cleanUser);
      console.log(`[MEMORY DEBUG] memory job: turn=${String(turnId ?? 'unknown')} transcript_hash=${sourceHash} memory_job_hash=${jobHash} input=${developmentPreview(cleanUser)}`);
    }

    const stableTurnKey = turnId === undefined
      ? `automatic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : `turn-${String(turnId)}`;

    return this.automaticWorker.enqueue({
      key: stableTurnKey,
      userText: cleanUser,
      assistantText: cleanAssistant,
      turnId,
      projectEntity,
      correction: isExplicitCorrection(userText),
    });
  }

  async shutdownAutomaticMemoryWorker(): Promise<void> {
    await this.automaticWorker.close({ drain: true });
  }

  async waitForAutomaticMemoryIdle(): Promise<void> {
    await this.automaticWorker.waitForIdle();
  }

  async remember(input: MemoryInput): Promise<MemoryItem | null> {
    input = normalizeProjectFact(input, projectFactIdentity(input)?.entity, input.tags?.includes('correction'));
    console.log('[REAL MEMORY] remember() entered');
    const cleanContent = SecretSanitizer.sanitize(input.content.trim());
    if (!cleanContent) {
      console.log(`[MEMORY] remember() — content empty after sanitization, aborting`);
      return null;
    }

    // Relearn barrier: automatic memory may not silently re-create a project
    // whose entity the user forgot. (Explicit writes keep existing behavior.)
    if (input.source === 'automatic' && TombstoneStore.bindsForgottenProjectEntity(input, this.tombstones)) {
      console.log('[MEMORY] remember() rejected: automatic fact for a forgotten project entity');
      return null;
    }

    const cleanSubject = SecretSanitizer.sanitize(input.subject?.trim() || cleanContent.slice(0, 40));
    const cleanContext = input.context ? SecretSanitizer.sanitize(input.context.trim()) : undefined;
    const type: MemoryType = input.type || this.inferType(cleanSubject, cleanContent);

    const now = new Date().toISOString();
    const candidate: MemoryInput = {
      type,
      subject: cleanSubject,
      content: cleanContent,
      context: cleanContext,
      confidence: input.confidence ?? 0.9,
      tags: input.tags ?? [],
      source: input.source ?? 'explicit',
    };

    // Deduplication & Superseding
    const dedup = MemoryDeduplicator.evaluate(candidate, this.memoryCache);

    if (dedup.action === 'duplicate') {
      console.log(`[MEMORY] dedup: duplicate of ${dedup.existingItem.id}, updating timestamp`);
      dedup.existingItem.updatedAt = now;
      if (candidate.type === 'project' && candidate.tags?.includes('correction')) {
        dedup.existingItem.tags = [...new Set([...dedup.existingItem.tags, ...candidate.tags])];
      }
      await this.store.writeMemory(dedup.existingItem);
      this.stats.lastOperation = 'UPDATE';
      this.stats.lastMemoryIds = [dedup.existingItem.id];
      this.emitMemoryEvent(sessionMemoryEventFromItem('memory_updated', dedup.existingItem));
      return dedup.existingItem;
    }

    const supersededIds: string[] = [];
    if (dedup.action === 'supersede') {
      // Mark old item as superseded
      const oldItem = dedup.supersededItem;
      console.log(`[MEMORY] dedup: superseding ${oldItem.id}`);
      oldItem.status = 'superseded';
      oldItem.updatedAt = now;
      await this.store.archiveMemory(oldItem);
      supersededIds.push(oldItem.id);
    }

    // Create new memory item
    const newItem: MemoryItem = {
      id: generateMemoryId(),
      type,
      subject: cleanSubject,
      content: cleanContent,
      context: cleanContext,
      createdAt: now,
      updatedAt: now,
      status: 'active',
      confidence: candidate.confidence ?? 0.9,
      tags: candidate.tags ?? [],
      source: candidate.source ?? 'explicit',
    };

    console.log(`[MEMORY] memory id: ${newItem.id}`);
    console.log(`[MEMORY] resolved vault path: ${this.vaultPath}`);
    await this.store.writeMemory(newItem);
    console.log(`[MEMORY] writing file: ${newItem.filePath}`);

    // Verify the file actually landed on disk
    const { existsSync } = await import('node:fs');
    const absPath = (await import('node:path')).join(this.vaultPath, newItem.filePath || '');
    const fileVerified = existsSync(absPath);
    console.log(`[MEMORY] write success: ${fileVerified}`);
    console.log(`[MEMORY] file exists after write: ${fileVerified} (${absPath})`);

    // Update in-memory index
    this.memoryCache = this.memoryCache.filter((m) => m.id !== newItem.id);
    this.memoryCache.push(newItem);

    this.stats.lastOperation = 'WRITE';
    this.stats.totalCount = this.memoryCache.filter((m) => m.status === 'active').length;
    this.stats.lastMemoryIds = [newItem.id];
    this.emitMemoryEvent(sessionMemoryEventFromItem('memory_written', newItem, supersededIds));

    return newItem;
  }

  async forget(queryOrId: string): Promise<{ success: boolean; forgottenIds: string[] }> {
    const cleanQuery = queryOrId.trim();
    if (!cleanQuery) return { success: false, forgottenIds: [] };

    // Use conservative scoped target resolution (retrieval ranking is never deletion authority)
    const resolution = resolveForgetTargets(cleanQuery, this.memoryCache);
    if (!resolution.matched || resolution.targetItems.length === 0) {
      console.log(`[MEMORY] forget failed: reason=${resolution.reason} query="${cleanQuery}"`);
      return { success: false, forgottenIds: [] };
    }

    const forgottenIds: string[] = [];
    for (const item of resolution.targetItems) {
      await this.store.deleteMemory(item);
      this.memoryCache = this.memoryCache.filter((m) => m.id !== item.id);
      forgottenIds.push(item.id);
    }

    // Durable Privacy Barrier: construct and save tombstone
    const targetSlot = extractSemanticSlot(resolution.targetItems[0] || cleanQuery);
    const slotKey = resolution.slotKey || targetSlot?.slotKey || 'forgotten_slot';
    const slotTokens = resolution.slotTokens || targetSlot?.slotTokens || [];
    const values: string[] = [...(resolution.values || [])];
    if (targetSlot?.value && !values.includes(targetSlot.value)) {
      values.push(targetSlot.value);
    }
    for (const item of resolution.targetItems) {
      const s = extractSemanticSlot(item);
      if (s?.value && !values.includes(s.value)) {
        values.push(s.value);
      }
    }

    const tombstone: ForgetTombstone = {
      id: `tomb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      slotKey,
      slotTokens,
      values,
      sourceItemIds: [...forgottenIds],
      subject: resolution.targetItems[0]?.subject,
      forgottenAt: new Date().toISOString(),
      query: cleanQuery,
      contentFingerprints: resolution.targetItems.map((item) => forgottenContentFingerprint(item.content)),
    };
    // Entity scope only when exactly one project IDENTITY record is forgotten;
    // any fact about a project (stage, milestone, detail) stays fact-scoped.
    const projectEntity = resolution.targetItems.length === 1
      ? projectEntityOfIdentityRecord(resolution.targetItems[0]!)
      : undefined;
    tombstone.scope = projectEntity ? 'project_entity' : 'fact';
    if (projectEntity) tombstone.projectEntity = projectEntity;

    await TombstoneStore.addTombstone(this.vaultPath, tombstone);
    this.tombstones.push(tombstone);
    this.reFilterCacheAfterForget();

    this.stats.lastOperation = 'DELETE';
    this.stats.totalCount = this.memoryCache.filter((m) => m.status === 'active').length;
    this.stats.lastMemoryIds = forgottenIds;
    this.emitMemoryEvent({ kind: 'memory_forgotten', forgottenIds: [...forgottenIds] });

    return { success: forgottenIds.length > 0, forgottenIds };
  }

  private reFilterCacheAfterForget(): void {
    const activeTombstones = this.tombstones;
    if (activeTombstones.length === 0) return;

    const nextCache: MemoryItem[] = [];
    for (const item of this.memoryCache) {
      if (item.filePath?.startsWith('70 Daily') || (item.type === 'episodic' && item.id.startsWith('daily:'))) {
        const filtered = DailyMemory.filterDailyContent(item.content, activeTombstones);
        if (!filtered) continue;
        nextCache.push({ ...item, content: filtered });
      } else if (item.filePath?.startsWith('80 Knowledge') || item.id.startsWith('knowledge:')) {
        const filtered = KnowledgeStore.filterKnowledgeContent(item.content, activeTombstones);
        if (!filtered) continue;
        nextCache.push({ ...item, content: filtered });
      } else {
        if (TombstoneStore.matchesTombstone(item, activeTombstones)) {
          continue;
        }
        nextCache.push(item);
      }
    }
    this.memoryCache = nextCache;
  }

  async evaluateAndRememberTurn(userText: string, assistantText: string): Promise<MemoryItem | null> {
    const batch = await this.evaluateAndRememberTurnBatch(userText, assistantText);
    return batch.items[0] ?? null;
  }

  async evaluateAndRememberTurnBatch(userText: string, assistantText: string): Promise<AutomaticMemoryBatchResult> {
    const classification = await MemoryClassifier.evaluateTurn(userText, assistantText, this.apiKey);
    return this.persistClassification(classification, this.projectContext.observe(userText), isExplicitCorrection(userText), userText);
  }

  private async processAutomaticMemoryJob(job: AutomaticMemoryJob, attempt: number, maxAttempts: number): Promise<void> {
    const label = String(job.turnId ?? job.key).replace(/[^\w.-]/gu, '_').slice(0, 80);
    const classifierStartedAt = Date.now();
    console.log(`[MEMORY PERF] classifier started: turn=${label}`);

    let classification: MemoryClassificationResult;
    try {
      classification = await MemoryClassifier.evaluateTurn(
        job.userText,
        job.assistantText,
        this.apiKey,
        { prefiltered: true, throwOnApiError: true, attempt, maxAttempts },
      );
    } finally {
      console.log(`[MEMORY PERF] classifier finished: turn=${label} ${Date.now() - classifierStartedAt} ms`);
    }

    const writeStartedAt = Date.now();
    try {
      const batch = await this.persistClassification(classification, job.projectEntity, job.correction, job.userText);
      if (batch.items.length > 0) {
        console.log(`[MEMORY] automatic worker accepted memories: ${batch.items.length}`);
        this.onAutomaticMemoryStats?.(this.getStats());
      }
    } finally {
      console.log(`[MEMORY PERF] write finished: turn=${label} ${Date.now() - writeStartedAt} ms`);
    }
  }

  private async persistClassification(classification: MemoryClassificationResult, projectEntity?: string, correction = false, userText = ''): Promise<AutomaticMemoryBatchResult> {
    const proposed = classification.memories?.length
      ? classification.memories
      : (classification.shouldRemember ? [classification] : []);
    // Never trust a model candidate whose polarity contradicts the user's own words.
    const candidates = proposed.filter((candidate) => {
      const decision = validateCandidateAgainstUserPolarity(userText, candidate);
      if (!decision.allowed) console.log(`[MEMORY M1] candidate rejected: type=${candidate.type} reason=${decision.reason}`);
      return decision.allowed;
    });
    console.log(`[MEMORY M1] accepted memories: ${candidates.length}`);

    if (candidates.length === 0) {
      console.log('[MEMORY M1] written IDs: []');
      console.log('[MEMORY M1] superseded IDs: []');
      return { items: [], writtenIds: [], supersededIds: [] };
    }

    const items: MemoryItem[] = [];
    const supersededIds = new Set<string>();

    for (const candidate of candidates) {
      const activeBefore = new Set(this.listActive().map((item) => item.id));
      const item = await this.remember(normalizeProjectFact({
        type: candidate.type,
        subject: candidate.subject,
        content: candidate.memory,
        context: candidate.context,
        confidence: candidate.confidence,
        tags: candidate.tags,
        source: 'automatic',
      }, projectEntity, correction));

      if (!item) continue;
      items.push(item);

      const activeAfter = new Set(this.listActive().map((activeItem) => activeItem.id));
      for (const id of activeBefore) {
        if (!activeAfter.has(id)) supersededIds.add(id);
      }
    }

    const writtenIds = items.map((item) => item.id);
    const superseded = [...supersededIds];
    console.log(`[MEMORY M1] written IDs: ${JSON.stringify(writtenIds)}`);
    console.log(`[MEMORY M1] superseded IDs: ${JSON.stringify(superseded)}`);

    return { items, writtenIds, supersededIds: superseded };
  }

  private inferType(subject: string, content: string): MemoryType {
    const combined = `${subject} ${content}`.toLowerCase();
    if (
      combined.includes('adım') ||
      combined.includes('ismim') ||
      combined.includes('adımı') ||
      combined.includes('benim adım') ||
      combined.includes('kodum') ||
      combined.includes('anahtarım') ||
      combined.includes('şifrem') ||
      combined.includes('numaram') ||
      combined.includes('hesabım') ||
      combined.includes('kartım') ||
      combined.includes('telefonum') ||
      combined.includes('adresim') ||
      combined.includes('epostam') ||
      combined.includes('mailim') ||
      combined.includes('profilim') ||
      combined.includes('kullanıcı') ||
      combined.includes('yaşım') ||
      combined.includes('okuyorum') ||
      combined.includes('öğrenci') ||
      combined.includes('mezun') ||
      combined.includes('çalışıyorum') ||
      combined.includes('mesleğim') ||
      combined.includes('yaşıyorum') ||
      combined.includes('nereliyim') ||
      combined.includes('my name is') ||
      combined.includes('i am') ||
      combined.includes('i live in') ||
      combined.includes('my ')
    ) {
      return 'profile';
    }
    if (combined.includes('karar') || combined.includes('artık') || combined.includes('seçtik') || combined.includes('kullanacağız')) {
      return 'decision';
    }
    if (combined.includes('proje') || combined.includes('versiyon') || combined.includes('arvex') || combined.includes('aşama')) {
      return 'project';
    }
    if (combined.includes('tercih') || combined.includes('severim') || combined.includes('sever') || combined.includes('istiyorum') || combined.includes('istiyor') || combined.includes('favori')) {
      return 'preference';
    }
    if (combined.includes('yapılacak') || combined.includes('görev') || combined.includes('todo') || combined.includes('alınacak')) {
      return 'task';
    }
    return 'profile';
  }

  private emitMemoryEvent(event: SessionMemoryEvent): void {
    try {
      this.onMemoryEvent?.(event);
    } catch (error) {
      // Consolidation observation is advisory and must never affect M1 writes.
      console.warn('[MEMORY M2] memory event observer failed safely');
      if (isDevelopmentDiagnosticsEnabled() && error instanceof Error) {
        console.warn(`[MEMORY M2] observer error type=${error.name}`);
      }
    }
  }
}
