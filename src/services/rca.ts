import { randomUUID } from 'node:crypto';
import {
  buildRcaGraph,
  formatChain,
  problemKey,
  referencedEventIds,
  type RcaInput,
} from '../domain/rca.js';
import { HttpProblem } from '../lib/problem.js';
import type { AccessScope, TxRepos, UnitOfWork } from '../ports/index.js';

export class RcaService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly maxWhys: number,
  ) {}

  async create(input: RcaInput, sourceSystem: string, createdBy: string, scope: AccessScope) {
    return this.uow.run((repos) => this.createWithin(repos, input, sourceSystem, createdBy, scope));
  }

  /** Crea el análisis dentro de una transacción existente (p. ej. desde la captura). */
  async createWithin(
    repos: TxRepos,
    input: RcaInput,
    sourceSystem: string,
    createdBy: string,
    scope: AccessScope,
  ) {
    if (input.whys.length > this.maxWhys) {
      throw new HttpProblem(422, 'Demasiados porqués', `Máximo ${this.maxWhys}`);
    }
    // Evidencias: deben existir y ser visibles para el cliente (autorización por objeto)
    const refs = referencedEventIds(input);
    const found = new Set(await repos.events.existing(refs, scope));
    const missing = refs.filter((r) => !found.has(r));
    if (missing.length) {
      throw new HttpProblem(
        422,
        'Evidencias inexistentes',
        'Hay eventIDs que no existen o no son visibles',
        {
          missing: missing.slice(0, 20),
        },
      );
    }
    const id = randomUUID();
    const plan = buildRcaGraph(id, input, sourceSystem);
    const nodeIds = await repos.graph.upsertNodes(plan.nodes);
    await repos.graph.addEdges(plan.edges);
    const problemNodeId = nodeIds.get(problemKey(id));
    if (!problemNodeId) throw new Error('nodo Problem no creado');
    return repos.rca.create({
      id,
      title: input.title,
      problemNodeId,
      problemKey: problemKey(id),
      sourceSystem,
      createdBy,
    });
  }

  async get(id: string, scope: AccessScope) {
    return this.uow.run(async (repos) => {
      const rec = await repos.rca.get(id, scope);
      if (!rec) return null;
      const chain = await repos.graph.whyChain(rec.problemKey, this.maxWhys + 2);
      return { rec, chain: formatChain(chain) };
    });
  }
}
