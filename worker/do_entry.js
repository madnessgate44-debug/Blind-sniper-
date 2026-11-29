import { DurableObject } from 'cloudflare:workers';
import { SqlTaskStore } from './store_core.js';
import { CoderState } from './coder_core.js';

const CORE_RPC = Object.freeze({
  createTask: 'createTask',
  getTaskByTokenHash: 'getTaskByTokenHash',
  getTask: 'getTask',
  requestApproval: 'requestApproval',
  approveByPolicy: 'approveByPolicy',
  approveByToken: 'approveByToken',
  beginDispatch: 'beginDispatch',
  finishDispatch: 'finishDispatch',
  failDispatch: 'failDispatch',
  markDispatchUnknown: 'markDispatchUnknown',
  recordRun: 'recordRun',
  cancelTask: 'cancelTask',
  getTaskSpec: 'getTaskSpec',
});

const CODER_RPC = Object.freeze({
  coderClaim: (coder, input) => coder.claim(input),
  coderBind: (coder, input) => coder.bindEdits(input),
  coderReserveRepair: (coder, input) => coder.reserveRepair(input),
  coderBindRepair: (coder, input) => coder.bindRepairEdits(input),
  coderReleaseRepair: (coder, input) => coder.releaseRepair(input),
  coderResult: (coder, input) => coder.recordResult(input),
  coderQuotaUsed: (coder, day) => coder.quotaUsed(day),
  coderGetClaim: (coder, taskId) => coder.getClaim(taskId),
});

export class TaskStoreDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new SqlTaskStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
    this.coder = new CoderState(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn), { requireBinding: true });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts.length === 0) {
      return new Response('Path missing', { status: 400 });
    }

    const methodName = parts[0];
    const isCore = Object.prototype.hasOwnProperty.call(CORE_RPC, methodName);
    const isCoder = Object.prototype.hasOwnProperty.call(CODER_RPC, methodName);

    if (!isCore && !isCoder) {
      return new Response(`Method ${methodName} not found`, { status: 404 });
    }

    if (isCore) {
      const coreMethod = this.core[CORE_RPC[methodName]];
      let args = [];
      if (request.method === 'POST') {
        try {
          args = await request.json();
        } catch (e) {
          return new Response(`Invalid JSON in request body: ${e.message}`, { status: 400 });
        }
      }
      try {
        const result = await coreMethod.apply(this.core, Array.isArray(args) ? args : [args]);
        return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        console.error(`Error in ${methodName}:`, e);
        return new Response(`Error executing ${methodName}: ${e.message}`, { status: 500 });
      }
    }

    let payload;
    if (request.method === 'POST') {
      try {
        payload = await request.json();
      } catch (e) {
        return new Response(`Invalid JSON in request body: ${e.message}`, { status: 400 });
      }
    }

    try {
      const result = await CODER_RPC[methodName](this.coder, payload);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      console.error(`Error in ${methodName}:`, e);
      return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  async createTask(...args) { return this.core.createTask(...args); }
  async getTaskByTokenHash(...args) { return this.core.getTaskByTokenHash(...args); }
  async getTask(...args) { return this.core.getTask(...args); }
  async requestApproval(...args) { return this.core.requestApproval(...args); }
  async approveByPolicy(...args) { return this.core.approveByPolicy(...args); }
  async approveByToken(...args) { return this.core.approveByToken(...args); }
  async beginDispatch(...args) { return this.core.beginDispatch(...args); }
  async finishDispatch(...args) { return this.core.finishDispatch(...args); }
  async failDispatch(...args) { return this.core.failDispatch(...args); }
  async markDispatchUnknown(...args) { return this.core.markDispatchUnknown(...args); }
  async recordRun(...args) { return this.core.recordRun(...args); }
  async cancelTask(...args) { return this.core.cancelTask(...args); }
  async getTaskSpec(...args) { return this.core.getTaskSpec(...args); }

  async coderClaim(input) {
    try {
      return await this.coder.claim(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderBind(input) {
    try {
      return await this.coder.bindEdits(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderReserveRepair(input) {
    try {
      return await this.coder.reserveRepair(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderBindRepair(input) {
    try {
      return await this.coder.bindRepairEdits(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderReleaseRepair(input) {
    try {
      return await this.coder.releaseRepair(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderResult(input) {
    try {
      return await this.coder.recordResult(input);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderQuotaUsed(day) {
    try {
      return await this.coder.quotaUsed(day);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }

  async coderGetClaim(taskId) {
    try {
      return await this.coder.getClaim(taskId);
    } catch {
      return { ok: false, error: 'internal_error' };
    }
  }
}
