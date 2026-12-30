import type {
  KvAllocationSummary,
  KvBlockVisualCell,
  KvComparisonReport,
  KvRequestSpec,
} from './types.js';

export const DEFAULT_KV_BLOCK_SIZE = 16;
export const DEFAULT_KV_TOTAL_BLOCKS = 96;

export const DEFAULT_KV_WORKLOAD: KvRequestSpec[] = [
  {
    id: 'sub-1',
    label: 'Subagent-1 代码检索',
    prefixGroup: 'agent-sys-v1',
    prefixTokens: 256,
    uniquePromptTokens: 48,
    decodeTokens: 44,
    maxModelLen: 512,
  },
  {
    id: 'sub-2',
    label: 'Subagent-2 单测分析',
    prefixGroup: 'agent-sys-v1',
    prefixTokens: 256,
    uniquePromptTokens: 80,
    decodeTokens: 52,
    maxModelLen: 512,
  },
  {
    id: 'sub-3',
    label: 'Subagent-3 文档比对',
    prefixGroup: 'agent-sys-v1',
    prefixTokens: 256,
    uniquePromptTokens: 32,
    decodeTokens: 28,
    maxModelLen: 512,
  },
  {
    id: 'sub-4',
    label: 'Subagent-4 风险审查',
    prefixGroup: 'agent-sys-v1',
    prefixTokens: 256,
    uniquePromptTokens: 64,
    decodeTokens: 60,
    maxModelLen: 512,
  },
];

interface ContiguousSlot {
  kind: 'free' | 'private' | 'reserved_waste';
  owner: string;
  refCount: number;
}

interface ContiguousAllocation {
  start: number;
  reservedBlocks: number;
  usedBlocks: number;
  actualTokens: number;
}

export class ContiguousKvAllocator {
  private readonly totalBlocks: number;
  private readonly blockSize: number;
  private readonly slots: ContiguousSlot[];
  private readonly allocations = new Map<string, ContiguousAllocation>();
  private oomRejected = 0;

  constructor(
    totalBlocks = DEFAULT_KV_TOTAL_BLOCKS,
    blockSize = DEFAULT_KV_BLOCK_SIZE,
  ) {
    this.totalBlocks = totalBlocks;
    this.blockSize = blockSize;
    this.slots = Array.from({ length: totalBlocks }, () => ({
      kind: 'free',
      owner: '',
      refCount: 0,
    }));
  }

  allocate(req: KvRequestSpec): boolean {
    if (this.allocations.has(req.id)) {
      this.release(req.id);
    }

    const reservedBlocks = Math.ceil(req.maxModelLen / this.blockSize);
    if (reservedBlocks <= 0) {
      return true;
    }

    const start = this.findContiguousSpan(reservedBlocks);
    if (start === -1) {
      this.oomRejected += 1;
      return false;
    }

    const rawActualTokens =
      req.prefixTokens + req.uniquePromptTokens + req.decodeTokens;
    const actualTokens = Math.min(rawActualTokens, reservedBlocks * this.blockSize);
    const usedBlocks = Math.min(
      reservedBlocks,
      Math.ceil(actualTokens / this.blockSize),
    );

    for (let offset = 0; offset < reservedBlocks; offset += 1) {
      const idx = start + offset;
      this.slots[idx] = {
        kind: offset < usedBlocks ? 'private' : 'reserved_waste',
        owner: req.id,
        refCount: 1,
      };
    }

    this.allocations.set(req.id, {
      start,
      reservedBlocks,
      usedBlocks,
      actualTokens,
    });
    return true;
  }

  release(requestId: string): void {
    const alloc = this.allocations.get(requestId);
    if (!alloc) {
      return;
    }
    for (let offset = 0; offset < alloc.reservedBlocks; offset += 1) {
      this.slots[alloc.start + offset] = {
        kind: 'free',
        owner: '',
        refCount: 0,
      };
    }
    this.allocations.delete(requestId);
  }

  getSummary(totalRequests: number): KvAllocationSummary {
    let physicalBlocksUsed = 0;
    let actualTokensUsed = 0;

    for (const alloc of this.allocations.values()) {
      physicalBlocksUsed += alloc.reservedBlocks;
      actualTokensUsed += alloc.actualTokens;
    }

    const totalCapacityTokens = this.totalBlocks * this.blockSize;
    const reservedCapacityTokens = physicalBlocksUsed * this.blockSize;
    const memoryUtilizationPct =
      reservedCapacityTokens > 0
        ? (actualTokensUsed / reservedCapacityTokens) * 100
        : 0;
    const wasteRatioPct =
      reservedCapacityTokens > 0
        ? ((reservedCapacityTokens - actualTokensUsed) / reservedCapacityTokens) *
          100
        : 0;

    const blockMap: KvBlockVisualCell[] = this.slots.map((slot, blockId) => ({
      blockId,
      kind: slot.kind,
      owner: slot.owner,
      refCount: slot.refCount,
    }));

    return {
      strategy: 'contiguous',
      totalBlocks: this.totalBlocks,
      blockSize: this.blockSize,
      totalCapacityTokens,
      totalRequests,
      admittedRequests: this.allocations.size,
      oomRejected: this.oomRejected,
      logicalBlocksUsed: physicalBlocksUsed,
      physicalBlocksUsed,
      sharedBlocksSaved: 0,
      cowCopies: 0,
      actualTokensUsed,
      reservedCapacityTokens,
      memoryUtilizationPct,
      wasteRatioPct,
      blockMap,
    };
  }

  private findContiguousSpan(length: number): number {
    let runStart = -1;
    let runLen = 0;
    for (let i = 0; i < this.totalBlocks; i += 1) {
      if (this.slots[i].kind === 'free') {
        if (runStart === -1) {
          runStart = i;
        }
        runLen += 1;
        if (runLen >= length) {
          return runStart;
        }
      } else {
        runStart = -1;
        runLen = 0;
      }
    }
    return -1;
  }
}

interface PhysicalKvBlock {
  blockId: number;
  refCount: number;
  tokenCount: number;
  contentHash: string | null;
  owner: string;
}

// #region paged-kv-allocator
export class PagedKvAllocator {
  private readonly totalBlocks: number;
  private readonly blockSize: number;
  private readonly blocks: PhysicalKvBlock[];
  private readonly freeBlocks: number[];
  private readonly prefixIndex = new Map<string, number>();
  private readonly requestTables = new Map<string, number[]>();
  private oomRejected = 0;
  private sharedBlocksSaved = 0;
  private cowCopies = 0;

  constructor(
    totalBlocks = DEFAULT_KV_TOTAL_BLOCKS,
    blockSize = DEFAULT_KV_BLOCK_SIZE,
  ) {
    this.totalBlocks = totalBlocks;
    this.blockSize = blockSize;
    this.blocks = Array.from({ length: totalBlocks }, (_, blockId) => ({
      blockId,
      refCount: 0,
      tokenCount: 0,
      contentHash: null,
      owner: '',
    }));
    this.freeBlocks = Array.from({ length: totalBlocks }, (_, blockId) => blockId);
  }

  admitPrefixAndPrompt(req: KvRequestSpec): boolean {
    if (this.requestTables.has(req.id)) {
      this.release(req.id);
    }

    const prevSharedBlocksSaved = this.sharedBlocksSaved;
    const prevCowCopies = this.cowCopies;
    const table: number[] = [];
    this.requestTables.set(req.id, table);

    const rollback = (): false => {
      this.release(req.id);
      this.sharedBlocksSaved = prevSharedBlocksSaved;
      this.cowCopies = prevCowCopies;
      this.oomRejected += 1;
      return false;
    };

    if (req.prefixTokens > 0) {
      if (req.prefixGroup) {
        const fullPrefixBlocks = Math.floor(req.prefixTokens / this.blockSize);
        const tailPrefixTokens = req.prefixTokens % this.blockSize;

        for (let i = 0; i < fullPrefixBlocks; i += 1) {
          const hash = `${req.prefixGroup}:b${i}`;
          if (!this.attachPrefixBlock(hash, this.blockSize, req.prefixGroup, table)) {
            return rollback();
          }
        }

        if (tailPrefixTokens > 0) {
          const tailHash = `${req.prefixGroup}:b${fullPrefixBlocks}:tail:${tailPrefixTokens}`;
          if (
            !this.attachPrefixBlock(
              tailHash,
              tailPrefixTokens,
              req.prefixGroup,
              table,
            )
          ) {
            return rollback();
          }
        }
      } else if (!this.appendTokensInternal(req.id, req.prefixTokens)) {
        return rollback();
      }
    }

    if (req.uniquePromptTokens > 0) {
      if (!this.appendTokensInternal(req.id, req.uniquePromptTokens)) {
        return rollback();
      }
    }

    return true;
  }

  admitAndDecode(req: KvRequestSpec): boolean {
    if (this.requestTables.has(req.id)) {
      this.release(req.id);
    }

    const prevSharedBlocksSaved = this.sharedBlocksSaved;
    const prevCowCopies = this.cowCopies;
    const prevOomRejected = this.oomRejected;

    if (!this.admitPrefixAndPrompt(req)) {
      return false;
    }

    if (req.decodeTokens > 0 && !this.appendTokensInternal(req.id, req.decodeTokens)) {
      this.release(req.id);
      this.sharedBlocksSaved = prevSharedBlocksSaved;
      this.cowCopies = prevCowCopies;
      this.oomRejected = prevOomRejected + 1;
      return false;
    }

    return true;
  }

  appendTokens(requestId: string, count: number): boolean {
    if (!this.requestTables.has(requestId)) {
      return false;
    }
    if (!this.appendTokensInternal(requestId, count)) {
      this.oomRejected += 1;
      return false;
    }
    return true;
  }

  release(requestId: string): void {
    const table = this.requestTables.get(requestId);
    if (!table) {
      return;
    }
    this.requestTables.delete(requestId);

    for (const blockId of table) {
      const block = this.blocks[blockId];
      if (block.refCount > 0) {
        block.refCount -= 1;
      }
      if (block.refCount === 0) {
        if (block.contentHash !== null) {
          this.prefixIndex.delete(block.contentHash);
        }
        block.tokenCount = 0;
        block.contentHash = null;
        block.owner = '';
        this.returnFreeBlock(blockId);
      }
    }
  }

  getFreeBlockCount(): number {
    return this.freeBlocks.length;
  }

  getBlockTable(requestId: string): number[] {
    const table = this.requestTables.get(requestId);
    return table ? [...table] : [];
  }

  getSummary(totalRequests: number): KvAllocationSummary {
    let logicalBlocksUsed = 0;
    for (const table of this.requestTables.values()) {
      logicalBlocksUsed += table.length;
    }

    let physicalBlocksUsed = 0;
    let actualTokensUsed = 0;
    const blockMap: KvBlockVisualCell[] = this.blocks.map((block) => {
      if (block.refCount > 0) {
        physicalBlocksUsed += 1;
        actualTokensUsed += block.tokenCount;
      }
      const kind: KvBlockVisualCell['kind'] =
        block.refCount > 1
          ? 'shared'
          : block.refCount === 1
            ? 'private'
            : 'free';
      return {
        blockId: block.blockId,
        kind,
        owner: block.owner,
        refCount: block.refCount,
      };
    });

    const totalCapacityTokens = this.totalBlocks * this.blockSize;
    const reservedCapacityTokens = physicalBlocksUsed * this.blockSize;
    const memoryUtilizationPct =
      reservedCapacityTokens > 0
        ? (actualTokensUsed / reservedCapacityTokens) * 100
        : 0;
    const wasteRatioPct =
      reservedCapacityTokens > 0
        ? ((reservedCapacityTokens - actualTokensUsed) / reservedCapacityTokens) *
          100
        : 0;

    return {
      strategy: 'paged_cow',
      totalBlocks: this.totalBlocks,
      blockSize: this.blockSize,
      totalCapacityTokens,
      totalRequests,
      admittedRequests: this.requestTables.size,
      oomRejected: this.oomRejected,
      logicalBlocksUsed,
      physicalBlocksUsed,
      sharedBlocksSaved: this.sharedBlocksSaved,
      cowCopies: this.cowCopies,
      actualTokensUsed,
      reservedCapacityTokens,
      memoryUtilizationPct,
      wasteRatioPct,
      blockMap,
    };
  }

  private attachPrefixBlock(
    hash: string,
    tokenCount: number,
    prefixGroup: string,
    table: number[],
  ): boolean {
    const existingId = this.prefixIndex.get(hash);
    if (existingId !== undefined) {
      const existing = this.blocks[existingId];
      existing.refCount += 1;
      existing.owner = prefixGroup;
      this.sharedBlocksSaved += 1;
      table.push(existingId);
      return true;
    }

    const blockId = this.acquireFreeBlock();
    if (blockId === null) {
      return false;
    }

    const block = this.blocks[blockId];
    block.refCount = 1;
    block.tokenCount = tokenCount;
    block.contentHash = hash;
    block.owner = prefixGroup;
    this.prefixIndex.set(hash, blockId);
    table.push(blockId);
    return true;
  }

  private appendTokensInternal(requestId: string, count: number): boolean {
    const table = this.requestTables.get(requestId);
    if (!table) {
      return false;
    }
    if (count <= 0) {
      return true;
    }

    let neededBlocks = 0;
    let remainingCheck = count;
    if (table.length > 0) {
      const tail = this.blocks[table[table.length - 1]];
      const tailSpace = this.blockSize - tail.tokenCount;
      if (tailSpace > 0) {
        if (tail.refCount > 1) {
          neededBlocks += 1;
        }
        remainingCheck = Math.max(0, remainingCheck - tailSpace);
      }
    }
    if (remainingCheck > 0) {
      neededBlocks += Math.ceil(remainingCheck / this.blockSize);
    }
    if (neededBlocks > this.freeBlocks.length) {
      return false;
    }

    let remaining = count;
    if (table.length > 0) {
      const tailId = table[table.length - 1];
      let tail = this.blocks[tailId];
      const tailSpace = this.blockSize - tail.tokenCount;

      if (tailSpace > 0) {
        if (tail.refCount > 1) {
          // Copy-on-Write: split shared partial block before writing private tokens
          const newBlockId = this.acquireFreeBlock();
          if (newBlockId === null) {
            return false;
          }
          const copy = this.blocks[newBlockId];
          copy.refCount = 1;
          copy.tokenCount = tail.tokenCount;
          copy.contentHash = null;
          copy.owner = requestId;

          tail.refCount -= 1;
          table[table.length - 1] = newBlockId;
          this.cowCopies += 1;
          tail = copy;
        } else if (tail.contentHash !== null) {
          // Detach from prefix index before mutating a unique partial prefix block
          this.prefixIndex.delete(tail.contentHash);
          tail.contentHash = null;
          tail.owner = requestId;
        }

        const fill = Math.min(tailSpace, remaining);
        tail.tokenCount += fill;
        remaining -= fill;
      }
    }

    while (remaining > 0) {
      const blockId = this.acquireFreeBlock();
      if (blockId === null) {
        return false;
      }
      const chunk = Math.min(this.blockSize, remaining);
      const block = this.blocks[blockId];
      block.refCount = 1;
      block.tokenCount = chunk;
      block.contentHash = null;
      block.owner = requestId;
      table.push(blockId);
      remaining -= chunk;
    }

    return true;
  }

  private acquireFreeBlock(): number | null {
    if (this.freeBlocks.length === 0) {
      return null;
    }
    return this.freeBlocks.shift() ?? null;
  }

  private returnFreeBlock(blockId: number): void {
    // Keep freeBlocks ascending so block allocation remains deterministic
    let insertAt = this.freeBlocks.length;
    for (let i = 0; i < this.freeBlocks.length; i += 1) {
      if (this.freeBlocks[i] > blockId) {
        insertAt = i;
        break;
      }
    }
    this.freeBlocks.splice(insertAt, 0, blockId);
  }
}
// #endregion paged-kv-allocator

export function runKvCacheComparison(
  workload: KvRequestSpec[] = DEFAULT_KV_WORKLOAD,
  options?: { blockSize?: number; totalBlocks?: number },
): KvComparisonReport {
  const blockSize = options?.blockSize ?? DEFAULT_KV_BLOCK_SIZE;
  const totalBlocks = options?.totalBlocks ?? DEFAULT_KV_TOTAL_BLOCKS;

  const contiguousAllocator = new ContiguousKvAllocator(totalBlocks, blockSize);
  const pagedAllocator = new PagedKvAllocator(totalBlocks, blockSize);

  for (const req of workload) {
    contiguousAllocator.allocate(req);
    pagedAllocator.admitAndDecode(req);
  }

  const contiguous = contiguousAllocator.getSummary(workload.length);
  const pagedCow = pagedAllocator.getSummary(workload.length);

  const physicalBlockReductionPct =
    contiguous.physicalBlocksUsed > 0
      ? ((contiguous.physicalBlocksUsed - pagedCow.physicalBlocksUsed) /
          contiguous.physicalBlocksUsed) *
        100
      : 0;

  return {
    blockSize,
    totalBlocks,
    workload: workload.map((req) => ({ ...req })),
    contiguous,
    pagedCow,
    physicalBlockReductionPct,
  };
}
