import { hasModule, PLANS, type Module } from '@esmart/core/domain/plan';
import type { PlanTier } from '@esmart/core/types';
import type { Access } from './connectors/types';

/**
 * Whether a business's plan can hold a kind of record, so a connector lists everything it finds but offers
 * only what the plan includes. The plan's own table decides (the one Smart enforces), so the two never disagree.
 * A kind that needs no feature is always available.
 */
export function accessFor(plan: PlanTier, module?: Module | 'otherContacts'): Access {
  // Smart's Free plan brings customers over in bulk and nothing else; any paid plan brings other kinds of contact too.
  if (module === 'otherContacts') {
    if (plan !== 'free') return { state: 'available' };
    return { state: 'locked', requires: 'Smart Basic', message: 'Included in Smart Basic. Your business is on the Free plan.' };
  }
  if (!module || hasModule(plan, module)) return { state: 'available' };
  const requires = PLANS.find((p) => hasModule(p.key, module))?.name ?? 'a higher plan';
  return { state: 'locked', requires, message: `Included in ${requires}. Your business is on the ${PLANS.find((p) => p.key === plan)?.name ?? 'current'} plan.` };
}

