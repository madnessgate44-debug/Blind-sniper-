import { makePlanProvider } from './plan_provider.js';

export function withPlanProvider(tctx) {
  if (!tctx || typeof tctx !== 'object' || !tctx.env || typeof tctx.env !== 'object') {
    return tctx;
  }
  const planEnv = {
    ...tctx.env,
    GH_REPO: tctx.env.GH_TASK_REPO
  };
  const { listRepoFiles, planModel } = makePlanProvider(planEnv, tctx.fetchImpl);
  return {
    ...tctx,
    listRepoFiles,
    planModel
  };
}
