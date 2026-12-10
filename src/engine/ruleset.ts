import type { FactValue } from '../types/responses.js';
import type { CompiledRule, CompiledRuleset, RuleDecision } from '../types/rules.js';
import { evaluateCondition } from './evaluator.js';
import { computeFactsForRuleset, getEventField, type EvaluationContext } from './features.js';

export interface RulesetEvalResult {
  decision: RuleDecision;
  reason_codes: string[];
  matched_rules: string[];
  freezeCandidate: boolean;
  facts: Record<string, FactValue>;
}

const DECISION_SEVERITY: Record<RuleDecision, number> = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

export function evaluateRuleset(
  ruleset: CompiledRuleset,
  ctx: EvaluationContext
): RulesetEvalResult {
  const facts = computeFactsForRuleset(ruleset.enabledFacts, ctx);

  const lookup = (keyword: string): unknown => {
    if (keyword.startsWith('event.')) {
      return getEventField(ctx.event, keyword);
    }
    if (Object.hasOwn(facts, keyword)) {
      return facts[keyword];
    }
    return null;
  };

  const matched: CompiledRule[] = [];

  for (const rule of ruleset.rules) {
    if (!rule.enabled) continue;
    if (evaluateCondition(rule.when, lookup)) {
      matched.push(rule);
      if (rule.stop) break;
    }
  }

  if (matched.length === 0) {
    return {
      decision: ruleset.default.decision,
      reason_codes: [ruleset.default.reason],
      matched_rules: [],
      freezeCandidate: false,
      facts,
    };
  }

  let finalDecision: RuleDecision = matched[0].then.decision;
  for (let i = 1; i < matched.length; i++) {
    const d = matched[i].then.decision;
    if (DECISION_SEVERITY[d] > DECISION_SEVERITY[finalDecision]) {
      finalDecision = d;
    }
  }

  const reasons: string[] = [];
  const seenReasons = new Set<string>();
  for (const r of matched) {
    if (r.then.reason !== 'NONE' && !seenReasons.has(r.then.reason)) {
      seenReasons.add(r.then.reason);
      reasons.push(r.then.reason);
    }
  }
  if (reasons.length === 0) {
    reasons.push('NONE');
  }

  const freezeCandidate =
    finalDecision === 'DECLINE' &&
    matched.some((r) => r.then.decision === 'DECLINE' && r.then.freeze);

  return {
    decision: finalDecision,
    reason_codes: reasons,
    matched_rules: matched.map((r) => r.id),
    freezeCandidate,
    facts,
  };
}
