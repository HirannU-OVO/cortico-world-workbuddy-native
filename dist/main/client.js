import { randomUUID } from 'node:crypto';
import { BaseProvider } from 'cortico/providers/base.ts';
import { GenerationError, unknownMeters, priceUsage } from 'cortico/core/generation.ts';
import { buildBodyAsync, effectiveRequest } from './body.js';
import { rescueRungs } from './channel-rescue.js';
import { WireApi, readBounded } from './wire.js';
import { ChatStream } from './sse.js';
import { WorkBuddyError, failure, retryAfterAt } from './errors.js';
import { deadline } from './async.js';
import { resolveEndpoint } from './endpoint.js';
import { failurePolicy, modelPriorityChain } from './pool.js';

const MODEL_FALLBACK_KINDS = new Set([
  'quota', 'account-rate', 'soft-rate', 'model-busy', 'model-queue', 'model-unavailable',
  'server', 'network', 'timeout', 'channel-reject', 'gateway-auth', 'auth-invalid', 'account-restricted',
]);

function bodyHasImageInputs(bodyJson) {
  try {
    const parsed = JSON.parse(bodyJson);
    return Array.isArray(parsed.messages) && parsed.messages.some(
      (msg) => Array.isArray(msg?.content) && msg.content.some((part) => part?.type === 'image_url'),
    );
  } catch {
    return false;
  }
}

export class WorkBuddyClient extends BaseProvider {
  constructor(name, entry, host, runtime) { super(); Object.assign(this, { name, entry, host, runtime }); }
  async respond(request, options = {}) {
    const runtime = this.runtime;
    await runtime.ensureStarted?.();
    const entry = structuredClone(options.diagnostic ? this.host.currentEntry?.() ?? this.entry : resolveEndpoint(runtime).entry ?? {});
    const origin = { ...options.origin, instance: this.name, module: 'workbuddy-native', model: entry.spec?.model ?? request.model ?? '',
      compatibilityDomain: options.origin?.compatibilityDomain ?? entry.baseUrl };
    const attempts = []; let partial = null, bytes = null;
    try {
      const chosen = effectiveRequest(request, options, entry), primaryModel = chosen.spec.model;
      const models = options.diagnostic ? [primaryModel] : modelPriorityChain(entry);
      if (!models.length) throw new WorkBuddyError('configuration');
      origin.model = primaryModel;
      return await runtime.run(async ({ signal, valid }) => {
        if (!options.diagnostic) await runtime.reconcileDepletedAccounts?.(entry, signal);
        const flightId = randomUUID(), generationId = randomUUID();
        const sessionId = options.sessionId ?? options.role ?? randomUUID();
        const maxAttemptsPerModel = options.diagnostic ? 1 : Math.max(3, (entry.options?.pool?.memberAccountIds?.length ?? 1) + 2);
        const configuredTimeoutMs = entry.options?.requestTimeoutMs;
        const attemptTimeoutMs = configuredTimeoutMs ?? (models.length > 1 ? 120_000 : 300_000);
        const outerTimeoutMs = configuredTimeoutMs
          ? Math.min(600_000, configuredTimeoutMs * models.length)
          : Math.min(600_000, attemptTimeoutMs * Math.max(2, models.length));
        const wire = new WireApi(entry), revision = runtime.selectionRevision(entry);
        const outerBudget = deadline(signal, outerTimeoutMs);
        let lastError = new WorkBuddyError('protocol');
        let switchedFromModel = null, modelFailoverReason = null;
        let streamCommitted = false;

        try {
          for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
            if (!valid() || signal?.aborted || outerBudget.signal.aborted) {
              throw new WorkBuddyError(outerBudget.signal.reason?.name === 'TimeoutError' && !signal?.aborted ? 'timeout' : 'cancelled');
            }
            const model = models[modelIndex];
            origin.model = model;
            const attemptSpec = { ...chosen.spec, model };
            const attemptRequest = { ...chosen.request, model };
            const body = await buildBodyAsync(attemptRequest, attemptSpec, { ...options, nativeSpec: attemptSpec },
              this.host.keepThinking?.() !== false, { readBlob: (h) => this.host.readBlob?.(h) ?? null });
            bytes = Buffer.byteLength(body);

            if (!options.diagnostic && models.length > 1 && modelIndex + 1 < models.length && bodyHasImageInputs(body)) {
              const catModel = [...runtime.catalogs.values()].flatMap((c) => c.models ?? []).find((row) => row.id === model);
              if (catModel && catModel.inputImages === false) {
                lastError = new WorkBuddyError('model-unavailable');
                switchedFromModel ??= model;
                modelFailoverReason ??= 'multimodal-unsupported';
                continue;
              }
            }

            let accountId;
            try {
              accountId = runtime.selectedAccount(entry, { model });
            } catch (error) {
              lastError = error instanceof WorkBuddyError ? error : new WorkBuddyError('configuration');
              if (!options.diagnostic && modelIndex + 1 < models.length) {
                switchedFromModel ??= model;
                modelFailoverReason ??= lastError.kind;
                continue;
              }
              throw lastError;
            }

            const used = new Set(), refreshed = new Set(), networkRetried = new Set();
            let busyWaited = false, gatewayRotated = false;
            let switchedFrom = null, failoverReason = null;
            let currentBody = body, cachedRungs = null;
            const rescuedRungs = new Set();

            const rotate = async (kind) => {
              if (options.diagnostic || (kind === 'gateway-auth' && gatewayRotated)) return false;
              const next = runtime.nextAccount(entry, used, kind, { model });
              if (!next) return false;
              if (kind === 'gateway-auth') gatewayRotated = true;
              switchedFrom ??= accountId;
              failoverReason ??= kind;
              await runtime.pause(2000, outerBudget.signal);
              accountId = next;
              currentBody = body;
              return true;
            };

            let modelExhausted = false;
            for (let ordinal = 0; ordinal < maxAttemptsPerModel; ) {
              if (!valid() || signal?.aborted || outerBudget.signal.aborted) {
                throw new WorkBuddyError(outerBudget.signal.reason?.name === 'TimeoutError' && !signal?.aborted ? 'timeout' : 'cancelled');
              }
              const attemptBudget = deadline(outerBudget.signal, attemptTimeoutMs);
              const attemptSignal = runtime.accountSignal(accountId, attemptBudget.signal);
              let lease;
              try {
                lease = { ...runtime.accounts.credential(accountId), accountId };
                if (!options.diagnostic && lease.credential.expiresAtMs > 0 && lease.credential.expiresAtMs <= Date.now() + 300_000 && !refreshed.has(accountId)) {
                  refreshed.add(accountId);
                  lease = { ...await runtime.refreshAccount(accountId, lease, entry, attemptSignal), accountId };
                }
                runtime.checkCooldown(accountId, model);
              } catch (error) {
                attemptBudget.dispose();
                lastError = error instanceof WorkBuddyError ? error : new WorkBuddyError('configuration');
                used.add(accountId);
                if (ordinal + 1 < maxAttemptsPerModel && await rotate(lastError.kind)) { ordinal++; continue; }
                modelExhausted = true;
                break;
              }

              used.add(accountId); runtime.lastUsed.set(accountId, Date.now());
              runtime.inFlight.set(flightId, { requestId: flightId, accountId, credentialVersion: lease.version, modelId: model,
                selectionRevision: revision, process: { pid: process.pid, type: process.type ?? 'node' } });
              const started = Date.now(), attempt = { id: randomUUID(), generationId, ordinal: attempts.length, origin: structuredClone(origin),
                startedAt: new Date(started).toISOString(), elapsedMs: 0, requestId: null, responseId: null, outcome: 'failed', status: null,
                serviceTier: null, requestedServiceTier: null, purpose: options.diagnostic ? 'diagnostic' : 'generation', meters: unknownMeters(), charges: [] };
              const stream = new ChatStream(attemptRequest, currentBody, { onEvent: options.onEvent, signal: attemptSignal });
              const quotes = options.quote?.({ startedAt: attempt.startedAt, requestedServiceTier: null }) ?? [];
              let response, action = 'stop', waitMs = 0;
              try {
                response = await wire.openChat(lease, currentBody, this.name + '\0' + sessionId, attemptSignal);
                attempt.status = response.status; attempt.requestId = response.headers.get('x-request-id');
                if (!response.ok || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''))
                  throw failure({ status: response.status, body: await readBounded(response, attemptSignal), headers: response.headers });
                partial = await stream.consume(response);
                if (!valid() || attemptSignal.aborted) {
                  const timedOut = !signal?.aborted && (attemptBudget.signal.reason?.name === 'TimeoutError' || outerBudget.signal.reason?.name === 'TimeoutError');
                  throw new WorkBuddyError(timedOut ? 'timeout' : 'cancelled');
                }
                attempt.outcome = partial.status;
                const success = { at: new Date().toISOString(), accountId, model, responseModel: stream.reportedModel ?? null, status: partial.status,
                  purpose: options.diagnostic ? 'diagnostic' : 'generation',
                  origin: structuredClone(origin), sessionId: options.sessionId ?? null, generationId,
                  ...(switchedFrom ? { switchedFrom, failoverReason } : {}),
                  ...(switchedFromModel ? { switchedFromModel, modelFailoverReason } : {}) };
                if (options.diagnostic) runtime.lastDiagnostic = success;
                else if (partial.status === 'completed') {
                  runtime.lastSuccessfulAccountId = accountId; runtime.lastModelId = stream.reportedModel ?? model; runtime.lastError = null; runtime.lastSuccess = success;
                  if (options.sessionId) {
                    runtime.sessionBindings.set(options.sessionId, { accountId, model, responseModel: success.responseModel, at: success.at, generationId, purpose: 'generation', origin: structuredClone(origin) });
                    if (runtime.sessionBindings.size > 1000) runtime.sessionBindings.delete(runtime.sessionBindings.keys().next().value);
                  }
                }
                if (!options.diagnostic) runtime.invalidateCredits(accountId);
                return { response: partial, origin, attempts };
              } catch (error) {
                partial = stream.snapshot();
                if (stream.committed) streamCommitted = true;
                lastError = error instanceof WorkBuddyError ? error : new WorkBuddyError('network');
                if (signal?.aborted || !valid()) {
                  lastError = new WorkBuddyError('cancelled');
                  attempt.outcome = 'aborted';
                } else if (attemptSignal.aborted) {
                  const timedOut = attemptBudget.signal.reason?.name === 'TimeoutError' || outerBudget.signal.reason?.name === 'TimeoutError';
                  lastError = new WorkBuddyError(timedOut ? 'timeout' : 'cancelled');
                  attempt.outcome = 'aborted';
                }
                if (lastError.kind !== 'cancelled') {
                  if (lastError.kind === 'auth-invalid' && (refreshed.has(accountId) || options.diagnostic)) runtime.accounts.markInvalid(accountId, lease.version);
                  if (lastError.kind === 'model-queue' && wire.lastChatContext) runtime.queues.capture(flightId, wire.lastChatContext, lastError.detail.queue);
                  if (!options.diagnostic && !stream.committed) {
                    if (lastError.kind === 'channel-reject') {
                      cachedRungs ??= rescueRungs(body);
                      const nextRung = cachedRungs.find((rung) => !rescuedRungs.has(rung.name));
                      if (nextRung) {
                        rescuedRungs.add(nextRung.name);
                        currentBody = nextRung.body;
                        action = 'rescue';
                      }
                    } else if (ordinal + 1 < maxAttemptsPerModel) {
                      if (lastError.kind === 'auth-invalid' && !refreshed.has(accountId)) action = 'refresh';
                      else if (['network', 'server'].includes(lastError.kind) && !networkRetried.has(accountId) && !outerBudget.signal.aborted) {
                        networkRetried.add(accountId); action = 'retry';
                        waitMs = Math.max(1000, (retryAfterAt(response?.headers.get('retry-after')) ?? Date.now()) - Date.now());
                      } else if (lastError.kind === 'model-busy' && !busyWaited && failurePolicy(entry.options?.pool, 'model-busy') === 'wait') {
                        const until = Math.max(1000, (lastError.detail.retryAt ?? Date.now() + 1000) - Date.now());
                        if (until <= 60000) { busyWaited = true; waitMs = until; action = 'retry'; }
                      } else if (runtime.nextAccount(entry, used, lastError.kind, { model })) action = 'rotate';
                    }
                  }
                  if (!options.diagnostic) {
                    runtime.lastError = lastError.detail;
                    if (lastError.kind !== 'channel-reject' && !['refresh', 'retry', 'rescue'].includes(action)) {
                      runtime.noteCooldown(accountId, model, lastError);
                    }
                  }
                }
              } finally {
                attemptBudget.dispose();
                attempt.elapsedMs = Date.now() - started; attempt.responseId = partial?.id ?? null;
                attempt.meters = stream.meters(); attempt.serviceTier = stream.assembly.serviceTier();
                attempt.charges = priceUsage(attempt.meters, quotes, attempt.serviceTier); attempts.push(attempt);
                runtime.attemptAudit.push({ attemptId: attempt.id, generationId, accountId, credentialVersion: lease.version,
                  model, outcome: attempt.outcome, error: attempt.outcome === 'failed' || attempt.outcome === 'aborted' ? lastError.kind : null,
                  startedAt: attempt.startedAt, elapsedMs: attempt.elapsedMs, attempt: attempt.ordinal + 1,
                  ...(switchedFrom ? { switchedFrom, failoverReason } : {}),
                  ...(switchedFromModel ? { switchedFromModel, modelFailoverReason } : {}) });
                if (runtime.attemptAudit.length > 1000) runtime.attemptAudit.splice(0, runtime.attemptAudit.length - 1000);
              }
              if (action === 'rescue') continue;
              ordinal++;
              if (action === 'refresh') {
                refreshed.add(accountId);
                try { await runtime.refreshAccount(accountId, lease, entry, outerBudget.signal); }
                catch (error) {
                  lastError = error instanceof WorkBuddyError ? error : new WorkBuddyError('protocol');
                  if (lastError.kind === 'auth-invalid') runtime.accounts.markInvalid(accountId, lease.version);
                  if (!options.diagnostic) runtime.noteCooldown(accountId, model, lastError);
                  if (await rotate(lastError.kind)) continue;
                  modelExhausted = true;
                  break;
                }
              } else if (action === 'retry') await runtime.pause(waitMs, outerBudget.signal);
              else if (action === 'rotate' && await rotate(lastError.kind)) continue;
              else { modelExhausted = true; break; }
            }

            if (modelExhausted && !options.diagnostic && !streamCommitted && !signal?.aborted && !outerBudget.signal.aborted &&
                modelIndex + 1 < models.length && MODEL_FALLBACK_KINDS.has(lastError.kind)) {
              switchedFromModel ??= model;
              modelFailoverReason ??= lastError.kind;
              await runtime.pause(500, outerBudget.signal);
              continue;
            }
            throw lastError;
          }
          throw lastError;
        } finally { runtime.inFlight.delete(flightId); outerBudget.dispose(); }
      }, options.signal);
    } catch (error) {
      const safe = error instanceof WorkBuddyError ? error : new WorkBuddyError('protocol');
      const result = new GenerationError(safe.message, attempts, partial, origin, safe.detail.status, JSON.stringify(safe.detail), { cause: safe, requestBytes: bytes });
      result.kind = safe.kind; throw result;
    }
  }
}
