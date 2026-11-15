export type MemoryType =
  | 'profile'
  | 'preference'
  | 'person'
  | 'project'
  | 'decision'
  | 'task'
  | 'episodic';

export type MemoryStatus = 'active' | 'superseded' | 'archived';

export type MemorySource = 'explicit' | 'automatic' | 'manual' | 'derived';

export interface MemoryItem {
  id: string;
  type: MemoryType;
  subject: string;
  content: string;
  context?: string;
  createdAt: string;
  updatedAt: string;
  status: MemoryStatus;
  confidence: number;
  tags: string[];
  source: MemorySource;
  filePath?: string;
}

export interface MemoryInput {
  type?: MemoryType;
  subject?: string;
  content: string;
  context?: string;
  confidence?: number;
  tags?: string[];
  source?: MemorySource;
}

export interface MemorySearchResult {
  item: MemoryItem;
  score: number;
  matchReason: string;
}

export interface MemoryStats {
  vaultPath: string;
  status: 'READY' | 'ERROR' | 'UNINITIALIZED';
  totalCount: number;
  lastOperation: 'RECALL' | 'WRITE' | 'UPDATE' | 'DELETE' | 'NONE';
  recalledCount: number;
  lastMemoryIds: string[];
  errorMessage?: string;
}

export interface MemoryClassificationResult {
  shouldRemember: boolean;
  type: MemoryType;
  subject: string;
  memory: string;
  context?: string;
  confidence: number;
  tags: string[];
  reason?: string;
  /**
   * Independent durable facts extracted from one finalized user turn.
   * The top-level fields remain for compatibility with the proven single-item
   * caller contract; new code should prefer this list when it is present.
   */
  memories?: MemoryClassificationCandidate[];
  classifierCandidateCount?: number;
}

export interface MemoryClassificationCandidate {
  type: MemoryType;
  subject: string;
  memory: string;
  context?: string;
  confidence: number;
  tags: string[];
}
