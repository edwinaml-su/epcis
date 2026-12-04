/**
 * Caso de uso de captura EPCIS: aceptar (validación síncrona, 202) y procesar
 * (persistencia append-only + proyección al grafo + RCA embebido), en cola pgmq o en línea.
 */
import type { Env } from '../config/env.js';
import { indexEvent, type IndexedEvent } from '../domain/epcis.js';
import { projectEvent } from '../domain/graph-projection.js';
import { findEmbeddedRca, RcaInputSchema } from '../domain/rca.js';
import { documentHashes, eventsOf } from '../epcis/hash/event-hash.js';
import { parseJsonPreservingNumbers } from '../epcis/hash/py-compat.js';
import { validateCaptureDocument, type ValidationIssue } from '../epcis/validation.js';
import type { Logger } from '../lib/logger.js';
import { HttpProblem } from '../lib/problem.js';
import type { CaptureJob, CaptureJobRepository, CaptureQueue, UnitOfWork } from '../ports/index.js';
import type { RcaService } from './rca.js';

export type Background = (task: () => Promise<void>) => void;

export interface PreparedCapture {
  document: Record<string, unknown>;
  /** hash canónico por evento (calculado sobre el texto original, precisión exacta) */
  hashes: string[];
}

export interface CaptureServiceDeps {
  env: Env;
  logger: Logger;
  uow: UnitOfWork;
  jobs: CaptureJobRepository;
  queue: CaptureQueue;
  rca: RcaService;
  background: Background;
}

const MAX_ATTEMPTS = 3;

export class CaptureService {
  constructor(private readonly d: CaptureServiceDeps) {}

  /** Valida y prepara el documento. Lanza HttpProblem 400/413/422. */
  prepare(rawBody: string): PreparedCapture {
    let document: unknown;
    let exact: unknown;
    try {
      document = JSON.parse(rawBody);
      exact = parseJsonPreservingNumbers(rawBody);
    } catch {
      throw new HttpProblem(400, 'JSON inválido', 'El cuerpo no es JSON válido');
    }
    const v = validateCaptureDocument(document, {
      maxEvents: this.d.env.CAPTURE_MAX_EVENTS,
      forbiddenKeys: this.d.env.FORBIDDEN_EXTENSION_KEYS,
    });
    if (!v.ok) {
      if (v.kind === 'too_many_events')
        throw new HttpProblem(413, 'Demasiados eventos', v.issues[0]?.message);
      if (v.kind === 'forbidden_keys') {
        throw new HttpProblem(
          422,
          'Datos sensibles no permitidos',
          'La API traza productos, no pacientes',
          { errors: v.issues },
        );
      }
      throw new HttpProblem(
        400,
        'Documento EPCIS inválido',
        'No cumple el JSON Schema de EPCIS 2.0',
        { errors: v.issues },
      );
    }
    const doc = document as Record<string, unknown>;
    // RCA embebido: se valida ya, para no aceptar (202) algo que luego fallará
    const rcaIssues: ValidationIssue[] = [];
    eventsOf(doc).forEach((ev, i) => {
      const embedded = findEmbeddedRca(ev, doc['@context'], this.d.env.RCA_NAMESPACE);
      if (embedded === undefined) return;
      const r = RcaInputSchema.safeParse(embedded);
      if (!r.success) {
        for (const iss of r.error.issues.slice(0, 5)) {
          rcaIssues.push({
            path: `/epcisBody/eventList/${i}/rca:analysis/${iss.path.join('/')}`,
            message: iss.message,
          });
        }
      }
    });
    if (rcaIssues.length)
      throw new HttpProblem(400, 'Análisis RCA embebido inválido', undefined, {
        errors: rcaIssues,
      });

    const hashes = documentHashes(exact as Record<string, unknown>).map((h) => h.hash);
    return { document: doc, hashes };
  }

  /** Crea el job y lo encola (o lo procesa en línea si no hay pgmq). */
  async accept(
    prepared: PreparedCapture,
    sourceSystem: string,
    clientId: string,
  ): Promise<CaptureJob> {
    const job = await this.d.jobs.create({
      sourceSystem,
      clientId,
      eventCount: prepared.hashes.length,
    });
    if (await this.d.queue.available()) {
      await this.d.queue.enqueue(job.id, { ...prepared });
      this.d.background(async () => {
        await this.drain();
      });
    } else {
      await this.process(job.id, prepared);
    }
    return job;
  }

  /** Procesa un job dentro de una transacción. Idempotente por eventID. */
  async process(
    jobId: string,
    prepared: PreparedCapture,
  ): Promise<'completed' | 'failed' | 'skipped'> {
    const job = await this.d.jobs.get(jobId);
    if (!job || job.status === 'completed' || job.status === 'failed') return 'skipped';
    await this.d.jobs.markRunning(jobId);
    const { document, hashes } = prepared;
    const context = document['@context'];
    try {
      await this.d.uow.run(async (repos) => {
        const events = eventsOf(document);
        const indexed: IndexedEvent[] = events.map((e, i) => indexEvent(e, hashes[i]!));
        const { inserted } = await repos.events.insert(
          indexed.map((e) => ({
            ...e,
            sourceSystem: job.sourceSystem,
            captureId: job.id,
            context,
          })),
        );
        const plans = inserted.map((e) => projectEvent(e, job.sourceSystem));
        const nodeMap = await repos.graph.upsertNodes(plans.flatMap((p) => p.nodes));
        void nodeMap;
        await repos.graph.addEdges(plans.flatMap((p) => p.edges));

        for (const e of inserted) {
          const embedded = findEmbeddedRca(e.document, context, this.d.env.RCA_NAMESPACE);
          if (embedded === undefined) continue;
          const input = RcaInputSchema.parse(embedded);
          if (!input.problem.eventIDs.includes(e.eventId))
            input.problem.eventIDs.unshift(e.eventId);
          await this.d.rca.createWithin(repos, input, job.sourceSystem, job.clientId, {
            sourceSystems: [job.sourceSystem],
          });
        }
        await repos.jobs.complete(job.id);
      });
      return 'completed';
    } catch (err) {
      const message =
        err instanceof HttpProblem ? (err.detail ?? err.title) : 'Error al persistir la captura';
      this.d.logger.error(
        { jobId, err: err instanceof Error ? err.message : 'unknown' },
        'capture failed',
      );
      await this.d.jobs.fail(jobId, [{ message }]);
      return 'failed';
    }
  }

  /** Vacía la cola pgmq (lo llama el background tras cada captura y el worker periódico). */
  async drain(maxMessages = 50): Promise<number> {
    if (!(await this.d.queue.available())) return 0;
    let processed = 0;
    while (processed < maxMessages) {
      const msgs = await this.d.queue.read(5, 60);
      if (!msgs.length) break;
      for (const m of msgs) {
        const prepared = m.document as unknown as PreparedCapture;
        const result = await this.process(m.jobId, prepared);
        if (result === 'failed' && m.readCount < MAX_ATTEMPTS) {
          continue; // reintento cuando venza la visibilidad
        }
        if (result === 'failed') await this.d.queue.archive(m.msgId);
        else await this.d.queue.ack(m.msgId);
        processed++;
      }
    }
    return processed;
  }
}
