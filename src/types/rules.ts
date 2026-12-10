export type RuleDecision = 'APPROVE' | 'HOLD' | 'DECLINE';

export type Operator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains_any'
  | 'is_missing';

export type LiteralValue = string | number | boolean | null;

export type ConditionNode =
  | {
      fact: string;
      op: Operator;
      value: LiteralValue | LiteralValue[];
    }
  | { all: ConditionNode[] }
  | { any: ConditionNode[] }
  | { not: ConditionNode };

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: ConditionNode;
  then: {
    decision: RuleDecision;
    reason: string;
    freeze: boolean;
  };
  stop: boolean;
  referencedFacts: string[];
}

export interface CompiledRuleset {
  version: string;
  default: {
    decision: RuleDecision;
    reason: string;
  };
  rules: CompiledRule[];
  /** Non-event.* facts & features read by enabled rules, in deterministic order */
  enabledFacts: string[];
}
