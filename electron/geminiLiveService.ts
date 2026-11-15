import fsSync from 'node:fs';
import path from 'node:path';
import {
  ActivityHandling,
  FunctionResponseScheduling,
  GoogleGenAI,
  Modality,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import { ARVEX_CONFIG, type ArvexStatus } from '../shared/arvexConfig';
import { buildLanguageLockedSystemInstruction } from '../shared/languageConfig';
import type { AudioChunkMessage, ErrorMessage, TranscriptMessage, MemoryStats, ActionHudMessage } from '../shared/ipcChannels';
import { LanguageMode } from './languageMode';
import { MemoryManager } from './memory';
import { MemoryClassifier } from './memory/memoryClassifier';
import { normalizeExplicitRemember } from './memory/explicitRemember';
import { parseRuleIntent, type RuleIntent, type RuleMutationResult } from './memory/ruleStore';
import { MEMORY_TOOLS } from './memory/memoryTools';
import {
  BRAIN_TOOLS,
  BrainRouter,
  type BrainDelegateResponse,
  type BrainJob,
  type BrainRoute,
} from './brain';
import { ACTION_TOOLS } from './actionTools';
import { parseConfirmationIntent } from './actions/confirmationIntent';
import type { ActionRuntimeFacade } from './actions/actionRuntime';
import type { ExecuteOutcome } from './actions/actionRouter';
import type { ActionId, SkillId } from './actions/actionTypes';
import {
  developmentPreview,
  diagnosticTextHash,
  isDevelopmentDiagnosticsEnabled,
} from './debugDiagnostics';

export interface GeminiLiveEvents {
  onStatus: (status: ArvexStatus) => void;
  onAudio: (chunk: AudioChunkMessage) => void;
  onClearAudio: () => void;
  onTranscript: (transcript: TranscriptMessage) => void;
  onError: (error: ErrorMessage) => void;
  onMemoryStats?: (stats: MemoryStats) => void;
  onActionHud?: (hud: ActionHudMessage | null) => void;
  /** Observational hook only; it is synchronous and never awaited by Live. */
  onUserTurnFinalized?: (event: { turnId: number; text: string; isRuleIntent?: boolean; isActionIntent?: boolean }) => void;
  onActionCommandTurn?: (event: { turnId: number; text?: string }) => void;
}

type LiveClient = Pick<GoogleGenAI, 'live'>;

export interface GeminiLiveServiceOptions {
  clientFactory?: (apiKey: string) => LiveClient;
  brainRouter?: BrainRouter;
  actionRuntime?: ActionRuntimeFacade;
  recoveryBackoffMs?: readonly number[];
  maxRecoveryAttempts?: number;
  responseWatchdogMs?: number;
  /** Grace period used when Live omits inputTranscription.finished. */
  inputFinalizationGraceMs?: number;
  /** Test-only escape hatch; production keeps the conservative 10s floor. */
  allowShortWatchdogForTests?: boolean;
}

function messageFromUnknown(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function appendTranscriptChunk(existing: string, incoming: string): string {
  const chunk = incoming.trim();
  if (!chunk) return existing;
  if (!existing) return chunk;
  if (chunk === existing || existing.endsWith(chunk)) return existing;
  if (chunk.startsWith(existing)) return chunk;
  return `${existing} ${chunk}`.replace(/\s+/gu, ' ').trim();
}

type LiveToolResponse =
  | { error: string }
  | { output: { context: string; found: boolean } }
  | {
    output: {
      rules: Array<{ id: string; slot: string; text: string }>;
      found: boolean;
      operationStatus?: string;
      activeCount?: number;
      pendingCount?: number;
      lastOperation?: { status: string; action?: string; ruleId?: string; error?: string };
    };
  }
  | {
    output: BrainDelegateResponse | {
      status: string;
      route: BrainRoute;
      elapsedMs: number;
      query?: string;
      message?: string;
    };
  }
  | {
    output: {
      actionId?: string;
      status: string;
      confirmationRequired: boolean;
      preview?: string;
      message?: string;
      success?: boolean;
      result?: string;
      output?: unknown;
    };
  };

type UserTurnFinalizationReason = 'explicit' | 'fallback';

export class GeminiLiveService {
  private session: Session | null = null;
  private connecting: Promise<void> | null = null;
  private connectionGeneration = 0;
  private reconnectAfterTurn = false;
  private readonly clientFactory: (apiKey: string) => LiveClient;
  private readonly recoveryBackoffMs: readonly number[];
  private readonly maxRecoveryAttempts: number;
  private readonly responseWatchdogMs: number;
  private readonly inputFinalizationGraceMs: number;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private responseWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private inputFinalizationTimer: ReturnType<typeof setTimeout> | null = null;
  private brainDelegationTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempts = 0;
  private intentionallyDisconnected = true;
  private waitingForModelResponse = false;
  private modelTurnStarted = false;
  private readonly languageMode = new LanguageMode();
  private readonly memoryManager: MemoryManager;
  private readonly brainRouter: BrainRouter;
  private readonly actionRuntime?: ActionRuntimeFacade;
  public pendingAction: {
    actionId: ActionId;
    skillId: SkillId;
    fingerprint: string;
    preview: string;
    expiresAt: number | null;
  } | null = null;
  public pendingActionProposalPromise: Promise<void> | null = null;
  public pendingActionExecutionPromise: Promise<ExecuteOutcome | null> | null = null;
  public activeBrainJob: BrainJob | null = null;
  public pendingBrainDelegatePromise: Promise<void> | null = null;
  private currentStatus: ArvexStatus = 'IDLE';
  private isAudioPlaying = false;
  private audioOutputPlayingUntil = 0;
  private brainResultDeliveryInProgress = false;
  private isStatusOnlyTurn = false;
  private isCancelTurn = false;
  private isActionConfirmationTurn = false;
  private isActionCommandTurn = false;
  private actionCommandTurnId: number | null = null;
  private readonly events: GeminiLiveEvents;
  private readonly apiKey: string;
  private currentUserTranscriptBuffer = '';
  private currentInterimTranscript = '';
  private turnMemoryProcessed = false;
  private lastUserTurnText = '';
  private currentOutputTurnText = '';
  private isExplicitTurn = false;
  private isRuleTurn = false;
  private isRuleListTurn = false;
  private pendingMemoryWrite: Promise<unknown> | null = null;
  /**
   * Exact canonical ID of the latest successful EXPLICIT remember in this Live
   * session. It is the only authority for deictic forget ("bunu sil"); no
   * search, recall ranking or recency guess may stand in for it. It survives
   * the reconnect after an explicit write and is cleared on disconnect.
   */
  private lastExplicitMemoryId: string | null = null;
  private lastExplicitMemoryEpoch = 0;
  private explicitMemoryChain: Promise<unknown> = Promise.resolve();
  private pendingRuleOperation: Promise<RuleMutationResult> | null = null;
  private ruleRefreshPending = false;
  private ruleRefreshStarted = false;
  private rulesRefreshSafe = false;
  private readonly recentRuleIntentKeys = new Map<string, number>();
  private transcriptTurnSequence = 0;
  private activeTranscriptTurnId: number | null = null;
  private lastFinalizedTurnId = 0;
  private lastFinalizedTranscriptHash: string | null = null;
  private finalizedTranscriptAt: number | null = null;
  private firstAudioLoggedForTurn = false;
  private audioTurnSequence = 0;
  private interruptedResponse = false;
  private currentInputTranscriptFinished = false;
  private inputTurnStartedAt: number | null = null;
  private lastInputTranscriptAt: number | null = null;
  private generationCompleteSeen = false;
  private serverTurnCompleteSeen = false;
  private turnCompletionHandled = false;
  private finalizationReason: UserTurnFinalizationReason | null = null;
  private lastFinalizationReason: UserTurnFinalizationReason | null = null;
  private lastFinalizedUserText = '';
  private lastTurnMismatch: { expected: number; received: number } | null = null;

  constructor(
    apiKey: string,
    events: GeminiLiveEvents,
    memoryManager: MemoryManager,
    options: GeminiLiveServiceOptions = {},
  ) {
    this.apiKey = apiKey;
    this.events = events;
    this.memoryManager = memoryManager;
    this.brainRouter = options.brainRouter ?? new BrainRouter({ memoryManager: this.memoryManager });
    this.actionRuntime = options.actionRuntime;
    this.clientFactory = options.clientFactory ?? (() => new GoogleGenAI({ apiKey: this.apiKey }));
    this.recoveryBackoffMs = options.recoveryBackoffMs ?? [500, 1500, 3000];
    this.maxRecoveryAttempts = Math.max(1, options.maxRecoveryAttempts ?? 3);
    const requestedWatchdogMs = options.responseWatchdogMs ?? 15_000;
    this.responseWatchdogMs = options.allowShortWatchdogForTests
      ? Math.max(1, requestedWatchdogMs)
      : Math.max(10_000, requestedWatchdogMs);
    this.inputFinalizationGraceMs = Math.max(20, Math.floor(options.inputFinalizationGraceMs ?? 180));
  }

  async connect(): Promise<void> {
    if (this.session) return;
    if (this.connecting) return this.connecting;

    this.intentionallyDisconnected = false;
    this.cancelRecoveryTimer();
    this.recoveryAttempts = 0;
    this.emitStatus('THINKING');
    this.connecting = this.openSession();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async openSession(isRecoveryAttempt = false): Promise<void> {
    const generation = ++this.connectionGeneration;

    try {
      const client = this.clientFactory(this.apiKey);
      const activeLanguage = this.languageMode.snapshot.activeLanguage;
      const hotMemoryContext = this.memoryManager.buildHotMemoryContext();
      // Keep the proven Live test doubles/backward-compatible service seam
      // valid while the M4 rules context remains an optional side block.
      const activeRulesContext = (this.memoryManager as MemoryManager & {
        buildActiveRulesContext?: () => string;
      }).buildActiveRulesContext?.() ?? '';
      console.log(`[MEMORY] startup hot context injected: ${JSON.stringify(hotMemoryContext)} (${hotMemoryContext.length} chars; deep memory_recall remains on-demand)`);
      if (hotMemoryContext) {
        console.log(`[MEMORY] hot context preview: "${hotMemoryContext.slice(0, 300).replace(/\n/g, '\\n')}..."`);
      }
      if (activeRulesContext) {
        console.log(`[MEMORY M4] active rules context injected: ${activeRulesContext.length} chars`);
      }
      this.events.onMemoryStats?.(this.memoryManager.getStats());

      const newSession = await client.live.connect({
        model: ARVEX_CONFIG.model,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            languageCode: activeLanguage,
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: ARVEX_CONFIG.voice },
            },
          },
          realtimeInputConfig: {
            activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
          },
          systemInstruction: buildLanguageLockedSystemInstruction(activeLanguage, hotMemoryContext, activeRulesContext),
          tools: [...MEMORY_TOOLS, ...BRAIN_TOOLS, ...ACTION_TOOLS],
        },
        callbacks: {
          onopen: () => {
            if (generation !== this.connectionGeneration) return;
            this.logLive('session opened');
            this.emitStatus('LISTENING');
          },
          onmessage: (message) => {
            if (generation === this.connectionGeneration) this.handleMessage(message);
          },
          onerror: (event) => {
            if (generation !== this.connectionGeneration) return;
            const detail = event.error ? messageFromUnknown(event.error) : event.message;
            const message = detail || 'Gemini Live bağlantısında bir hata oluştu.';
            this.logLiveError('GEMINI_CONNECTION', message);
            this.handleBrokenSession(generation, 'GEMINI_CONNECTION', message);
          },
          onclose: (event) => {
            if (generation !== this.connectionGeneration) return;
            const message = event.reason || `Gemini Live oturumu kapandı (kod ${event.code}).`;
            this.logLiveClose(event.code, message);
            this.handleBrokenSession(generation, 'GEMINI_CLOSED', message);
          },
        },
      });

      if (generation !== this.connectionGeneration) {
        newSession.close();
        return;
      }
      this.session = newSession;
      if (!isRecoveryAttempt) this.recoveryAttempts = 0;
      this.emitStatus('LISTENING');
    } catch (error) {
      if (generation !== this.connectionGeneration) return;
      this.session = null;
      const message = messageFromUnknown(error);
      this.logLiveError('GEMINI_CONNECT_FAILED', message);
      if (!isRecoveryAttempt) this.fail('GEMINI_CONNECT_FAILED', message);
      throw error;
    }
  }

  private emitStatus(status: ArvexStatus): void {
    this.currentStatus = status;
    this.events.onStatus(status);
  }

  private emitActionHud(msg: ActionHudMessage | null): void {
    try {
      this.events.onActionHud?.(msg);
    } catch (error) {
      console.warn('[ACTION HUD] emission failed safely:', error);
    }
  }

  public setAudioPlaying(playing: boolean): void {
    this.isAudioPlaying = playing;
    if (!playing) {
      this.audioOutputPlayingUntil = 0;
      if (this.currentStatus === 'SPEAKING') {
        this.emitStatus(this.activeBrainJob && this.activeBrainJob.status === 'running'
          ? 'THINKING'
          : 'IDLE');
      }
    }
  }

  public isAudioOutputActive(): boolean {
    return this.isAudioPlaying
      || this.currentStatus === 'SPEAKING'
      || Date.now() < this.audioOutputPlayingUntil;
  }

  private recordOutputAudioEmitted(base64Data: string): void {
    const rawBytes = Math.floor((base64Data.length * 3) / 4);
    // At 24000Hz 16-bit mono = 48000 bytes/sec
    const durationMs = Math.max(50, Math.round((rawBytes / 48000) * 1000));
    const now = Date.now();
    this.audioOutputPlayingUntil = Math.max(now, this.audioOutputPlayingUntil) + durationMs;
  }

  sendPcm(pcm: ArrayBuffer): void {
    if (!this.session || pcm.byteLength === 0) return;

    try {
      const data = Buffer.from(pcm).toString('base64');
      this.session.sendRealtimeInput({
        audio: { data, mimeType: ARVEX_CONFIG.inputMimeType },
      });
    } catch (error) {
      const message = messageFromUnknown(error);
      this.logLiveError('AUDIO_SEND_FAILED', message);
      this.handleBrokenSession(this.connectionGeneration, 'AUDIO_SEND_FAILED', message);
    }
  }

  /**
   * Gives a completed-but-not-yet-quiet user turn one last synchronous
   * finalization opportunity before the shutdown coordinator disconnects the
   * Live socket. Interim-only input is deliberately left unfinalized.
   */
  finalizePendingUserTurnForShutdown(): void {
    if (this.turnMemoryProcessed || !this.currentUserTranscriptBuffer.trim()) return;
    if (!this.generationCompleteSeen && !this.serverTurnCompleteSeen) return;
    this.intentionallyDisconnected = true;
    this.reconnectAfterTurn = false;
    this.cancelInputFinalizationTimer();
    if (this.finalizeUserTurn('shutdown')) this.processCompletedModelTurn();
  }

  disconnect(): void {
    const currentSession = this.session;
    this.intentionallyDisconnected = true;
    this.cancelRecoveryTimer();
    this.cancelResponseWatchdog();
    this.cancelBrainDelegationTimer();
    this.cancelActiveBrainJob('Disconnect');
    this.cancelInputFinalizationTimer();
    this.connectionGeneration += 1;
    this.session = null;
    this.reconnectAfterTurn = false;
    this.recoveryAttempts = 0;
    this.lastExplicitMemoryId = null;
    this.lastExplicitMemoryEpoch += 1;
    this.pendingAction = null;
    this.pendingActionProposalPromise = null;
    this.pendingActionExecutionPromise = null;
    this.emitActionHud(null);
    this.resetTurnState();
    this.pendingRuleOperation = null;
    this.ruleRefreshPending = false;
    this.ruleRefreshStarted = false;
    this.isAudioPlaying = false;
    this.audioOutputPlayingUntil = 0;
    this.brainResultDeliveryInProgress = false;
    this.isStatusOnlyTurn = false;
    this.isCancelTurn = false;
    if (currentSession) {
      try {
        currentSession.sendRealtimeInput({ audioStreamEnd: true });
        currentSession.close();
      } catch {
        // The socket may already be closed; cleanup still continues locally.
      }
    }
    this.events.onClearAudio();
    this.emitStatus('IDLE');
    this.logLive('close: intentional disconnect');
  }

  private finalizeUserTurn(trigger: string): boolean {
    if (this.turnMemoryProcessed) return true;

    // An explicit input-transcription final is preferred. When Gemini omits
    // it, this method is called only after generation/turn completion and the
    // bounded quiet-period fallback has elapsed. An interim-only fragment
    // therefore still cannot create a durable operation.
    if (!this.currentInputTranscriptFinished
      && !this.generationCompleteSeen
      && !this.serverTurnCompleteSeen) {
      this.logLive(`user turn finalization deferred: input transcript not finished trigger=${trigger}`);
      return false;
    }

    const rawText = this.currentUserTranscriptBuffer.trim();
    if (!rawText) return false;

    const isCancel = Boolean((this.activeBrainJob && this.activeBrainJob.status === 'running' && BrainRouter.isCancelRequest(rawText)) || this.isCancelTurn);
    const isStatus = Boolean(this.activeBrainJob && this.activeBrainJob.status === 'running' && BrainRouter.isStatusQuery(rawText));

    if (isCancel) {
      this.isCancelTurn = true;
      if (this.activeBrainJob) {
        const job = this.activeBrainJob;
        console.log(`[BRAIN] user cancel active_job=${job.id}`);
        this.cancelActiveBrainJob('User requested cancellation');
        console.log('[BRAIN] abort signal sent');
      }
    } else if (isStatus) {
      this.isStatusOnlyTurn = true;
      const elapsed = Date.now() - this.activeBrainJob!.startedAt;
      console.log(`[BRAIN] status query active_job=${this.activeBrainJob!.id} elapsed_ms=${elapsed} provider_call=false`);
    }

    this.cancelInputFinalizationTimer();
    this.turnMemoryProcessed = true;
    const turnId = this.activeTranscriptTurnId ?? ++this.transcriptTurnSequence;
    this.activeTranscriptTurnId = null;
    this.lastFinalizedTurnId = turnId;
    this.lastFinalizedTranscriptHash = diagnosticTextHash(rawText);
    this.lastFinalizedUserText = rawText;
    this.finalizedTranscriptAt = Date.now();
    this.finalizationReason = this.currentInputTranscriptFinished ? 'explicit' : 'fallback';
    this.lastFinalizationReason = this.finalizationReason;
    this.firstAudioLoggedForTurn = false;
    const now = new Date().toISOString();
    console.log(`[VOICE PERF] transcript finalized: turn=${turnId}`);
    console.log(`[REAL MEMORY] finalized transcript: turn=${turnId}, chars=${rawText.length} (trigger: ${trigger}, time: ${now})`);
    this.logLive(`[LIVE INPUT] finalized turn=${turnId} reason=${this.finalizationReason} chars=${rawText.length}`);
    if (isDevelopmentDiagnosticsEnabled()) {
      console.log(`[VOICE DEBUG] finalized user transcript: ${developmentPreview(rawText)}`);
      console.log(`[VOICE DEBUG] transcript hash: turn=${turnId} hash=${this.lastFinalizedTranscriptHash}`);
    }
    this.logLive(`user turn ended turn=${turnId} transcript_hash=${this.lastFinalizedTranscriptHash}`);
    this.lastUserTurnText = rawText;

    if (this.pendingAction && this.actionRuntime) {
      const currentState = this.actionRuntime.getState(this.pendingAction.actionId);
      if (!currentState || currentState === 'EXPIRED' || currentState === 'CANCELLED' || currentState === 'FAILED' || currentState === 'SUCCEEDED') {
        this.pendingAction = null;
        this.emitActionHud(null);
      }
    }

    if (this.pendingAction && this.actionRuntime) {
      const intent = parseConfirmationIntent(rawText);
      const currentPending = this.pendingAction;

      if (intent.type === 'POSITIVE') {
        this.isActionConfirmationTurn = true;
        this.pendingAction = null;
        this.emitActionHud({
          actionId: String(currentPending.actionId),
          skillId: String(currentPending.skillId),
          state: 'APPROVED',
          preview: currentPending.preview,
          confirmationRequired: true,
        });

        const confirmOutcome = this.actionRuntime.confirm(currentPending.actionId, 'APPROVED', {
          fingerprint: currentPending.fingerprint,
          strength: 'STANDARD',
        });

        if (confirmOutcome.ok) {
          this.emitActionHud({
            actionId: String(currentPending.actionId),
            skillId: String(currentPending.skillId),
            state: 'RUNNING',
            preview: currentPending.preview,
            confirmationRequired: true,
          });

          this.pendingActionExecutionPromise = this.actionRuntime.execute(currentPending.actionId).then((outcome) => {
            const success = outcome.ok && outcome.state === 'SUCCEEDED';
            this.emitActionHud({
              actionId: String(currentPending.actionId),
              skillId: String(currentPending.skillId),
              state: success ? 'SUCCESS' : 'FAILED',
              preview: currentPending.preview,
              confirmationRequired: true,
            });
            return outcome;
          }).catch(() => {
            this.emitActionHud({
              actionId: String(currentPending.actionId),
              skillId: String(currentPending.skillId),
              state: 'FAILED',
              preview: currentPending.preview,
              confirmationRequired: true,
            });
            return null;
          });
        } else {
          this.emitActionHud({
            actionId: String(currentPending.actionId),
            skillId: String(currentPending.skillId),
            state: 'FAILED',
            preview: confirmOutcome.errorMessage || 'Onay başarısız oldu.',
            confirmationRequired: true,
          });
        }
      } else if (intent.type === 'NEGATIVE') {
        this.isActionConfirmationTurn = true;
        this.pendingAction = null;
        this.actionRuntime.confirm(currentPending.actionId, 'DENIED');
        this.emitActionHud({
          actionId: String(currentPending.actionId),
          skillId: String(currentPending.skillId),
          state: 'FAILED',
          preview: 'Eylem reddedildi.',
          confirmationRequired: true,
        });
      } else if (intent.type === 'CANCEL') {
        this.isActionConfirmationTurn = true;
        this.pendingAction = null;
        void this.actionRuntime.cancel(currentPending.actionId);
        this.emitActionHud({
          actionId: String(currentPending.actionId),
          skillId: String(currentPending.skillId),
          state: 'FAILED',
          preview: 'Eylem iptal edildi.',
          confirmationRequired: true,
        });
      } else if (intent.type === 'CHANGE') {
        this.isActionConfirmationTurn = true;
        this.pendingAction = null;
        void this.actionRuntime.cancel(currentPending.actionId);
        this.emitActionHud({
          actionId: String(currentPending.actionId),
          skillId: String(currentPending.skillId),
          state: 'FAILED',
          preview: 'Önceki eylem iptal edildi, güncelleniyor...',
          confirmationRequired: true,
        });
      }
    }

    const isActionTurn = this.isActionCommandTurn
      || this.isActionConfirmationTurn
      || (this.actionCommandTurnId !== null && this.actionCommandTurnId === turnId);

    if (!isStatus && !isCancel) {
      const ruleIntent = parseRuleIntent(rawText);
      try {
        this.events.onUserTurnFinalized?.({
          turnId,
          text: rawText,
          isRuleIntent: Boolean(ruleIntent),
          isActionIntent: isActionTurn,
        });
      } catch (error) {
        console.warn('[MEMORY M2] session turn observer failed safely');
        if (isDevelopmentDiagnosticsEnabled() && error instanceof Error) {
          console.warn(`[MEMORY M2] turn observer error type=${error.name}`);
        }
      }
      this.armResponseWatchdog();

      const languageResult = this.languageMode.handleFinishedInput(rawText);
      if (languageResult.type === 'confirmed') this.reconnectAfterTurn = true;

      const explicit = MemoryClassifier.checkExplicit(rawText);
      const durableIntentDetected = Boolean(ruleIntent) || explicit.isExplicit;
      const durableIntentAction = ruleIntent?.action ?? explicit.action;
      console.log('[REAL MEMORY] explicit intent detected: ' + durableIntentDetected + ' (' + durableIntentAction + ')');
      console.log(`[REAL MEMORY] extracted fact: ${explicit.extractedText || 'none'}`);
      console.log(`[REAL MEMORY] memoryManager instance exists: ${Boolean(this.memoryManager)}`);

      if (ruleIntent) {
        this.isExplicitTurn = true;
        console.log(`[MEMORY M4] explicit rule intent: action=${ruleIntent.action}`);
        if (ruleIntent.action === 'list') {
          // Canonical Rules.md is read through rules_list, never memory_recall.
          this.isRuleListTurn = true;
          this.isRuleTurn = false;
        } else {
          this.isRuleTurn = true;
          this.isRuleListTurn = false;
          if (!this.wasRecentlyProcessedRuleIntent(ruleIntent)) this.startRuleOperation(ruleIntent);
        }
      } else if (explicit.isExplicit) {
        this.isExplicitTurn = true;
        if (explicit.action === 'remember' && explicit.extractedText) {
          // Deterministic, local: a structurally named project becomes type=project /
          // subject=<NAME>; any other explicit fact is passed through unchanged.
          const payload = normalizeExplicitRemember(explicit.extractedText);
          if (payload.subject) console.log(`[REAL MEMORY] explicit named project: ${payload.subject}`);
          const epoch = this.lastExplicitMemoryEpoch;
          // Serialized with other explicit writes/forgets so "last" is always the newest.
          this.pendingMemoryWrite = this.explicitMemoryChain = this.explicitMemoryChain.then(async () => {
            try {
              const item = await this.memoryManager.remember({ ...payload, source: 'explicit' });
              if (item) {
                // Written or deduplicated: this exact ID becomes the deictic target.
                if (epoch === this.lastExplicitMemoryEpoch) this.lastExplicitMemoryId = item.id;
                const absPath = path.join(this.memoryManager.vaultPath, item.filePath || '');
                const exists = fsSync.existsSync(absPath);
                console.log(`[REAL MEMORY] fs.existsSync(final path): ${exists} (${absPath})`);
                this.events.onMemoryStats?.(this.memoryManager.getStats());
                return item;
              } else {
                console.error('[REAL MEMORY] write error: remember() returned null');
                return null;
              }
            } catch (err) {
              console.error('[REAL MEMORY] write error:', err);
              return null;
            }
          }, () => null);
        } else if (explicit.action === 'forget' && explicit.query) {
          const query = explicit.query;
          this.pendingMemoryWrite = this.explicitMemoryChain = this.explicitMemoryChain.then(async () => {
            let target = query;
            if (query === 'last') {
              // Deictic forget deletes only the exact ID of the previous explicit write.
              if (!this.lastExplicitMemoryId) {
                console.log('[REAL MEMORY] forget failed: reason=NOT_FOUND query="last" (no explicit write in this session)');
                return null;
              }
              target = this.lastExplicitMemoryId;
              console.log(`[REAL MEMORY] forget "last" resolved to exact explicit ID: ${target}`);
            }
            const res = await this.memoryManager.forget(target);
            if (res.success) {
              console.log(`[REAL MEMORY] forgotten IDs: ${res.forgottenIds.join(', ')}`);
              if (this.lastExplicitMemoryId && res.forgottenIds.includes(this.lastExplicitMemoryId)) this.lastExplicitMemoryId = null;
            }
            this.events.onMemoryStats?.(this.memoryManager.getStats());
            return null;
          }, () => null);
        }
      } else {
        this.isExplicitTurn = false;
        // The blocking Live tool supplies current-turn results before Gemini answers.
      }
    } else {
      this.isExplicitTurn = false;
      this.armResponseWatchdog();
    }
    return true;
  }

  private cancelInputFinalizationTimer(): void {
    if (this.inputFinalizationTimer !== null) {
      clearTimeout(this.inputFinalizationTimer);
      this.inputFinalizationTimer = null;
    }
  }

  private armInputFinalizationFallback(reason: string): void {
    if (this.turnMemoryProcessed || !this.currentUserTranscriptBuffer.trim() || this.activeTranscriptTurnId === null) return;
    if (!this.generationCompleteSeen && !this.serverTurnCompleteSeen) return;
    if (this.inputFinalizationTimer !== null) return;

    const turnId = this.activeTranscriptTurnId;
    this.logLive(`[LIVE INPUT] fallback finalization armed turn=${turnId} reason=${reason}`);
    this.inputFinalizationTimer = setTimeout(() => {
      this.inputFinalizationTimer = null;
      if (this.turnMemoryProcessed || this.activeTranscriptTurnId !== turnId) return;
      if (!this.generationCompleteSeen && !this.serverTurnCompleteSeen) return;

      const lastInputAt = this.lastInputTranscriptAt ?? this.inputTurnStartedAt ?? Date.now();
      const quietFor = Date.now() - lastInputAt;
      if (quietFor < this.inputFinalizationGraceMs) {
        this.armInputFinalizationFallback(reason);
        return;
      }

      if (this.finalizeUserTurn('fallback')) this.processCompletedModelTurn();
    }, this.inputFinalizationGraceMs);
  }

  private processCompletedModelTurn(): void {
    if (this.turnCompletionHandled) return;
    // A non-empty input buffer must be finalized before it can feed M1/M2/M4.
    if (this.currentUserTranscriptBuffer.trim() && !this.turnMemoryProcessed) return;

    this.turnCompletionHandled = true;
    this.cancelResponseWatchdog();
    const nextStatus: ArvexStatus = (this.activeBrainJob && this.activeBrainJob.status === 'running')
      ? 'THINKING'
      : 'IDLE';
    this.emitStatus(nextStatus);
    this.rulesRefreshSafe = true;

    if (this.isStatusOnlyTurn || this.isCancelTurn) {
      this.isStatusOnlyTurn = false;
      this.isCancelTurn = false;
      this.isExplicitTurn = false;
      this.currentOutputTurnText = '';
      this.lastUserTurnText = '';
      this.maybeRefreshRulesContext();
      return;
    }

    // 1. If this was an explicit memory turn, wait for the write to finish before reconnecting.
    // Explicit user instructions always take precedence and are never dropped.
    if (this.isExplicitTurn && this.pendingMemoryWrite) {
      const writePromise = this.pendingMemoryWrite;
      this.pendingMemoryWrite = null;
      this.isActionConfirmationTurn = false;
      this.isActionCommandTurn = false;
      this.actionCommandTurnId = null;
      this.currentOutputTurnText = '';
      this.lastUserTurnText = '';
      void writePromise.then(() => {
        console.log(`[REAL MEMORY] explicit write completed — reconnecting with on-demand recall`);
        void this.reconnectForActiveLanguage();
      });
      return;
    }

    // 2. Action confirmation turns and action command turns produce ZERO automatic memory.
    if (this.isActionConfirmationTurn || this.isActionCommandTurn) {
      this.isActionConfirmationTurn = false;
      this.isActionCommandTurn = false;
      this.actionCommandTurnId = null;
      this.isExplicitTurn = false;
      this.currentOutputTurnText = '';
      this.lastUserTurnText = '';
      this.maybeRefreshRulesContext();
      return;
    }

    if (this.isRuleTurn || this.isRuleListTurn) {
      this.isRuleTurn = false;
      this.isRuleListTurn = false;
      this.isExplicitTurn = false;
      this.currentOutputTurnText = '';
      this.lastUserTurnText = '';
      this.maybeRefreshRulesContext();
      return;
    }

    // Normal conversation remains asynchronous relative to the Live voice path.
    if (!this.isExplicitTurn && this.lastUserTurnText.trim() && this.currentOutputTurnText.trim()) {
      const uText = this.lastUserTurnText;
      const aText = this.currentOutputTurnText;
      try {
        const queued = this.memoryManager.enqueueAutomaticTurn(
          uText,
          aText,
          this.lastFinalizedTurnId,
          this.lastFinalizedTranscriptHash ?? undefined,
        );
        console.log(`[REAL MEMORY] automatic memory candidate queued: ${queued}`);
      } catch (error) {
        console.warn('[REAL MEMORY] automatic memory enqueue failed safely:', error);
      }
    }
    this.currentOutputTurnText = '';
    this.lastUserTurnText = '';

    if (this.reconnectAfterTurn) {
      this.reconnectAfterTurn = false;
      void this.reconnectForActiveLanguage();
    }
    this.maybeRefreshRulesContext();
  }

  private handleMessage(message: LiveServerMessage): void {
    // Tool-only messages have no serverContent. Handle them before the early return.
    const functionCalls = message.toolCall?.functionCalls ?? [];
    if (functionCalls.length > 0) {
      this.markModelProgress('tool call');
      let hasPendingAsyncTool = false;
      for (const call of functionCalls) {
        const session = this.session;
        if (!session) {
          this.logLive(`tool call dropped because session is closed name=${call.name || 'unknown'}`);
          continue;
        }

        if (call.name === 'action_propose') {
          hasPendingAsyncTool = true;
          const callId = call.id || 'action-propose-call';
          this.pendingActionProposalPromise = this.handleActionPropose(session, callId, call.args);
          continue;
        }

        if (call.name === 'rules_list') {
          const ruleManager = this.memoryManager as MemoryManager & {
            listRules?: () => Array<{ id: string; slot: string; text: string; status: string }>;
            getRuleOperationState?: () => { status: string };
            getRuleStatus?: () => {
              activeCount: number;
              pendingCount: number;
              lastOperation: { status: string; action?: string; ruleId?: string; error?: string };
            };
          };
          const activeRules = ruleManager.listRules?.().filter((rule) => rule.status === 'active').map((rule) => ({
            id: rule.id,
            slot: rule.slot,
            text: rule.text,
          })) ?? [];
          const operationStatus = ruleManager.getRuleOperationState?.().status ?? 'IDLE';
          const ruleStatus = ruleManager.getRuleStatus?.();
          this.sendToolResponseSafely(session, call.id || 'rules-list-call', call.name, {
            output: {
              rules: activeRules,
              found: activeRules.length > 0,
              operationStatus,
              activeCount: ruleStatus?.activeCount ?? activeRules.length,
              pendingCount: ruleStatus?.pendingCount ?? 0,
              lastOperation: ruleStatus?.lastOperation ?? {
                status: operationStatus === 'IDLE' ? 'NONE' : operationStatus,
              },
            },
          });
          console.log(`[RULES] list active=${activeRules.length}`);
          continue;
        }

        if (call.name === 'brain_delegate') {
          hasPendingAsyncTool = true;
          const callId = call.id || 'brain-delegate-call';
          if (typeof call.args?.query !== 'string' || !call.args.query.trim()) {
            this.sendToolResponseSafely(
              session,
              callId,
              call.name,
              { error: 'Invalid brain_delegate query: query must be a non-empty string' },
              FunctionResponseScheduling.WHEN_IDLE,
            );
            continue;
          }
          const query = call.args.query.trim();
          const mode = typeof call.args?.mode === 'string' ? (call.args.mode as BrainRoute) : undefined;
          const reason = typeof call.args?.reason === 'string' ? call.args.reason : undefined;

          if (this.activeBrainJob && this.activeBrainJob.status === 'running') {
            const isStatus = BrainRouter.isStatusQuery(query);
            const isDuplicate = BrainRouter.normalizeQuery(query) === this.activeBrainJob.normalizedQuery;
            this.logLive(`brain_delegate called while job ${this.activeBrainJob.id} is active (isStatus=${isStatus}, isDuplicate=${isDuplicate})`);

            this.sendToolResponseSafely(
              session,
              callId,
              'brain_delegate',
              {
                output: {
                  status: 'IN_PROGRESS',
                  route: this.activeBrainJob.route,
                  elapsedMs: Date.now() - this.activeBrainJob.startedAt,
                  query: this.activeBrainJob.query,
                  message: 'Active Brain task is already in progress.',
                },
              },
              FunctionResponseScheduling.WHEN_IDLE,
            );
            continue;
          }

          if (BrainRouter.isStatusQuery(query)) {
            this.logLive(`brain_delegate called with status query while no active job: "${query}"`);
            this.sendToolResponseSafely(
              session,
              callId,
              'brain_delegate',
              {
                output: {
                  status: 'IDLE',
                  route: 'agent',
                  elapsedMs: 0,
                  query,
                  message: 'Şu anda çalışan bir Strong Brain görevi bulunmuyor.',
                },
              },
              FunctionResponseScheduling.WHEN_IDLE,
            );
            continue;
          }

          if (BrainRouter.isCancelRequest(query)) {
            this.logLive(`brain_delegate called with cancel query while no active job: "${query}"`);
            this.sendToolResponseSafely(
              session,
              callId,
              'brain_delegate',
              {
                output: {
                  status: 'CANCELLED',
                  route: 'agent',
                  elapsedMs: 0,
                  query,
                  message: 'İptal edilecek aktif bir Strong Brain görevi bulunmuyor.',
                },
              },
              FunctionResponseScheduling.WHEN_IDLE,
            );
            continue;
          }

          this.pendingBrainDelegatePromise = this.startBrainJob(
            session,
            callId,
            query,
            mode,
            reason,
          );
          continue;
        }

        if (call.name !== 'memory_recall' || typeof call.args?.query !== 'string' || !call.args.query.trim()) {
          this.sendToolResponseSafely(session, call.id || 'unknown-tool-call', call.name || 'unknown', { error: 'Unknown tool or invalid query' });
          continue;
        }

        const query = call.args.query.trim().slice(0, 2000);
        try {
          const context = this.memoryManager.buildContext(query);
          const ids = this.memoryManager.getStats().lastMemoryIds;
          console.log(`[MEMORY] current-turn memory_recall: query=${JSON.stringify(query)}, retrieved IDs=${JSON.stringify(ids)}`);
          this.sendToolResponseSafely(session, call.id || 'memory-recall-call', call.name || 'memory_recall', {
            output: { context, found: Boolean(context) },
          });
          console.log(`[MEMORY] current-turn context sent via blocking tool response: ${JSON.stringify(context)}`);
          this.events.onMemoryStats?.(this.memoryManager.getStats());
        } catch {
          this.sendToolResponseSafely(session, call.id || 'memory-recall-call', call.name || 'memory_recall', { error: 'memory_recall failed safely' });
        }
      }
      if (!hasPendingAsyncTool) {
        this.armResponseWatchdog();
      }
    }
    const content = message.serverContent;
    if (!content) return;

    // The current Gemini Live SDK does not normally expose a local turn
    // number. Keep this defensive check for provider/test envelopes that do;
    // it prevents a stale completion from being attached to turn 0 or to the
    // next user turn without changing the normal SDK path.
    const receivedTurnId = (content as unknown as { turnId?: unknown }).turnId;
    const expectedTurnId = this.activeTranscriptTurnId
      ?? (this.turnMemoryProcessed ? this.lastFinalizedTurnId : null);
    if (typeof receivedTurnId === 'number' && Number.isInteger(receivedTurnId)
      && expectedTurnId !== null && receivedTurnId !== expectedTurnId) {
      this.lastTurnMismatch = { expected: expectedTurnId, received: receivedTurnId };
      this.logLive(`[LIVE INPUT] turn mismatch expected=${expectedTurnId} received=${receivedTurnId}`);
      if ((content as unknown as { turnComplete?: boolean; generationComplete?: boolean }).turnComplete
        || (content as unknown as { generationComplete?: boolean }).generationComplete) return;
    }

    if (content.interrupted) {
      this.logLive(`interrupted source=server user_input_in_packet=${Boolean(content.inputTranscription?.text || content.interimInputTranscription?.text)}`);
      this.events.onClearAudio();
      this.emitStatus('LISTENING');
      const packetHasUserTranscript = Boolean(
        content.inputTranscription?.text
        || content.inputTranscription?.finished
        || content.interimInputTranscription?.text,
      );
      // Clear the cancelled model response. If Live emits another
      // interruption while the same new user transcript is still arriving,
      // preserve that in-progress input instead of dropping it.
      if (this.interruptedResponse && (this.currentUserTranscriptBuffer || this.currentInterimTranscript)) {
        this.resetModelResponseState();
      } else {
        this.resetTurnState();
      }
      // A complete input transcription in the interruption packet is a safe
      // point for a pending Rules context refresh. A partial packet is not.
      this.rulesRefreshSafe = Boolean(content.inputTranscription?.finished) || !packetHasUserTranscript;
      this.interruptedResponse = true;
      this.maybeRefreshRulesContext();
    }

    // 1. Accumulate inputTranscription
    if (content.inputTranscription) {
      const inputTranscription = content.inputTranscription;
      let ignoredLateInput = false;
      if (inputTranscription.text) {
        if (this.shouldIgnoreLateInputTranscript(inputTranscription.text)) {
          ignoredLateInput = true;
          if (inputTranscription.finished) {
            this.logLive(`[LIVE INPUT] late final ignored turn=${this.lastFinalizedTurnId} already_finalized=true`);
          }
        } else {
          this.beginUserTranscript();
          this.currentUserTranscriptBuffer = appendTranscriptChunk(this.currentUserTranscriptBuffer, inputTranscription.text);
          this.lastInputTranscriptAt = Date.now();
          this.currentInterimTranscript = '';
          this.logLive(`[LIVE INPUT] chunk turn=${this.activeTranscriptTurnId ?? 'unknown'} chars=${this.currentUserTranscriptBuffer.length}`);
          this.events.onTranscript({
            direction: 'input',
            text: this.currentUserTranscriptBuffer,
            finished: Boolean(inputTranscription.finished),
          });
          // A late provider chunk can arrive after generationComplete. Give
          // it the same bounded quiet period before fallback finalization.
          this.cancelInputFinalizationTimer();
          this.armInputFinalizationFallback('inputTranscript');
        }
      }
      // Gemini Live can signal finished=true in a later empty packet. It is
      // still the completion of the same accumulated transcript.
      if (inputTranscription.finished && !ignoredLateInput) {
        if (this.turnMemoryProcessed && this.activeTranscriptTurnId === null) {
          this.logLive(`[LIVE INPUT] late final ignored turn=${this.lastFinalizedTurnId} already_finalized=true`);
        } else {
          this.currentInputTranscriptFinished = true;
          this.lastInputTranscriptAt = Date.now();
          this.logLive(`[LIVE INPUT] explicit final turn=${this.activeTranscriptTurnId ?? 'unknown'}`);
          const finalized = this.finalizeUserTurn('inputTranscription.finished');
          if (finalized && (this.generationCompleteSeen || this.serverTurnCompleteSeen)) {
            this.processCompletedModelTurn();
          }
        }
      }
    }

    // 2. Track interimInputTranscription
    if (content.interimInputTranscription?.text) {
      this.beginUserTranscript();
      this.currentInterimTranscript = content.interimInputTranscription.text.trim();
      this.lastInputTranscriptAt = Date.now();
      this.logLive(`[LIVE INPUT] chunk turn=${this.activeTranscriptTurnId ?? 'unknown'} chars=${this.currentInterimTranscript.length}`);
      this.events.onTranscript({
        direction: 'input',
        text: this.currentInterimTranscript,
        finished: false,
      });
    }

    // An interrupted packet belongs to the cancelled response. Preserve new
    // input transcription above, but never restart output from its old parts
    // or treat its turnComplete as the start of another model response.
    if (content.interrupted) {
      if (content.turnComplete) this.logLive('interrupted model turn complete');
      return;
    }

    // 3. Output transcription
    if (content.outputTranscription?.text) {
      this.markModelProgress('output transcription');
      this.currentOutputTurnText += content.outputTranscription.text;
      this.events.onTranscript({
        direction: 'output',
        text: content.outputTranscription.text,
        finished: Boolean(content.outputTranscription.finished),
      });
    }

    // 4. Model audio parts. Keep the first audio emission ahead of all memory
    // finalization work so the Live PCM path remains the critical path. Audio
    // is model progress, not proof that the input transcript is finalized.
    let receivedAudio = false;
    for (const part of content.modelTurn?.parts ?? []) {
      const inlineData = part.inlineData;
      if (!inlineData?.data || !inlineData.mimeType?.startsWith('audio/')) continue;
      receivedAudio = true;
      this.markModelProgress('audio');
      this.recordOutputAudioEmitted(inlineData.data);
      this.events.onAudio({ data: inlineData.data, mimeType: inlineData.mimeType, turnId: this.audioTurnSequence });
    }

    if (content.generationComplete) this.generationCompleteSeen = true;

    if (receivedAudio) {
      if (!this.firstAudioLoggedForTurn) {
        const latency = this.finalizedTranscriptAt === null
          ? 'unknown'
          : `${Date.now() - this.finalizedTranscriptAt} ms`;
        console.log(`[VOICE PERF] live response first audio: ${latency}`);
        this.logLive('first audio chunk');
        this.firstAudioLoggedForTurn = true;
      }
      this.emitStatus('SPEAKING');
    }

    if (content.generationComplete && !content.turnComplete) {
      this.markModelProgress('generation complete');
      const finalized = this.finalizeOrDeferUserTurn('generationComplete');
      if (finalized || !this.currentUserTranscriptBuffer.trim()) this.processCompletedModelTurn();
      this.emitStatus('THINKING');
    }

    if (content.turnComplete) {
      if (this.interruptedResponse && !this.modelTurnStarted) {
        this.logLive('cancelled response completion ignored; output remains ready');
        this.rulesRefreshSafe = true;
        this.maybeRefreshRulesContext();
        return;
      }
      this.serverTurnCompleteSeen = true;
      const finalized = this.finalizeOrDeferUserTurn('turnComplete');
      this.logLive(`model turn complete turn=${this.activeTranscriptTurnId ?? this.lastFinalizedTurnId}`);
      if (finalized || !this.currentUserTranscriptBuffer.trim()) this.processCompletedModelTurn();
      if (this.activeBrainJob && this.activeBrainJob.status === 'running') {
        this.emitStatus('THINKING');
      }
      this.brainResultDeliveryInProgress = false;
    }
  }

  private shouldIgnoreLateInputTranscript(text: string): boolean {
    if (this.lastFinalizationReason === 'explicit' && this.turnCompletionHandled) return false;
    if (!this.turnMemoryProcessed || this.activeTranscriptTurnId !== null || !this.lastFinalizedUserText) return false;
    const incoming = text.trim().replace(/\s+/gu, ' ').normalize('NFC').toLocaleLowerCase('tr-TR');
    const finalized = this.lastFinalizedUserText.replace(/\s+/gu, ' ').normalize('NFC').toLocaleLowerCase('tr-TR');
    if (!incoming || !finalized) return false;
    const withinLateWindow = this.finalizedTranscriptAt === null
      || Date.now() - this.finalizedTranscriptAt <= Math.max(1_000, this.inputFinalizationGraceMs * 8);
    return withinLateWindow && (incoming === finalized || incoming.includes(finalized) || finalized.includes(incoming));
  }

  private finalizeOrDeferUserTurn(trigger: string): boolean {
    if (this.turnMemoryProcessed) return true;
    if (this.currentInputTranscriptFinished) return this.finalizeUserTurn(trigger);
    if (!this.currentUserTranscriptBuffer.trim()) return false;
    if (!this.generationCompleteSeen && !this.serverTurnCompleteSeen) {
      this.logLive(`user turn finalization deferred: input transcript not finished trigger=${trigger}`);
      return false;
    }
    this.armInputFinalizationFallback(trigger);
    return false;
  }

  private beginUserTranscript(): void {
    this.rulesRefreshSafe = false;
    if (this.turnMemoryProcessed) {
      this.cancelInputFinalizationTimer();
      this.currentUserTranscriptBuffer = '';
      this.currentInterimTranscript = '';
      this.turnMemoryProcessed = false;
      this.currentOutputTurnText = '';
      this.lastUserTurnText = '';
      this.lastFinalizedTranscriptHash = null;
      this.finalizedTranscriptAt = null;
      this.firstAudioLoggedForTurn = false;
      this.modelTurnStarted = false;
      this.activeTranscriptTurnId = null;
      this.cancelResponseWatchdog();
      this.isExplicitTurn = false;
      this.isRuleTurn = false;
      this.isRuleListTurn = false;
      this.isActionConfirmationTurn = false;
      this.isActionCommandTurn = false;
      this.actionCommandTurnId = null;
      this.currentInputTranscriptFinished = false;
      this.inputTurnStartedAt = null;
      this.lastInputTranscriptAt = null;
      this.generationCompleteSeen = false;
      this.serverTurnCompleteSeen = false;
      this.turnCompletionHandled = false;
      this.finalizationReason = null;
      this.lastFinalizedUserText = '';
    }

    if (this.activeTranscriptTurnId === null) {
      this.activeTranscriptTurnId = ++this.transcriptTurnSequence;
      this.inputTurnStartedAt = Date.now();
      this.lastInputTranscriptAt = null;
      this.generationCompleteSeen = false;
      this.serverTurnCompleteSeen = false;
      this.turnCompletionHandled = false;
      this.finalizationReason = null;
      this.modelTurnStarted = false;
      this.logLive(`user turn started turn=${this.activeTranscriptTurnId}`);
      if (this.activeBrainJob && this.activeBrainJob.status === 'running') {
        this.logLive(`concurrent user turn accepted while brain job active id=${this.activeBrainJob.id}`);
      }
    }
  }

  private resetTurnState(): void {
    this.interruptedResponse = false;
    this.cancelInputFinalizationTimer();
    this.currentUserTranscriptBuffer = '';
    this.currentInterimTranscript = '';
    this.turnMemoryProcessed = false;
    this.currentOutputTurnText = '';
    this.lastUserTurnText = '';
    this.activeTranscriptTurnId = null;
    this.lastFinalizedTranscriptHash = null;
    this.finalizedTranscriptAt = null;
    this.firstAudioLoggedForTurn = false;
    this.isExplicitTurn = false;
    this.isRuleTurn = false;
    this.isRuleListTurn = false;
    this.isActionConfirmationTurn = false;
    this.isActionCommandTurn = false;
    this.actionCommandTurnId = null;
    this.modelTurnStarted = false;
    this.currentInputTranscriptFinished = false;
    this.inputTurnStartedAt = null;
    this.lastInputTranscriptAt = null;
    this.generationCompleteSeen = false;
    this.serverTurnCompleteSeen = false;
    this.turnCompletionHandled = false;
    this.finalizationReason = null;
    this.lastFinalizedUserText = '';
    this.isAudioPlaying = false;
    this.audioOutputPlayingUntil = 0;
    this.brainResultDeliveryInProgress = false;
    this.isStatusOnlyTurn = false;
    this.isCancelTurn = false;
    this.cancelResponseWatchdog();
  }

  private resetModelResponseState(): void {
    this.currentOutputTurnText = '';
    this.modelTurnStarted = false;
    this.firstAudioLoggedForTurn = false;
    this.generationCompleteSeen = false;
    this.serverTurnCompleteSeen = false;
    this.turnCompletionHandled = false;
    this.isAudioPlaying = false;
    this.audioOutputPlayingUntil = 0;
    this.brainResultDeliveryInProgress = false;
    this.cancelInputFinalizationTimer();
    this.cancelResponseWatchdog();
  }

  private startRuleOperation(intent: RuleIntent): void {
    const ruleManager = this.memoryManager as MemoryManager & {
      applyRuleIntent?: (ruleIntent: RuleIntent) => Promise<RuleMutationResult>;
    };
    const operation = Promise.resolve().then(() => ruleManager.applyRuleIntent
      ? ruleManager.applyRuleIntent(intent)
      : { ok: false, changed: false, error: 'RuleStore is unavailable.' })
      .catch((error: unknown): RuleMutationResult => {
        console.warn('[RULES] operation failed safely');
        if (isDevelopmentDiagnosticsEnabled() && error instanceof Error) {
          console.warn(`[RULES] reason=${error.name}`);
        }
        return { ok: false, changed: false, error: 'RuleStore operation failed safely.' };
      });

    this.pendingRuleOperation = operation;
    void operation.then((result) => {
      if (this.pendingRuleOperation === operation) this.pendingRuleOperation = null;
      if (!result.ok) {
        console.warn('[MEMORY M4] rule operation failed safely');
        return;
      }
      // A semantic duplicate already has the correct active context. A real
      // mutation needs one bounded reconnect so the next model context sees
      // the atomically persisted Rules.md state.
      if (result.changed) {
        this.ruleRefreshPending = true;
        this.maybeRefreshRulesContext();
      }
    });
  }

  private wasRecentlyProcessedRuleIntent(intent: RuleIntent): boolean {
    const now = Date.now();
    for (const [key, timestamp] of this.recentRuleIntentKeys) {
      if (now - timestamp > 5_000) this.recentRuleIntentKeys.delete(key);
    }
    const key = [intent.action, intent.slot || '', intent.text || intent.query || '']
      .join('|')
      .normalize('NFC')
      .toLocaleLowerCase('tr-TR');
    if (this.recentRuleIntentKeys.has(key)) {
      console.log('[MEMORY M4] duplicate rule intent ignored safely');
      return true;
    }
    this.recentRuleIntentKeys.set(key, now);
    return false;
  }

  private maybeRefreshRulesContext(): void {
    if (!this.ruleRefreshPending || this.ruleRefreshStarted || !this.rulesRefreshSafe || !this.session || this.intentionallyDisconnected) return;
    this.ruleRefreshStarted = true;
    this.ruleRefreshPending = false;
    console.log('[RULES] context refresh requested');
    void this.reconnectForActiveLanguage().finally(() => {
      this.ruleRefreshStarted = false;
    });
  }

  private markModelProgress(source: string): void {
    this.interruptedResponse = false;
    if (!this.modelTurnStarted) {
      this.modelTurnStarted = true;
      this.audioTurnSequence += 1;
      this.logLive(`model turn started source=${source}`);
    }
    // Treat the watchdog as an inactivity timer. Ongoing audio, transcription,
    // or tool progress refreshes it; they do not disable recovery forever if a
    // later required event (such as turnComplete) never arrives.
    if (this.waitingForModelResponse) this.armResponseWatchdog();
  }

  private armResponseWatchdog(): void {
    this.cancelResponseWatchdog();
    if (!this.session || this.intentionallyDisconnected) return;

    this.waitingForModelResponse = true;
    this.responseWatchdogTimer = setTimeout(() => {
      this.responseWatchdogTimer = null;
      if (!this.waitingForModelResponse || this.intentionallyDisconnected) return;

      if (this.activeBrainJob && this.activeBrainJob.status === 'running') {
        console.log('[LIVE] watchdog suppressed reason=active-brain-job');
        this.logLive('watchdog suppressed reason=active-brain-job');
        this.armResponseWatchdog();
        return;
      }

      if (this.brainResultDeliveryInProgress) {
        console.log('[LIVE] watchdog suppressed reason=brain-result-delivery');
        this.logLive('watchdog suppressed reason=brain-result-delivery');
        this.armResponseWatchdog();
        return;
      }

      if (this.isAudioOutputActive()) {
        console.log('[LIVE] watchdog suppressed reason=active-audio');
        this.logLive('watchdog suppressed reason=active-audio');
        this.armResponseWatchdog();
        return;
      }

      this.waitingForModelResponse = false;
      this.logLive(`watchdog: no model progress for ${this.responseWatchdogMs} ms`);
      this.handleBrokenSession(
        this.connectionGeneration,
        'GEMINI_STUCK_TURN',
        `Gemini Live yanıtı ${this.responseWatchdogMs} ms boyunca ilerlemedi.`,
      );
    }, this.responseWatchdogMs);
  }

  private cancelResponseWatchdog(): void {
    if (this.responseWatchdogTimer !== null) {
      clearTimeout(this.responseWatchdogTimer);
      this.responseWatchdogTimer = null;
    }
    this.waitingForModelResponse = false;
  }

  private handleBrokenSession(generation: number, code: string, message: string): void {
    if (generation !== this.connectionGeneration || this.intentionallyDisconnected) return;

    const oldSession = this.session;
    this.session = null;
    this.connectionGeneration += 1;
    this.cancelResponseWatchdog();
    this.cancelBrainDelegationTimer();
    this.cancelActiveBrainJob('Session broken');
    this.pendingAction = null;
    this.pendingActionProposalPromise = null;
    this.pendingActionExecutionPromise = null;
    this.emitActionHud(null);
    this.resetTurnState();
    try {
      oldSession?.close();
    } catch {
      // The provider may already have closed the socket.
    }
    this.events.onClearAudio();
    this.scheduleRecovery(code, message);
  }

  private scheduleRecovery(code: string, message: string): void {
    if (this.intentionallyDisconnected || this.recoveryTimer !== null || this.connecting) return;

    if (this.recoveryAttempts >= this.maxRecoveryAttempts) {
      this.logLive(`recovery exhausted code=${code}`);
      this.fail(code, message);
      return;
    }

    const attempt = ++this.recoveryAttempts;
    const delay = this.recoveryBackoffMs[Math.min(attempt - 1, this.recoveryBackoffMs.length - 1)] ?? 0;
    this.emitStatus('THINKING');
    this.logLive(`recovery scheduled attempt=${attempt}/${this.maxRecoveryAttempts} delay=${delay} ms code=${code}`);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.recoverSession(code, message);
    }, Math.max(0, delay));
  }

  private async recoverSession(code: string, message: string): Promise<void> {
    if (this.intentionallyDisconnected || this.session || this.connecting) return;

    const pending = this.openSession(true);
    this.connecting = pending;
    let failureHandled = false;
    try {
      await pending;
      if (this.session) {
        this.logLive('session recovery succeeded');
      }
    } catch {
      if (this.connecting === pending) this.connecting = null;
      if (!this.intentionallyDisconnected) {
        this.scheduleRecovery(code, message);
        failureHandled = true;
      }
    } finally {
      if (this.connecting === pending) this.connecting = null;
      if (!failureHandled && !this.session && !this.intentionallyDisconnected) {
        this.scheduleRecovery(code, message);
      }
    }
  }

  private cancelRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private cancelBrainDelegationTimer(): void {
    if (this.brainDelegationTimer !== null) {
      clearTimeout(this.brainDelegationTimer);
      this.brainDelegationTimer = null;
    }
  }

  private sendToolResponseSafely(
    session: Session,
    id: string,
    name: string,
    response: LiveToolResponse,
    scheduling?: FunctionResponseScheduling,
  ): void {
    try {
      const functionResponse: {
        id: string;
        name: string;
        response: LiveToolResponse;
        scheduling?: FunctionResponseScheduling;
      } = { id, name, response };
      if (scheduling) {
        functionResponse.scheduling = scheduling;
      }
      session.sendToolResponse({ functionResponses: [functionResponse] });
    } catch (error) {
      const message = messageFromUnknown(error);
      this.logLiveError('TOOL_RESPONSE_FAILED', message);
      this.handleBrokenSession(this.connectionGeneration, 'TOOL_RESPONSE_FAILED', message);
    }
  }

  public cancelActiveBrainJob(reason = 'Cancelled'): void {
    if (!this.activeBrainJob) return;
    const job = this.activeBrainJob;
    job.status = 'cancelled';
    this.cancelBrainDelegationTimer();
    try {
      job.abortController.abort();
    } catch {
      // safe ignore
    }
    this.activeBrainJob = null;
    this.logLive(`active brain job ${job.id} cancelled: ${reason}`);
    this.emitStatus('IDLE');
  }

  public async handleActionProposeCall(
    session: Session,
    callId: string,
    args: Record<string, unknown> | undefined,
  ): Promise<void> {
    return this.handleActionPropose(session, callId, args);
  }

  private async handleActionPropose(
    session: Session,
    callId: string,
    args: Record<string, unknown> | undefined,
  ): Promise<void> {
    this.isActionCommandTurn = true;
    const resolvedTurnId = this.activeTranscriptTurnId ?? this.lastFinalizedTurnId;
    this.actionCommandTurnId = resolvedTurnId;
    if (this.lastUserTurnText || resolvedTurnId !== undefined) {
      this.events.onActionCommandTurn?.({
        turnId: resolvedTurnId,
        text: this.lastUserTurnText,
      });
    }

    if (!this.actionRuntime) {
      this.sendToolResponseSafely(session, callId, 'action_propose', {
        error: 'Action Engine is not available.',
      });
      this.armResponseWatchdog();
      return;
    }

    const skillIdRaw = typeof args?.skill_id === 'string' ? args.skill_id.trim() : '';
    const inputArgs = (args?.arguments && typeof args.arguments === 'object') ? args.arguments : {};

    if (!skillIdRaw) {
      this.sendToolResponseSafely(session, callId, 'action_propose', {
        error: 'Invalid action_propose call: skill_id must be a non-empty string.',
      });
      this.armResponseWatchdog();
      return;
    }

    // Argument change before approval:
    // If there is an existing pending action and a new proposal arrives,
    // cancel the old action so its approval cannot authorize different arguments.
    if (this.pendingAction) {
      const oldActionId = this.pendingAction.actionId;
      this.pendingAction = null;
      try {
        await this.actionRuntime.cancel(oldActionId);
      } catch {
        // Safe ignore
      }
      this.emitActionHud(null);
    }

    try {
      const proposal = await this.actionRuntime.propose({
        skillId: skillIdRaw,
        input: inputArgs,
        origin: { kind: 'model' },
      });

      if (!proposal.ok) {
        this.emitActionHud({
          actionId: proposal.actionId || 'unknown',
          skillId: skillIdRaw,
          state: 'FAILED',
          preview: proposal.errorMessage || 'Eylem önerisi başarısız oldu.',
          confirmationRequired: false,
        });
        this.sendToolResponseSafely(session, callId, 'action_propose', {
          error: proposal.errorMessage || 'Action proposal failed validation or policy checks.',
        });
        this.armResponseWatchdog();
        return;
      }

      if (proposal.requiresConfirmation) {
        const previewSummary = proposal.preview?.summary ?? 'Onay gerekiyor.';
        this.pendingAction = {
          actionId: proposal.actionId!,
          skillId: proposal.skillId!,
          fingerprint: proposal.requestFingerprint!,
          preview: previewSummary,
          expiresAt: proposal.confirmationExpiresAt,
        };
        this.emitActionHud({
          actionId: String(proposal.actionId!),
          skillId: String(proposal.skillId!),
          state: 'WAITING_CONFIRMATION',
          preview: previewSummary,
          confirmationRequired: true,
        });
        this.sendToolResponseSafely(session, callId, 'action_propose', {
          output: {
            actionId: String(proposal.actionId),
            status: 'WAITING_CONFIRMATION',
            confirmationRequired: true,
            preview: previewSummary,
            message: 'Eylem onay bekliyor. Kullanıcıya önizleme metnini söyleyerek onayını isteyin.',
          },
        });
      } else {
        // Confirmation not required (READ_ONLY or unforced LOCAL_ACTION)
        this.emitActionHud({
          actionId: String(proposal.actionId!),
          skillId: String(proposal.skillId!),
          state: 'RUNNING',
          preview: proposal.preview?.summary ?? 'İşleniyor...',
          confirmationRequired: false,
        });
        const outcome = await this.actionRuntime.execute(proposal.actionId!);
        const success = outcome.ok && outcome.state === 'SUCCEEDED';
        this.emitActionHud({
          actionId: String(proposal.actionId!),
          skillId: String(proposal.skillId!),
          state: success ? 'SUCCESS' : 'FAILED',
          preview: proposal.preview?.summary ?? '',
          confirmationRequired: false,
        });
        this.sendToolResponseSafely(session, callId, 'action_propose', {
          output: {
            actionId: String(proposal.actionId),
            status: outcome.state,
            confirmationRequired: false,
            success,
            result: outcome.receipt?.status ?? outcome.state,
          },
        });
      }
    } catch (error) {
      const message = messageFromUnknown(error);
      this.emitActionHud(null);
      this.sendToolResponseSafely(session, callId, 'action_propose', {
        error: `Action Engine error: ${message}`,
      });
    }

    this.armResponseWatchdog();
  }

  public async handleBrainDelegateCall(
    session: Session,
    callId: string,
    query: string,
    mode?: BrainRoute,
    reason?: string,
  ): Promise<void> {
    return this.startBrainJob(session, callId, query, mode, reason);
  }

  private async startBrainJob(
    session: Session,
    callId: string,
    query: string,
    mode?: BrainRoute,
    reason?: string,
  ): Promise<void> {
    const route = this.brainRouter.classifyRoute(query, mode);
    const abortController = new AbortController();
    const jobId = `brain_job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job: BrainJob = {
      id: jobId,
      functionCallId: callId,
      query,
      normalizedQuery: BrainRouter.normalizeQuery(query),
      route,
      startedAt: Date.now(),
      status: 'running',
      abortController,
    };
    this.activeBrainJob = job;

    this.emitStatus('THINKING');
    this.cancelResponseWatchdog();
    this.cancelBrainDelegationTimer();

    const generation = this.connectionGeneration;
    this.brainDelegationTimer = setTimeout(() => {
      this.brainDelegationTimer = null;
      if (this.activeBrainJob === job && job.status === 'running') {
        job.status = 'failed';
        job.abortController.abort();
        this.activeBrainJob = null;
        this.logLive('brain delegation exceeded watchdog window');
        this.handleBrokenSession(
          generation,
          'GEMINI_STUCK_TURN',
          `Strong Brain delegation timed out after ${ARVEX_CONFIG.brainTimeoutMs} ms.`,
        );
      }
    }, ARVEX_CONFIG.brainTimeoutMs + 10_000);

    try {
      const result = await this.brainRouter.delegate({
        query,
        mode,
        reason,
        abortSignal: abortController.signal,
      });

      this.cancelBrainDelegationTimer();

      if (job.status === 'cancelled') {
        console.log('[BRAIN] stale result suppressed');
        this.logLive(`brain job ${jobId} was cancelled; suppressing response`);
        if (this.activeBrainJob === job) {
          this.activeBrainJob = null;
        }
        return;
      }

      job.status = 'completed';
      if (this.activeBrainJob === job) {
        this.activeBrainJob = null;
      }

      if (this.session === session && generation === this.connectionGeneration) {
        this.brainResultDeliveryInProgress = true;
        this.sendToolResponseSafely(
          session,
          callId,
          'brain_delegate',
          { output: result },
          FunctionResponseScheduling.WHEN_IDLE,
        );
        this.armResponseWatchdog();
      }
    } catch (error) {
      this.cancelBrainDelegationTimer();

      if (job.status === 'cancelled') {
        console.log('[BRAIN] stale result suppressed');
        this.logLive(`brain job ${jobId} was cancelled; suppressing error response`);
        if (this.activeBrainJob === job) {
          this.activeBrainJob = null;
        }
        return;
      }

      job.status = 'failed';
      if (this.activeBrainJob === job) {
        this.activeBrainJob = null;
      }

      if (this.session === session && generation === this.connectionGeneration) {
        const message = messageFromUnknown(error);
        this.sendToolResponseSafely(
          session,
          callId,
          'brain_delegate',
          { error: message || 'brain_delegate failed safely' },
          FunctionResponseScheduling.WHEN_IDLE,
        );
      }
    }
  }

  private logLive(message: string): void {
    if (!isDevelopmentDiagnosticsEnabled()) return;
    console.log(`[LIVE] ${message}`);
  }

  private logLiveError(code: string, message: string): void {
    this.logLive(`error: code=${code} message=${developmentPreview(message)}`);
  }

  private logLiveClose(code: number, reason: string): void {
    this.logLive(`close: code=${code} reason=${developmentPreview(reason)}`);
  }

  private async reconnectForActiveLanguage(): Promise<void> {
    const oldSession = this.session;
    this.intentionallyDisconnected = false;
    this.cancelResponseWatchdog();
    this.session = null;
    this.connectionGeneration += 1;
    this.logLive('reconnect requested for active language');
    try {
      oldSession?.close();
    } catch {
      // The completed session may already be closing.
    }

    this.emitStatus('THINKING');
    this.connecting = this.openSession();
    try {
      await this.connecting;
    } catch {
      // openSession already reports a structured error.
    } finally {
      this.connecting = null;
    }
  }

  private fail(code: string, message: string): void {
    this.emitStatus('ERROR');
    this.events.onError({ code, message });
  }
}
