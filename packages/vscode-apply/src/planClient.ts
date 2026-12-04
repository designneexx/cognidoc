import { loadInstructions } from '@cognidoc/apply';
import { ServerClient, type PlanLink } from './serverClient';

/** Связывает список планов сервера с загрузчиком инструкций apply. */
export class PlanClient {
  constructor(private readonly server: ServerClient) {}

  listPlans(serverUrl: string): Promise<PlanLink[]> {
    return this.server.listPlans(serverUrl);
  }

  loadPlan(plan: PlanLink) {
    return loadInstructions(plan.url);
  }
}