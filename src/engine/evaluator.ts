import type { ConditionNode, LiteralValue } from '../types/rules.js';

export type FactLookup = (factKeyword: string) => unknown;

function isJsonPrimitive(val: unknown): val is string | number | boolean {
  return typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean';
}

function sameTypeEqual(a: unknown, b: unknown): boolean {
  if (!isJsonPrimitive(a) || !isJsonPrimitive(b)) return false;
  if (typeof a !== typeof b) return false;
  return a === b;
}

export function evaluateCondition(node: ConditionNode, lookup: FactLookup): boolean {
  if ('all' in node) {
    for (const child of node.all) {
      if (!evaluateCondition(child, lookup)) return false;
    }
    return true;
  }

  if ('any' in node) {
    for (const child of node.any) {
      if (evaluateCondition(child, lookup)) return true;
    }
    return false;
  }

  if ('not' in node) {
    return !evaluateCondition(node.not, lookup);
  }

  const factVal = lookup(node.fact);

  if (node.op === 'is_missing') {
    return factVal === undefined || factVal === null;
  }

  // For every operator except is_missing, missing or null fact evaluates to false
  if (factVal === undefined || factVal === null) {
    return false;
  }

  switch (node.op) {
    case 'eq': {
      if (Array.isArray(node.value) || node.value === null) return false;
      return sameTypeEqual(factVal, node.value);
    }

    case 'neq': {
      if (Array.isArray(node.value) || node.value === null) return false;
      if (!isJsonPrimitive(factVal) || typeof factVal !== typeof node.value) {
        return false;
      }
      return factVal !== node.value;
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof factVal !== 'number' || typeof node.value !== 'number') {
        return false;
      }
      if (node.op === 'gt') return factVal > node.value;
      if (node.op === 'gte') return factVal >= node.value;
      if (node.op === 'lt') return factVal < node.value;
      return factVal <= node.value;
    }

    case 'in': {
      if (!Array.isArray(node.value) || !isJsonPrimitive(factVal)) return false;
      for (const el of node.value) {
        if (sameTypeEqual(factVal, el)) return true;
      }
      return false;
    }

    case 'not_in': {
      if (!Array.isArray(node.value) || !isJsonPrimitive(factVal)) return false;
      for (const el of node.value) {
        if (sameTypeEqual(factVal, el)) return false;
      }
      return true;
    }

    case 'contains_any': {
      if (typeof factVal !== 'string' || !Array.isArray(node.value)) return false;
      if (node.value.length === 0) return false;
      const normFact = factVal.normalize('NFC').toLowerCase();
      for (const el of node.value as LiteralValue[]) {
        if (typeof el === 'string') {
          const normEl = el.normalize('NFC').toLowerCase();
          if (normFact.includes(normEl)) return true;
        }
      }
      return false;
    }
  }
}
