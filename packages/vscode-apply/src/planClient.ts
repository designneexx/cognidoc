import { assertSameTarget, loadInstructions } from '@cognidoc/apply';
import { ServerClient, type PlanLink } from './serverClient';

/** Связывает список планов сервера с загрузчиком инструкций apply. */
export class PlanClient {
  constructor(
    private readonly server: ServerClient,
    private readonly load = loadInstructions,
  ) {}

  listPlans(serverUrl: string, rootId?: string): Promise<PlanLink[]> {
    return this.server.listPlans(serverUrl, rootId);
  }

  async loadPlan(plan: PlanLink) {
    const loaded = await this.load(plan.url);
    assertSameTarget(plan.target, loaded.instructions.target);
    return loaded;
  }
}
