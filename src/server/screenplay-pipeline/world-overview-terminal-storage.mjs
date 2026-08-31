import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { fail } from './contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import {
  createWorldTerminal,
  validateWorldTerminal
} from './world-overview-terminal-contracts.mjs';

const sameOperationBinding = (left, right) => left.operationId === right.operationId
  && left.sourceFingerprint === right.sourceFingerprint
  && sameJson(left.sourceSeal, right.sourceSeal)
  && left.model === right.model;

export class WorldOverviewTerminalStorage {
  constructor({ terminalsRoot, transactionPath, maybeFault }) {
    this.terminalsRoot = terminalsRoot;
    this.transactionPath = transactionPath;
    this.maybeFault = maybeFault;
  }

  async ensureStorage() { await mkdir(this.terminalsRoot, { recursive: true }); }

  #path(operationId) {
    const operationHash = createHash('sha256').update(operationId, 'utf8').digest('hex');
    return join(this.terminalsRoot, `${operationHash}.json`);
  }

  async read(operationId) {
    try {
      const terminal = validateWorldTerminal(await readBoundedImmutableJson(
        this.#path(operationId), {
          errorCode: 'WORLD_OVERVIEW_STATE_INVALID',
          label: '世界观可信终态 receipt'
        }
      ));
      if (terminal.operationId !== operationId) {
        fail('WORLD_OVERVIEW_STATE_INVALID', '世界观可信终态 receipt operation 冲突');
      }
      return terminal;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async readForOperation(request) {
    const terminal = await this.read(request.operationId);
    if (terminal !== null && !sameOperationBinding(terminal, request)) {
      fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观可信终态已绑定其他调用');
    }
    return terminal;
  }

  async retireCoveredTransaction(transaction) {
    if (transaction === null) return;
    const terminal = await this.read(transaction.operationId);
    if (terminal === null) return;
    if (!sameOperationBinding(transaction, terminal)
      || terminal.attempt !== transaction.attempt
      || !sameJson(terminal.invocation, transaction.invocation)) {
      fail('WORLD_OVERVIEW_STATE_INVALID', '世界观可信终态与活动 transaction 冲突');
    }
    await rm(this.transactionPath, { force: true });
    await syncDirectoryBestEffort(dirname(this.transactionPath));
  }

  async rejectIfRetired(operationId) {
    if (await this.read(operationId) !== null) {
      fail('WORLD_OVERVIEW_OPERATION_RETIRED', '世界观 operation 已进入可信终态，拒绝迟到回调');
    }
  }

  async publishAndRetire(request) {
    const terminal = createWorldTerminal(request);
    const existing = await this.read(request.operationId);
    if (existing === null) {
      await publishJsonExclusive(this.#path(request.operationId), terminal);
      await syncDirectoryBestEffort(this.terminalsRoot);
    } else if (!sameJson(existing, terminal)) {
      fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operation 已绑定其他可信终态');
    }
    await this.maybeFault('after_world_terminal_persisted');
    await rm(this.transactionPath, { force: true });
    await syncDirectoryBestEffort(dirname(this.transactionPath));
    await this.maybeFault('after_world_transaction_retired');
    return terminal;
  }
}
