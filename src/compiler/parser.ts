import type { RawRule, RawRuleset } from '../types/events.js';
import type {
  CompiledRule,
  CompiledRuleset,
  ConditionNode,
  LiteralValue,
  Operator,
  RuleDecision,
} from '../types/rules.js';
import { isKnownNonEventFact } from './keywords.js';

export class CompilationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompilationError';
  }
}

interface MaskedText {
  masked: string;
  strings: string[];
}

/**
 * Replaces double-quoted string literals with placeholders __STR_i__
 * while preserving exact case, spacing, and Unicode (including Bangla).
 */
function maskQuotedStrings(input: string): MaskedText {
  const strings: string[] = [];
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] === '"') {
      let j = i + 1;
      let val = '';
      let closed = false;
      while (j < input.length) {
        if (input[j] === '\\' && j + 1 < input.length) {
          const next = input[j + 1];
          if (next === '"' || next === '\\') {
            val += next;
            j += 2;
            continue;
          }
        }
        if (input[j] === '"') {
          closed = true;
          j++;
          break;
        }
        val += input[j];
        j++;
      }
      if (!closed) {
        throw new CompilationError('Unclosed string literal in rule text');
      }
      const idx = strings.length;
      strings.push(val);
      out += `__STR_${idx}__`;
      i = j;
    } else {
      out += input[i];
      i++;
    }
  }
  return { masked: out, strings };
}

function resolveStringToken(token: string, strings: string[]): string | null {
  const m = /^__STR_(\d+)__$/.exec(token.trim());
  if (!m) return null;
  return strings[Number(m[1])] ?? null;
}

function cleanText(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function stripTrailingPunct(s: string): string {
  return s.replace(/[.,;:\s]+$/g, '').trim();
}

function stripLeadingConnectors(s: string): string {
  return s
    .replace(/^(?:(?:and\s+)?on\s+top\s+of\s+(?:both\s+of\s+those|all\s+of\s+those|that)\s*,?\s*)/i, '')
    .replace(/^(?:(?:and\s+)?also\s*,?\s*)/i, '')
    .trim();
}

function unwrapOuterParens(s: string): string {
  let cur = s.trim();
  while (cur.startsWith('(') && cur.endsWith(')')) {
    let depth = 0;
    let matchesEnd = true;
    for (let i = 0; i < cur.length; i++) {
      if (cur[i] === '(') depth++;
      else if (cur[i] === ')') {
        depth--;
        if (depth === 0 && i < cur.length - 1) {
          matchesEnd = false;
          break;
        }
      }
    }
    if (!matchesEnd || depth !== 0) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

interface ParsedOutcome {
  decision: RuleDecision;
  reason: string;
  freeze: boolean;
}

function parseReasonPhrase(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\baccount\s+takeover\b/.test(lower)) return 'ACCOUNT_TAKEOVER';
  if (/\bmule\s+activity\b/.test(lower)) return 'MULE_ACTIVITY';
  if (/\bsocial\s+engineering\s+scam\b/.test(lower)) return 'SOCIAL_ENGINEERING_SCAM';
  if (/\bcard\s+testing\b/.test(lower)) return 'CARD_TESTING';
  if (/\bdormant\s+reactivation\b/.test(lower)) return 'DORMANT_REACTIVATION';
  if (/\bno\s+fraud\s+reason\b/.test(lower)) return 'NONE';
  return null;
}

function parseOutcomeClause(outcomeText: string): ParsedOutcome {
  const lower = outcomeText.toLowerCase();
  let decision: RuleDecision | null = null;
  if (/\bdecline\b/.test(lower)) decision = 'DECLINE';
  else if (/\bhold\b/.test(lower)) decision = 'HOLD';
  else if (/\bapprove\b/.test(lower)) decision = 'APPROVE';

  if (!decision) {
    throw new CompilationError(`Missing decision in outcome: "${outcomeText}"`);
  }

  const reason = parseReasonPhrase(outcomeText);
  if (!reason) {
    throw new CompilationError(`Missing fraud reason in outcome: "${outcomeText}"`);
  }

  const freeze = /\bfreeze\s+the\s+account\b/.test(lower);
  if (freeze && decision !== 'DECLINE') {
    throw new CompilationError(`Freeze is only valid on DECLINE rules: "${outcomeText}"`);
  }

  return { decision, reason, freeze };
}

function extractStopFlag(masked: string): { rest: string; stop: boolean } {
  const stopTrueRe =
    /(?:[.,;]\s*)?(?:(?:once|when|if)\s+(?:that|it|this)\s+matches\s*,?\s*)?(?:,?\s*(?:and\s+)?)?(?:don't|do\s+not)\s+check\s+(?:any\s+)?further\s+rules\.?\s*$/i;
  const stopFalseRe =
    /(?:[.,;]\s*)?(?:(?:once|when|if)\s+(?:that|it|this)\s+matches\s*,?\s*)?(?:,?\s*(?:and\s+)?)?keep\s+checking\s+the\s+rest\.?\s*$/i;

  // Also allow stop clause right before "if"/"when" when outcome+stop come first
  const inlineStopTrueRe =
    /(?:,?\s*(?:and\s+)?)(?:don't|do\s+not)\s+check\s+(?:any\s+)?further\s+rules(?=\s*,?\s*(?:if|when)\b)/i;
  const inlineStopFalseRe =
    /(?:,?\s*(?:and\s+)?)keep\s+checking\s+the\s+rest(?=\s*,?\s*(?:if|when)\b)/i;

  if (stopTrueRe.test(masked)) {
    return { rest: cleanText(masked.replace(stopTrueRe, '')), stop: true };
  }
  if (stopFalseRe.test(masked)) {
    return { rest: cleanText(masked.replace(stopFalseRe, '')), stop: false };
  }
  if (inlineStopTrueRe.test(masked)) {
    return { rest: cleanText(masked.replace(inlineStopTrueRe, '')), stop: true };
  }
  if (inlineStopFalseRe.test(masked)) {
    return { rest: cleanText(masked.replace(inlineStopFalseRe, '')), stop: false };
  }

  // Fallback: check anywhere outside quotes as a standalone sentence
  const sentenceStopTrue = /(?:^|[.;]\s*)(?:(?:once|when|if)\s+(?:that|it|this)\s+matches\s*,?\s*)?(?:don't|do\s+not)\s+check\s+(?:any\s+)?further\s+rules\.?/i;
  const sentenceStopFalse = /(?:^|[.;]\s*)(?:(?:once|when|if)\s+(?:that|it|this)\s+matches\s*,?\s*)?keep\s+checking\s+the\s+rest\.?/i;

  if (sentenceStopTrue.test(masked)) {
    return { rest: cleanText(masked.replace(sentenceStopTrue, '')), stop: true };
  }
  if (sentenceStopFalse.test(masked)) {
    return { rest: cleanText(masked.replace(sentenceStopFalse, '')), stop: false };
  }

  throw new CompilationError(`Missing stop/continue directive in rule text`);
}

function stripConnectiveTail(cond: string): string {
  return cond
    .replace(
      /\s*[.;,]?\s*(?:and\s+)?(?:when|if|once|where)\s+(?:both|all|either|any|these|those|that|this|they|it|each)(?:\s+(?:two|three|four|five|\d+))?(?:\s+of\s+(?:them|these|those|that))?(?:\s+(?:hold|holds|are\s+true|is\s+true|apply|applies|match|matches|happen|happens|come\s+together|are\s+met|is\s+met|is\s+the\s+case))?\s*[.,;]?\s*$/i,
      ''
    )
    .trim();
}

function splitConditionAndOutcome(rest: string): { condText: string; outcome: ParsedOutcome } {
  const trimmed = cleanText(rest);

  // Pattern B: Outcome first, e.g. "Decline it as an account takeover and freeze the account when ..."
  const outcomeFirstRe =
    /^((?:approve|hold|decline)\b[\s\S]*?)(?:\s+(?:when|if)\s+)([\s\S]+)$/i;
  const mFirst = outcomeFirstRe.exec(trimmed);
  if (mFirst) {
    // Verify mFirst[1] actually contains a valid reason so we don't misfire on unexpected text
    if (parseReasonPhrase(mFirst[1])) {
      const outcome = parseOutcomeClause(mFirst[1]);
      const condText = stripTrailingPunct(mFirst[2]);
      return { condText, outcome };
    }
  }

  // Pattern A: Condition first, e.g. "If <COND>, then decline it as ..." or "When <COND>, hold it..."
  // Outcome is in the final clause after ", then " / ", " / ". "
  const outcomeTailRe =
    /^(?:(?:if|when)\s+)?([\s\S]+?)(?:[,.;]\s*(?:then\s+)?|\s+then\s+)((?:approve|hold|decline)\b(?:\s+it)?(?:\s+for\s+(?:the\s+)?analysts)?[\s\S]*)$/i;
  const mTail = outcomeTailRe.exec(trimmed);
  if (mTail && parseReasonPhrase(mTail[2])) {
    const outcome = parseOutcomeClause(mTail[2]);
    let condText = mTail[1].trim();
    condText = condText.replace(/^(?:if|when)\s+/i, '').trim();
    condText = stripTrailingPunct(stripConnectiveTail(condText));
    return { condText, outcome };
  }

  throw new CompilationError(`Could not separate condition and outcome in: "${trimmed}"`);
}

// ---------- Value / Literal Parsing ----------

const ENUM_PHRASE_MAP: Array<[RegExp, string]> = [
  [/^(?:sent\s+(?:by|over|via)\s+)?NPSB$/i, 'NPSB'],
  [/^(?:sent\s+(?:by|over|via)\s+)?BEFTN$/i, 'BEFTN'],
  [/^(?:sent\s+(?:by|over|via)\s+)?RTGS$/i, 'RTGS'],
  [/^(?:an?\s+)?INTERNAL(?:\s+transfer)?$/i, 'INTERNAL'],
  [/^ONLINE$/i, 'ONLINE'],
  [/^(?:POS|point\s+of\s+sale)$/i, 'POS'],
  [/^FRAUD$/i, 'FRAUD'],
  [/^(?:LEGIT|legitimate)$/i, 'LEGIT'],
  [/^STUDENT(?:\s+customers?)?$/i, 'STUDENT'],
  [/^SALARIED(?:\s+customers?)?$/i, 'SALARIED'],
  [/^BUSINESS(?:\s+customers?)?$/i, 'BUSINESS'],
  [/^ELDERLY(?:\s+customers?)?$/i, 'ELDERLY'],
  [/^(?:EXPAT_FAMILY|expat(?:\s+family)?(?:\s+customers?)?)$/i, 'EXPAT_FAMILY'],
  [/^GENERAL(?:\s+customers?)?$/i, 'GENERAL'],
  [/^(?:18-25|18\s+to\s+25)$/i, '18-25'],
  [/^(?:26-35|26\s+to\s+35)$/i, '26-35'],
  [/^(?:36-45|36\s+to\s+45)$/i, '36-45'],
  [/^(?:46-59|46\s+to\s+59)$/i, '46-59'],
  [/^(?:60\+|60\s+or\s+(?:more|older))$/i, '60+'],
  [/^(?:an?\s+)?TRANSFER$/i, 'TRANSFER'],
  [/^(?:an?\s+)?MFS[_\s]CASHOUT$/i, 'MFS_CASHOUT'],
  [/^(?:an?\s+)?MFS\s+cash-?out$/i, 'MFS_CASHOUT'],
  [/^(?:an?\s+)?CARD[_\s]TXN$/i, 'CARD_TXN'],
  [/^(?:an?\s+)?card\s+payment$/i, 'CARD_TXN'],
  [/^(?:an?\s+)?BILL[_\s]PAY$/i, 'BILL_PAY'],
  [/^(?:an?\s+)?bill\s+payment$/i, 'BILL_PAY'],
  [/^(?:an?\s+)?LOGIN$/i, 'LOGIN'],
  [/^(?:an?\s+)?SIM[_\s]SWAP$/i, 'SIM_SWAP'],
  [/^(?:an?\s+)?SIM\s+swap$/i, 'SIM_SWAP'],
  [/^(?:an?\s+)?DEVICE[_\s]CHANGE$/i, 'DEVICE_CHANGE'],
  [/^(?:an?\s+)?device\s+change$/i, 'DEVICE_CHANGE'],
  [/^(?:an?\s+)?PASSWORD[_\s]RESET$/i, 'PASSWORD_RESET'],
  [/^(?:an?\s+)?password\s+reset$/i, 'PASSWORD_RESET'],
  [/^(?:an?\s+)?BENEFICIARY[_\s]ADD$/i, 'BENEFICIARY_ADD'],
  [/^(?:an?\s+)?beneficiary\s+add$/i, 'BENEFICIARY_ADD'],
  [/^(?:an?\s+)?SALARY[_\s]CREDIT$/i, 'SALARY_CREDIT'],
  [/^(?:an?\s+)?salary\s+credit$/i, 'SALARY_CREDIT'],
  [/^(?:an?\s+)?REMITTANCE[_\s]IN$/i, 'REMITTANCE_IN'],
  [/^(?:an?\s+)?incoming\s+remittance$/i, 'REMITTANCE_IN'],
  [/^(?:an?\s+)?ANALYST[_\s]VERDICT$/i, 'ANALYST_VERDICT'],
  [/^(?:an?\s+)?analyst\s+verdict$/i, 'ANALYST_VERDICT'],
];

function parseLiteral(raw: string, strings: string[]): LiteralValue {
  let s = cleanText(raw);
  // Strip trailing units like "Taka", "minutes", "days", "times", "%"
  s = s.replace(/\s+(?:Taka|BDT|minutes?|mins?|days?|times?|hours?|%|percent)\s*$/i, '').trim();

  // Explicit typed values per Section 1.7: "the number 1", "the string __STR_0__", "the boolean true"
  const numTyped = /^the\s+number\s+(-?\d+)$/i.exec(s);
  if (numTyped) return Number(numTyped[1]);

  const strTyped = /^the\s+string\s+(__STR_\d+__)$/i.exec(s);
  if (strTyped) {
    const resolved = resolveStringToken(strTyped[1], strings);
    if (resolved !== null) return resolved;
  }

  const boolTyped = /^the\s+boolean\s+(true|false)$/i.exec(s);
  if (boolTyped) return boolTyped[1].toLowerCase() === 'true';

  // Quoted string token
  const strVal = resolveStringToken(s, strings);
  if (strVal !== null) return strVal;

  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;
  if (/^null$/i.test(s)) return null;

  if (/^-?\d+$/.test(s)) return Number(s);

  for (const [re, enumVal] of ENUM_PHRASE_MAP) {
    if (re.test(s)) return enumVal;
  }

  throw new CompilationError(`Could not parse literal value: "${raw}"`);
}

function parseListLiterals(raw: string, strings: string[]): LiteralValue[] {
  const trimmed = cleanText(raw).replace(/^(?:these\s*:?|the\s+following\s*:?)\s*/i, '').trim();
  if (/^(?:an?\s+)?empty\s+list(?:\s+of\s+values)?(?:\s*,?\s*which\s+is\s+(?:never|always)\s+(?:true|false))?$/i.test(trimmed)) {
    return [];
  }
  if (/^nothing$/i.test(trimmed)) {
    return [];
  }

  // Split by comma, or ", or ", ", and ", " or ", " and "
  const parts = trimmed
    .split(/\s*(?:,\s*(?:or|and)\s+|,\s+|\s+or\s+|\s+and\s+)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  return parts.map((p) => parseLiteral(p, strings));
}

function looksLikeLiteralItem(token: string, strings: string[]): boolean {
  try {
    parseLiteral(token, strings);
    return true;
  } catch {
    return false;
  }
}

// ---------- Keyword / Fact Phrase Mapping ----------

const FEATURE_WINDOW_SETS = {
  failed_logins: new Set([20, 30, 45, 60]),
  out_count: new Set([10, 15, 20, 25, 30]),
  out_sum: new Set([15, 30, 60, 90]),
};

function extractMinutesWindow(text: string): number | null {
  const m = /(?:(?:in|over|during|within)\s+the\s+(?:last\s+|past\s+)?)?(\d+)\s+minutes?(?:\s+before\s+(?:this|the)\s+(?:one|event))?/i.exec(
    text
  );
  if (m) return Number(m[1]);
  const m2 = /(?:last|past)\s+(\d+)\s+minutes?/i.exec(text);
  if (m2) return Number(m2[1]);
  return null;
}

function mapSubjectToKeyword(subjectRaw: string, strings: string[]): string {
  const s = cleanText(subjectRaw);
  const lower = s.toLowerCase();

  // Check if a literal keyword is explicitly present (just in case)
  if (isKnownNonEventFact(s)) return s;
  if (s.includes(':')) {
    throw new CompilationError(`Subject looks like a mis-split group: "${s}"`);
  }

  // 1. Check for window-based / history features first (specific before general!)
  const win = extractMinutesWindow(lower);
  const explicitExclusiveHint =
    /\b(?:not\s+(?:counting|including)|without\s+(?:counting|including)|excluding|leaving\s+out|does\s+not\s+count|doesn't\s+count|is\s+not\s+counted|isn't\s+counted|not\s+itself\s+counted|other\s+than\s+(?:this|the\s+current))\b/i.test(
      lower
    );
  const inclusiveHint =
    !explicitExclusiveHint &&
    /\b(?:including\s+(?:this|the\s+current|it)|counting\s+(?:this|the\s+current|it)|(?:this|the\s+current)\s+(?:one|event|transfer|payment|transaction|cash-?out)\s+(?:is\s+)?(?:also\s+)?(?:included|counted|counts|too|as\s+well)|(?:also|too)\s+count|also\s+counts|counted\s+too|also\s+counted|included\s+too|inclusive|this\s+one\s+included|plus\s+this)\b/i.test(
      lower
    );

  // "mins_since_*" patterns
  if (/\b(?:minutes?|mins?)\b[\s\S]*\bsince\b/i.test(lower) || /\b(?:how\s+long|minutes?\s+ago)\b/i.test(lower)) {
    if (/\bbeneficiary\b/i.test(lower)) return 'counterparty.mins_since_beneficiary_add';
    if (/\bsim\s+swap\b/i.test(lower)) return 'f.mins_since_sim_swap';
    if (/\bdevice\s+change\b/i.test(lower)) return 'f.mins_since_device_change';
    if (/\bpassword\s+reset\b/i.test(lower)) return 'f.mins_since_reset';
    if (/\bfailed\s+log\s*in\b|\bfail(?:ed)?\b[\s\S]*\blog\s*in\b/i.test(lower)) return 'f.mins_since_fail';
    if (/\blog\s*in\b/i.test(lower)) return 'f.mins_since_login';
    if (/\boutgoing\s+payment\b|\btransfers?,\s*mfs\b/i.test(lower)) return 'f.mins_since_out';
  }

  // Latest earlier values (no window; order-independent within subject)
  if (/\bmemo\b/i.test(lower) && /\b(?:latest|last|most\s+recent|previous|earlier)\b/i.test(lower)) {
    if (/\bmfs\b|\boutgoing\b/i.test(lower)) return 'f.last_out_memo';
    return 'f.last_memo';
  }
  if (
    /\b(?:reset\s+method|how\s+the\s+password\s+was\s+reset|method)\b/i.test(lower) &&
    /\b(?:latest|last|most\s+recent|previous|earlier)\b/i.test(lower)
  ) {
    return 'f.last_reset_method';
  }
  if (
    /\bnew\s+device\b/i.test(lower) &&
    /\bdevice\s+change\b/i.test(lower) &&
    /\b(?:latest|last|most\s+recent|previous|earlier)\b/i.test(lower)
  ) {
    return 'f.new_device';
  }

  // Windowed features
  if (win !== null) {
    // Distinct counts ("different values" / "different" / "distinct")
    if (/\b(?:different|distinct|unique)\b/i.test(lower)) {
      if (/\bagent/i.test(lower) && /\bmfs\b/i.test(lower)) {
        return win === 90 ? 'f.agents_90m' : `__unknown__.agents_${win}m`;
      }
      if (/\b(?:customers?|people|users?)\b/i.test(lower) && /\bdevice\b/i.test(lower)) {
        return win === 60 ? 'f.dev_people_60m' : `__unknown__.dev_people_${win}m`;
      }
      if (/\bdevices?\b/i.test(lower) && /\bcustomer\b/i.test(lower)) {
        return win === 60 ? 'f.devices_60m' : `__unknown__.devices_${win}m`;
      }
      if (/\b(?:accounts?|senders?|payers?)\b/i.test(lower) && /\b(?:payee|counterparty)\b/i.test(lower)) {
        if (win === 15) return 'f.senders_15m';
        if (win === 30) return 'f.cp_senders_30m';
        if (win === 60) {
          // Disambiguate f.payers_60m (excludes current) vs f.senders_to_cp_60m (includes current)
          if (inclusiveHint) return 'f.senders_to_cp_60m';
          if (explicitExclusiveHint) return 'f.payers_60m';
          return /\bpayers?\b/i.test(lower) ? 'f.payers_60m' : 'f.senders_to_cp_60m';
        }
        return `__unknown__.cp_senders_${win}m`;
      }
    }

    // Largest / max amount
    if (/\b(?:largest|maximum|max|highest|biggest)\b/i.test(lower)) {
      if (/\bcard\b/i.test(lower)) {
        if (win === 120) return 'f.card_max_120m';
        if (win === 30) return 'f.card_max_30m';
        return `__unknown__.card_max_${win}m`;
      }
      if (/\bmfs\b|\bcash-?outs?\b/i.test(lower)) {
        return win === 45 ? 'f.cash_max_45m' : `__unknown__.cash_max_${win}m`;
      }
      if (/\btransfers?\b/i.test(lower)) {
        return win === 60 ? 'f.tr_max_60m' : `__unknown__.tr_max_${win}m`;
      }
    }

    // Sum / total amount
    if (/\b(?:sum|total)\b/i.test(lower)) {
      if (/\btransfers?\s+or\s+logins?\b|\blogins?\s+or\s+transfers?\b/i.test(lower)) {
        return win === 60 ? 'f.cust_amt_60m' : `__unknown__.cust_amt_${win}m`;
      }
      if (/\bnew\s+payees?\b|\bnever\s+paid\s+before\b|\bfirst_seen\b/i.test(lower)) {
        return win === 90 ? 'f.out_new_sum_90m' : `__unknown__.out_new_sum_${win}m`;
      }
      if (/\boutgoing\s+payments?\b|\btransfers?,\s*mfs/i.test(lower)) {
        if (win === 30 && inclusiveHint) {
          return 'f.out_sum_30m_inc';
        }
        if (FEATURE_WINDOW_SETS.out_sum.has(win)) {
          return `f.out_sum_${win}m`;
        }
        return `__unknown__.out_sum_${win}m`;
      }
    }

    // Outgoing payment counts
    if (/\boutgoing\s+payments?\b|\btransfers?,\s*mfs\s+cash-?outs?,\s*card\s+payments?\s+or\s+bill\s+payments?\b/i.test(lower)) {
      if (win === 60) return 'f.out_cnt_60m';
      if (FEATURE_WINDOW_SETS.out_count.has(win)) return `f.out_count_${win}m`;
      return `__unknown__.out_count_${win}m`;
    }

    // Bill payments
    if (/\bbill\s+payments?\b/i.test(lower)) {
      return win === 20 ? 'f.bills_20m' : `__unknown__.bills_${win}m`;
    }

    // Card payments
    if (/\bcard\s+payments?\b/i.test(lower)) {
      if (/\b(?:100|at\s+most\s+100|small)\b/i.test(lower)) {
        return win === 10 ? 'f.small_card_10m' : `__unknown__.small_card_${win}m`;
      }
      if (win === 5) return 'f.card_cnt_5m';
      if (win === 10) return 'f.card_count_10m';
      if (win === 15) return 'f.card_txn_15m';
      if (win === 30) return 'f.card_30m';
      return `__unknown__.card_${win}m`;
    }

    // MFS cash-outs
    if (/\bmfs\s+cash-?outs?\b|\bcash-?outs?\b/i.test(lower)) {
      if (/\bdevice\b/i.test(lower) && /\b10000\b/i.test(lower)) {
        return win === 60 ? 'f.dev_big_60m' : `__unknown__.dev_big_${win}m`;
      }
      if (/\bcustomer\b/i.test(lower)) {
        return win === 60 ? 'f.cash_count_60m' : `__unknown__.cash_count_${win}m`;
      }
      if (/\baccount\b/i.test(lower)) {
        return win === 10 ? 'f.cashouts_10m' : `__unknown__.cashouts_${win}m`;
      }
    }

    // Device big transfers/cashouts
    if (/\bdevice\b/i.test(lower) && /\b10000\b/i.test(lower) && /\btransfers?\b/i.test(lower)) {
      return win === 60 ? 'f.dev_big_60m' : `__unknown__.dev_big_${win}m`;
    }

    // Failed logins
    if (/\bfail(?:ed)?\b[\s\S]*\blog\s*ins?\b|\bfailed\s+to\s+log\s*in\b|\blog\s*ins?\b[\s\S]*\bfail(?:ed|s|ing)?\b|\bevent\.success\b[\s\S]*\bfalse\b/i.test(lower)) {
      if (/\b(?:same\s+)?device\b/i.test(lower)) {
        return win === 30 ? 'f.dev_fail_30m' : `__unknown__.dev_fail_${win}m`;
      }
      if (win === 25) return 'f.failed_25m';
      if (FEATURE_WINDOW_SETS.failed_logins.has(win)) return `f.failed_logins_${win}m`;
      return `__unknown__.failed_logins_${win}m`;
    }

    // Unknown windowed feature
    return `__unknown__.win_${win}m`;
  }

  // 2. Built-in facts (non-windowed)
  if (/\bconfirmed\b[\s\S]*\bfraud(?:ster)?\b|\bfraud(?:ster)?\b[\s\S]*\bconfirmed\b/i.test(lower)) {
    return 'counterparty.confirmed_fraud';
  }
  if (/\baccount\b[\s\S]*\b(?:open(?:ed)?|old)\b|\baccount\s+age\b/i.test(lower) && !/\bbalance\b/i.test(lower)) {
    return 'event.customer.account_age_days';
  }
  if (/\bmerchant\b[\s\S]*\bcategory\b|\bwhat\s+the\s+merchant\s+sells\b/i.test(lower)) {
    return 'event.merchant.category';
  }
  if (/\bmerchant\b[\s\S]*\bcountry\b/i.test(lower)) return 'event.merchant.country';
  if (/\bbiller\b|\bkind\s+of\s+bill\b|\bbill\s+category\b/i.test(lower)) return 'event.biller_category';
  if (/\brail\b/i.test(lower)) return 'event.rail';
  if (/\bage\s+band\b|\bage\s+group\b/i.test(lower)) return 'event.customer.age_band';
  if (/\bsegment\b/i.test(lower)) return 'event.customer.segment';
  if (
    
    /\bavailable\s+balance\b|\baccount(?:'s)?\s+balance\b|\bcould\s+still\s+spend\b|\bbalance\s+just\s+before\b/i.test(
      lower
    )
  ) {
    return 'account.balance';
  }
  if (/\bhour\b[\s\S]*\b(?:dhaka|clock|event\s+happened|local)\b|\bdhaka\s+hour\b|\bthe\s+hour\s+of\s+(?:the\s+|this\s+)?(?:event|transaction|payment|transfer)\b/i.test(lower)) {
    return 'txn.hour';
  }
  if (/^(?:the\s+|that\s+|this\s+)?hour\b/i.test(lower) || /\bhour\s+(?:of\s+(?:the\s+)?day|on\s+(?:a|the)\s+(?:dhaka\s+)?clock)\b/i.test(lower)) {
    return 'txn.hour';
  }
  if (
    /\b(?:whether\s+)?(?:the\s+)?(?:geo|city|district|location)\b[\s\S]*\b(?:is|equals|matches)\b[\s\S]*\bhome\b|\bmatches?\s+(?:the\s+)?(?:customer(?:'s)?\s+)?home\b|\bin\s+(?:their|the\s+customer(?:'s)?)\s+home\b/i.test(
      lower
    )
  ) {
    return 'txn.geo_is_home';
  }
  if (/\b(?:percentage|percent|%)\s+of\b[\s\S]*\bmonthly\s+avg|\bpercentage\s+of\b[\s\S]*\baverage\s+monthly/i.test(lower)) {
    return 'txn.amount_pct_of_monthly_avg';
  }
  if (/\b(?:whether\s+(?:the\s+)?)?payee\s+is\s+new\b|\bnever\s+paid\s+(?:this\s+payee\s+)?before\b/i.test(lower)) {
    return 'counterparty.is_new';
  }
  if (/\b(?:how\s+many\s+days\s+ago|days\s+ago|days\s+since)\b[\s\S]*\bfirst\s+paid\b/i.test(lower)) {
    return 'counterparty.first_seen_days';
  }
  if (/\bconfirmed\b[\s\S]*\bfraud(?:ster)?\b/i.test(lower)) {
    return 'counterparty.confirmed_fraud';
  }
  if (/\bminutes\b[\s\S]*\badded\b[\s\S]*\bbeneficiary\b/i.test(lower)) {
    return 'counterparty.mins_since_beneficiary_add';
  }

  // 3. Event fields
  if (/\baverage\s+monthly\s+outgoing\b|\bavg\s+monthly\s+out\b/i.test(lower)) {
    return 'event.customer.avg_monthly_out';
  }
  if (/\baccount\s+age\b|\bdays\s+since\s+(?:the\s+)?account\s+was\s+opened\b/i.test(lower)) {
    return 'event.customer.account_age_days';
  }
  if (/\blast\s+active\b|\bdays\s+since\s+(?:the\s+)?customer\s+was\s+last\s+active\b/i.test(lower)) {
    return 'event.customer.last_active_days';
  }
  if (/\bcustomer(?:'s)?\s+(?:usual\s+)?(?:home\s+city|home\s+district|home\s+geo|usual\s+city|usual\s+district)\b/i.test(lower)) {
    return 'event.customer.home_geo';
  }
  if (/\bcustomer(?:'s)?\s+segment\b/i.test(lower)) return 'event.customer.segment';
  if (/\bcustomer(?:'s)?\s+age\s+band\b|\bage\s+band\b/i.test(lower)) return 'event.customer.age_band';
  if (/\bcustomer(?:'s)?\s+id\b/i.test(lower)) return 'event.customer.id';

  if (/\b(?:date\s+(?:this\s+customer\s+)?first\s+paid|first\s+seen\s+date)\b/i.test(lower)) {
    return 'event.counterparty.first_seen';
  }
  if (/\b(?:payee(?:'s)?|counterparty(?:'s)?)\s+account(?:\s+id)?\b/i.test(lower)) {
    return 'event.counterparty.account_id';
  }
  if (/\b(?:payee(?:'s)?|counterparty(?:'s)?)\s+bank\b/i.test(lower)) {
    return 'event.counterparty.bank';
  }
  if (/\b(?:payee(?:'s)?|counterparty(?:'s)?)\s+name\b/i.test(lower)) {
    return 'event.counterparty.name';
  }

  if (/\b(?:saved\s+payee(?:'s)?|beneficiary(?:'s)?)\s+account(?:\s+id)?\b|\baccount\s+saved\s+as\s+a\s+payee\b/i.test(lower)) {
    return 'event.beneficiary.account_id';
  }
  if (/\b(?:saved\s+payee(?:'s)?|beneficiary(?:'s)?)\s+bank\b/i.test(lower)) {
    return 'event.beneficiary.bank';
  }
  if (/\b(?:saved\s+payee(?:'s)?|beneficiary(?:'s)?)\s+name\b/i.test(lower)) {
    return 'event.beneficiary.name';
  }

  if (/\bmerchant(?:'s)?\s+category\b|\bwhat\s+the\s+merchant\s+sells\b/i.test(lower)) {
    return 'event.merchant.category';
  }
  if (/\bmerchant(?:'s)?\s+country\b/i.test(lower)) return 'event.merchant.country';
  if (/\bmerchant(?:'s)?(?:\s+id)?\b/i.test(lower)) return 'event.merchant.id';

  if (/\bold\s+device\b|\bdevice\s+before\s+the\s+change\b/i.test(lower)) return 'event.old_device_id';
  if (/\bnew\s+device\b|\bdevice\s+after\s+the\s+change\b/i.test(lower)) return 'event.new_device_id';
  if (/\bdevice(?:\s+used|\s+id)?\b/i.test(lower)) return 'event.device_id';

  if (/\bevent\s+type\b|\btype\s+of\s+(?:the\s+)?event\b/i.test(lower)) return 'event.type';
  if (/\b(?:transaction\s+)?amount\b/i.test(lower)) return 'event.amount';
  if (/\b(?:transfer\s+)?rail\b/i.test(lower)) return 'event.rail';
  if (/\bmemo\b|\bfree\s+text\b/i.test(lower)) return 'event.memo';
  if (/\b(?:mfs\s+)?agent(?:\s+id)?\b/i.test(lower)) return 'event.agent_id';
  if (/\bcard(?:\s+used|\s+id)?\b/i.test(lower)) return 'event.card_id';
  if (/\bentry\s+mode\b|\bhow\s+the\s+card\s+was\s+used\b/i.test(lower)) return 'event.entry_mode';
  if (/\bbiller\s+category\b|\bwhat\s+kind\s+of\s+bill\b/i.test(lower)) return 'event.biller_category';
  if (/\bsource\s+country\b|\bremittance\b[\s\S]*\b(?:came|comes|come|sent)\b|\bremittance\b[\s\S]*\bcountry\b|\bcountry\b[\s\S]*\bremittance\b/i.test(lower)) {
    return 'event.source_country';
  }
  if (/\b(?:who\s+paid\s+the\s+salary|salary\s+source|source)\b/i.test(lower)) return 'event.source';
  if (/\bwhether\s+the\s+login\s+worked\b|\blogin\s+success\b/i.test(lower)) return 'event.success';
  if (/\b(?:password\s+)?reset\s+method\b|\bhow\s+the\s+password\s+was\s+reset\b/i.test(lower)) {
    return 'event.method';
  }
  if (/\b(?:where\s+(?:this|the)\s+(?:event|transfer|payment|cash-?out|login)\s+(?:was|is)\s+made|city|district|geo|location|place)\b/i.test(lower)) {
    return 'event.geo';
  }
  if (/\baccount(?:\s+id)?\b/i.test(lower)) return 'event.account_id';
  if (/\bref(?:erenced)?\s+seq\b|\bseq\s+of\s+the\s+earlier\s+event\b/i.test(lower)) {
    return 'event.ref_seq';
  }
  if (/\bverdict\b/i.test(lower)) return 'event.verdict';

  // Unknown fact per Section 1.2 & 1.6 item 5 (still compiles, evaluates as missing!)
  void strings;
  return `__unknown__.${lower.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'unknown'}`;
}

// ---------- Leaf Clause Parsing ----------

function parseLeaf(rawClause: string, strings: string[]): ConditionNode {
  let clause = stripLeadingConnectors(cleanText(rawClause));
  clause = unwrapOuterParens(clause);

  // Check explicit unknown/shorthand predicates first:

  // 1. "is missing or null" / "is missing"
  const missingRe = /^([\s\S]+?)\s+(?:is\s+missing\s+or\s+null|is\s+null\s+or\s+missing|is\s+missing|is\s+absent\s+or\s+null)$/i;
  const mMissing = missingRe.exec(clause);
  if (mMissing) {
    return {
      fact: mapSubjectToKeyword(mMissing[1], strings),
      op: 'is_missing',
      value: true,
    };
  }

  // 2. "contains any of these, ignoring case: ..."
  const containsRe =
    /^([\s\S]+?)\s+contains\s+any(?:\s+of\s+(?:these|the\s+following))?(?:\s*,?\s*ignoring\s+case)?\s*:?\s*([\s\S]+)$/i;
  const mContains = containsRe.exec(clause);
  if (mContains) {
    const fact = mapSubjectToKeyword(mContains[1], strings);
    const values = parseListLiterals(mContains[2], strings);
    return { fact, op: 'contains_any', value: values };
  }

  // 3. "is one of ..." / "is none of ..."
  const inRe = /^([\s\S]+?)\s+(?:(?:is|are|was|were)\s+)?(?:one\s+of(?:\s+(?:these|the\s+following))?|in\s+(?:these|the\s+following)|in\s*:)\s*:?\s*([\s\S]+)$/i;
  const mIn = inRe.exec(clause);
  if (mIn) {
    return {
      fact: mapSubjectToKeyword(mIn[1], strings),
      op: 'in',
      value: parseListLiterals(mIn[2], strings),
    };
  }

  const notInRe =
    /^([\s\S]+?)\s+(?:(?:is|are|was|were)\s+)?(?:none\s+of|not\s+one\s+of)(?:\s+(?:these|the\s+following))?\s*:?\s*([\s\S]+)$/i;
  const mNotIn = notInRe.exec(clause);
  if (mNotIn) {
    return {
      fact: mapSubjectToKeyword(mNotIn[1], strings),
      op: 'not_in',
      value: parseListLiterals(mNotIn[2], strings),
    };
  }

  // 4. Shorthand phrase: "it's a transfer to a payee they have never paid before" / "the payee is new"
  if (
    /^(?:it(?:'s|\s+is)|this\s+(?:event\s+)?is)\s+(?:a\s+)?transfer\s+to\s+a\s+payee\s+(?:they|this\s+customer|the\s+customer)\s+(?:have|has)\s+never\s+paid\s+before$/i.test(
      clause
    ) ||
    /^(?:(?:the\s+)?payee\s+is\s+(?:new|one\s+(?:they|this\s+customer|the\s+customer)\s+(?:have|has)\s+never\s+paid\s+before)|(?:the\s+customer\s+has\s+never\s+paid\s+this\s+payee\s+before)|(?:it(?:'s|\s+is)|this\s+(?:event\s+)?is)\s+(?:a\s+)?transfer\s+to\s+a\s+new\s+payee)$/i.test(
      clause
    )
  ) {
    return { fact: 'counterparty.is_new', op: 'eq', value: true };
  }

  // 4b. Shorthand: "<amount> is <bound> % of average monthly outgoing"
  const pctMonthlyRe =
    /^(?:the\s+)?(?:transaction\s+)?amount\s+(?:is|was)\s+(?:(at\s+least|no\s+more\s+than|at\s+most|more\s+than|greater\s+than|less\s+than|fewer\s+than)\s+(-?\d+)\s*(?:%|percent)|(-?\d+)\s*(?:%|percent)(?:\s+(or\s+more|or\s+less))?)\s+of\s+(?:the\s+customer(?:'s)?|their)\s+(?:average|avg)\s+monthly\s+outgoing(?:\s+amount)?(?:\s+(or\s+more|or\s+less))?$/i;
  const mPct = pctMonthlyRe.exec(clause);
  if (mPct && (mPct[1] || mPct[4] || mPct[5])) {
    const num = Number(mPct[2] ?? mPct[3]);
    const dir = (mPct[1] ?? mPct[4] ?? mPct[5])!.toLowerCase();
    const op: Operator =
      dir === 'or more' || dir === 'at least'
        ? 'gte'
        : dir === 'or less' || dir === 'no more than' || dir === 'at most'
          ? 'lte'
          : dir === 'more than' || dir === 'greater than'
            ? 'gt'
            : 'lt';
    return { fact: 'txn.amount_pct_of_monthly_avg', op, value: num };
  }

  // 4c. Shorthand: days ago (account_age_days, last_active_days, counterparty.first_seen_days)
  const daysAgoRe =
    /^([\s\S]+?)\s+(-?\d+)\s+days?\s+ago\s+(or\s+less|or\s+more)|^([\s\S]+?)\s+(at\s+least|no\s+more\s+than|at\s+most|more\s+than|less\s+than)\s+(-?\d+)\s+days?\s+ago$/i;
  const mDaysAgo = daysAgoRe.exec(clause);
  if (mDaysAgo) {
    const subj = mDaysAgo[1] ?? mDaysAgo[4];
    const num = Number(mDaysAgo[2] ?? mDaysAgo[6]);
    const dir = (mDaysAgo[3] ?? mDaysAgo[5]).toLowerCase();
    const op: Operator =
      dir === 'or less' || dir === 'no more than' || dir === 'at most'
        ? 'lte'
        : dir === 'or more' || dir === 'at least'
          ? 'gte'
          : dir === 'more than'
            ? 'gt'
            : 'lt';
    let fact = '';
    if (/\baccount\b[\s\S]*\bopened\b/i.test(subj)) fact = 'event.customer.account_age_days';
    else if (/\blast\s+active\b/i.test(subj)) fact = 'event.customer.last_active_days';
    else if (/\bfirst\s+paid\b/i.test(subj)) fact = 'counterparty.first_seen_days';
    if (fact) {
      return { fact, op, value: num };
    }
  }

  // 5. Shorthand: confirmed fraudster (any wording without an explicit comparison)
  if (
    /\bconfirmed\b/i.test(clause) &&
    /\bfraud(?:ster)?s?\b/i.test(clause) &&
    !/\b(?:is|equals|is\s+equal\s+to|is\s+not)\s+(?:true|false|null|the\s+(?:number|string|boolean)\b|__STR_)/i.test(clause) &&
    !/\bmissing\b/i.test(clause)
  ) {
    const negated = /\b(?:not|never|hasn't|has\s+not|isn't|is\s+not)\b/i.test(clause);
    return { fact: 'counterparty.confirmed_fraud', op: 'eq', value: !negated };
  }

  // 5b. Shorthand: rail ("the transfer is sent by RTGS", "it goes over NPSB")
  const railAny =
    /^(?:the\s+)?(?:transfer|payment|money|it)?\s*(?:is|was|goes|went|is\s+being)?\s*(?:sent|made|going)?\s*(?:by|over|via|through|on|using)\s+(?:the\s+)?(NPSB|BEFTN|RTGS|INTERNAL)(?:\s+rail)?$/i.exec(
      clause
    );
  if (railAny) {
    return { fact: 'event.rail', op: 'eq', value: railAny[1].toUpperCase() };
  }

  // 5c. Shorthand: age band ("the customer is in the 18-25 age band", "aged 18-25")
  const bandRe =
    /^(?:(?:the\s+)?customers?\s+(?:is|are)\s+)?(?:in\s+the\s+|aged\s+)?(18-25|26-35|36-45|46-59|60\+)(?:\s+age\s+(?:band|group|bracket))?$/i.exec(
      clause
    );
  if (bandRe && /\b(?:age|aged)\b/i.test(clause)) {
    return { fact: 'event.customer.age_band', op: 'eq', value: bandRe[1] };
  }

  // 5d. Shorthand: password reset method ("the latest password reset was done by "CALL_CENTER"")
  const resetBy =
    /^([\s\S]*\bpassword\b[\s\S]*\breset\b[\s\S]*?)\s+(?:was|is)\s+(?:done|made|performed|carried\s+out)?\s*(?:by|via|through|using|with)\s+(?:the\s+method\s+)?(__STR_\d+__)$/i.exec(
      clause
    );
  if (resetBy) {
    const val = resolveStringToken(resetBy[2], strings);
    if (val !== null) {
      const latest = /\b(?:latest|last|most\s+recent|previous|earlier)\b/i.test(resetBy[1]);
      return { fact: latest ? 'f.last_reset_method' : 'event.method', op: 'eq', value: val };
    }
  }

  // 6. Shorthand: SIM swap / password reset / device change / login / fail / outgoing / beneficiary add with time ago
  const timeAgoRe =
    /^([\s\S]+?)\s+(-?\d+)\s+minutes?\s+ago\s+(or\s+less|or\s+more)|^([\s\S]+?)\s+(at\s+least|no\s+more\s+than|at\s+most|more\s+than|less\s+than)\s+(-?\d+)\s+minutes?\s+ago$/i;
  const mTimeAgo = timeAgoRe.exec(clause);
  if (mTimeAgo) {
    const subj = mTimeAgo[1] ?? mTimeAgo[4];
    const num = Number(mTimeAgo[2] ?? mTimeAgo[6]);
    const dir = (mTimeAgo[3] ?? mTimeAgo[5]).toLowerCase();
    const op: Operator =
      dir === 'or less' || dir === 'no more than' || dir === 'at most'
        ? 'lte'
        : dir === 'or more' || dir === 'at least'
          ? 'gte'
          : dir === 'more than'
            ? 'gt'
            : 'lt';
    let fact = '';
    if (/\bsim\b[\s\S]*\bswap/i.test(subj)) fact = 'f.mins_since_sim_swap';
    else if (/\bpassword\b[\s\S]*\breset/i.test(subj)) fact = 'f.mins_since_reset';
    else if (/\bdevice\b[\s\S]*\bchang/i.test(subj)) fact = 'f.mins_since_device_change';
    else if (/\bfail/i.test(subj) && /\blog/i.test(subj)) fact = 'f.mins_since_fail';
    else if (/\blog/i.test(subj)) fact = 'f.mins_since_login';
    else if (/\boutgoing\b/i.test(subj)) fact = 'f.mins_since_out';
    else if (/\bbeneficiary\b/i.test(subj)) fact = 'counterparty.mins_since_beneficiary_add';
    if (fact) {
      return { fact, op, value: num };
    }
  }

  // 7. Shorthand: age band "aged 60 or more" / "customer is aged 60 or more" (before numBoundEndRe!)
  const agedRe =
    /^(?:(?:the\s+)?customers?\s+(?:is|are)\s+)?aged\s+(18-25|26-35|36-45|46-59|60\+|60\s+or\s+more|60\s+or\s+older)$/i;
  const mAged = agedRe.exec(clause);
  if (mAged) {
    const val = mAged[1].startsWith('60') ? '60+' : mAged[1];
    return { fact: 'event.customer.age_band', op: 'eq', value: val };
  }

  // 8. Standard numeric boundary operators at end (check BEFORE embeddedBoundWinRe so internal filters like "whose amount is at least 10000" aren't mistaken for the outer operator):
  // "<subject> is|was|equals|has <op_phrase> <num> [unit]" or "<subject> is <num> [unit] or more/less"
  const numBoundEndRe =
    /^([\s\S]+?)\s+(?:(?:is|was|has)\s+)?(?:(at\s+least|no\s+more\s+than|at\s+most|more\s+than|greater\s+than|less\s+than|fewer\s+than)\s+(-?\d+)|(-?\d+)(?:\s+(?:Taka|BDT|minutes?|mins?|days?|times?|hours?|%|percent))?\s+(or\s+more|or\s+less))(?:\s+(?:Taka|BDT|minutes?|mins?|days?|times?|hours?|%|percent))?$/i;
  const mNumEnd = numBoundEndRe.exec(clause);
  if (mNumEnd) {
    const subj = mNumEnd[1];
    const num = Number(mNumEnd[3] ?? mNumEnd[4]);
    const dir = (mNumEnd[2] ?? mNumEnd[5]).toLowerCase();
    const op: Operator =
      dir === 'or more' || dir === 'at least'
        ? 'gte'
        : dir === 'or less' || dir === 'no more than' || dir === 'at most'
          ? 'lte'
          : dir === 'more than' || dir === 'greater than'
            ? 'gt'
            : 'lt';
    return {
      fact: mapSubjectToKeyword(subj, strings),
      op,
      value: num,
    };
  }

  // 8. Action-style count/sum/max with embedded boundary + window, e.g.:
  // "the customer has failed to log in 2 or more times in the 45 minutes before this event"
  // "the account has already sent 1 or more outgoing payments (...) in the 10 minutes before this one"
  const embeddedBoundWinRe =
    /^([\s\S]+?)\s+(?:(at\s+least|no\s+more\s+than|at\s+most|more\s+than|less\s+than)\s+(-?\d+)|(-?\d+)\s+(or\s+more|or\s+less))(?:\s+(?:times?|Taka|BDT))?(\s+[\s\S]*?\bin\s+the\s+(?:last\s+|past\s+)?\d+\s+minutes?[\s\S]*)$/i;
  const mEmb = embeddedBoundWinRe.exec(clause);
  if (mEmb) {
    const num = Number(mEmb[3] ?? mEmb[4]);
    const dir = (mEmb[2] ?? mEmb[5]).toLowerCase();
    const op: Operator =
      dir === 'or more' || dir === 'at least'
        ? 'gte'
        : dir === 'or less' || dir === 'no more than' || dir === 'at most'
          ? 'lte'
          : dir === 'more than'
            ? 'gt'
            : 'lt';
    const fullDesc = `${mEmb[1]} ${mEmb[6]}`;
    return {
      fact: mapSubjectToKeyword(fullDesc, strings),
      op,
      value: num,
    };
  }

  // 10. Shorthand: customer segment ("elderly customers", "the customer is elderly", etc.)
  const segRe =
    /^(?:(?:it(?:'s|\s+is)|this\s+is)\s+an?\s+|(?:the\s+)?customers?\s+(?:is|are)\s+(?:an?\s+)?)?(student|salaried|business|elderly|expat\s+family|general)\s+customers?$|^(?:the\s+)?customer\s+is\s+(?:an?\s+)?(student|salaried|business|elderly|expat\s+family|general)$/i;
  const mSeg = segRe.exec(clause);
  if (mSeg) {
    const segRaw = mSeg[1] ?? mSeg[2];
    return {
      fact: 'event.customer.segment',
      op: 'eq',
      value: segRaw.toUpperCase().replace(/\s+/, '_'),
    };
  }

  // 11. Shorthand: "it's a <event type>" / "this event is a <event type>"
  const evtTypeRe =
    /^(?:it(?:'s|\s+is)|this(?:\s+event)?\s+is)\s+(?:an?\s+)?(transfer|mfs\s+cash-?out|card\s+payment|bill\s+payment|login|sim\s+swap|device\s+change|password\s+reset|beneficiary\s+add|salary\s+credit|incoming\s+remittance|analyst\s+verdict)$/i;
  const mEvt = evtTypeRe.exec(clause);
  if (mEvt) {
    return {
      fact: 'event.type',
      op: 'eq',
      value: parseLiteral(mEvt[1], strings),
    };
  }

  // 12. Shorthand: rail ("sent by RTGS", "sent over NPSB", "the transfer is internal")
  const railShorthand =
    /^(?:it(?:'s|\s+is)\s+)?(?:sent\s+(?:by|over|via)\s+|on\s+(?:the\s+)?)(NPSB|BEFTN|RTGS|INTERNAL)(?:\s+rail)?$/i.exec(
      clause
    );
  if (railShorthand) {
    return { fact: 'event.rail', op: 'eq', value: railShorthand[1].toUpperCase() };
  }
  if (/^(?:it(?:'s|\s+is)|this\s+is)\s+an?\s+internal\s+transfer$/i.test(clause)) {
    return { fact: 'event.rail', op: 'eq', value: 'INTERNAL' };
  }

  // 13. Shorthand: login worked/failed, geo is home, card online/POS
  if (/^(?:the\s+)?login\s+(?:worked|succeeded)$/i.test(clause)) {
    return { fact: 'event.success', op: 'eq', value: true };
  }
  if (/^(?:the\s+)?login\s+failed$/i.test(clause)) {
    return { fact: 'event.success', op: 'eq', value: false };
  }
  if (/^(?:(?:the\s+)?(?:event|transaction|login|transfer)\s+(?:was\s+)?(?:(?:made|happened|done|occurring)\s+)?)?(?:in|from|at)\s+(?:the\s+customer(?:'s)?|their)\s+home\s+(?:city|district|geo|location)$/i.test(clause)) {
    return { fact: 'txn.geo_is_home', op: 'eq', value: true };
  }
  if (/^(?:the\s+)?card(?:\s+payment)?\s+(?:was\s+(?:used|made)\s+)?online$/i.test(clause)) {
    return { fact: 'event.entry_mode', op: 'eq', value: 'ONLINE' };
  }
  if (/^(?:the\s+)?card(?:\s+payment)?\s+(?:was\s+(?:used|made)\s+)?(?:at\s+(?:a\s+)?)?(?:point\s+of\s+sale|POS)$/i.test(clause)) {
    return { fact: 'event.entry_mode', op: 'eq', value: 'POS' };
  }

  // 14. Standard neq / eq (check explicit multi-word operators first, and use greedy subject so internal "is" inside fact descriptions isn't split):
  const neqExplicitRe =
    /^([\s\S]+)\s+(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than|does\s+not\s+equal)\s+([\s\S]+?)$/i;
  const mNeqExp = neqExplicitRe.exec(clause);
  if (mNeqExp) {
    return {
      fact: mapSubjectToKeyword(mNeqExp[1], strings),
      op: 'neq',
      value: parseLiteral(mNeqExp[2], strings),
    };
  }

  const eqExplicitRe =
    /^([\s\S]+)\s+(?:is\s+equal\s+to|equals|(?:is|was)\s+sent\s+(?:by|over|via))\s+([\s\S]+?)$/i;
  const mEqExp = eqExplicitRe.exec(clause);
  if (mEqExp) {
    return {
      fact: mapSubjectToKeyword(mEqExp[1], strings),
      op: 'eq',
      value: parseLiteral(mEqExp[2], strings),
    };
  }

  const neqRe = /^([\s\S]+)\s+is\s+not\s+([\s\S]+?)$/i;
  const mNeq = neqRe.exec(clause);
  if (mNeq) {
    return {
      fact: mapSubjectToKeyword(mNeq[1], strings),
      op: 'neq',
      value: parseLiteral(mNeq[2], strings),
    };
  }

  const eqRe = /^([\s\S]+)\s+(?:is|was)\s+([\s\S]+?)$/i;
  const mEq = eqRe.exec(clause);
  if (mEq) {
    return {
      fact: mapSubjectToKeyword(mEq[1], strings),
      op: 'eq',
      value: parseLiteral(mEq[2], strings),
    };
  }

  throw new CompilationError(`Could not parse leaf condition: "${clause}"`);
}

// ---------- Clause-Boundary Splitter & Recursive Condition Parser ----------

/**
 * True when a candidate left-hand segment is a quantity description ("the number of different
 * customers who logged in") that has not yet reached its comparison. Splitting there would cut a
 * feature description such as "logged in or made transfers" in half.
 */
function isIncompleteQuantity(before: string): boolean {
  const seg = before.replace(/^[\s,]*(?:(?:and|or)\s+)?(?:both|either)?\s*/i, '').trim();
  if (!/^(?:the\s+)?(?:number|count|total|sum|largest|maximum|max|highest|biggest|smallest|how\s+many|amount\s+of)\b/i.test(seg)) {
    return false;
  }
  return !/\b(?:is|are|was|were|equals?|reaches|exceeds|contains)\b|\bor\s+(?:more|less)\b|\bat\s+(?:least|most)\b|\b(?:more|less|fewer)\s+than\b/i.test(
    seg.replace(/\b(?:whose|that\s+(?:is|are|was|were))\s+[\s\S]*$/i, '')
  );
}

interface SplitResult {
  kind: 'all' | 'any' | 'single';
  items: string[];
}

/**
 * Splits a condition string at top-level boolean connectors, never splitting inside:
 * - parentheses (...)
 * - "both ... and ..." / "either ... or ..." balanced groups
 * - operator phrases ("or more", "or less", "missing or null")
 * - value lists after "is one of", "is none of", "contains any..."
 */
function splitTopLevel(input: string, strings: string[], allowBareComma: boolean): SplitResult {
  const s = input.trim();
  const tokens: string[] = [];
  const seps: Array<'and' | 'or' | 'comma'> = [];

  let i = 0;
  let parenDepth = 0;
  let pairDepth = 0; // tracks both...and / either...or
  let inValueList = false;
  let lastStart = 0;

  // Detect if current slice up to `i` ended with a list-operator opener
  function checkEnteredValueList(pos: number): boolean {
    const slice = s.slice(lastStart, pos).toLowerCase();
    return /\b(?:(?:one\s+of|none\s+of|not\s+one\s+of)(?:\s+(?:these|the\s+following))?|in\s+(?:these|the\s+following)|contains\s+any(?:\s+of\s+(?:these|the\s+following))?(?:\s*,?\s*ignoring\s+case)?)\s*:?\s*$/.test(
      slice
    );
  }

  while (i < s.length) {
    const ch = s[i];
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    if (parenDepth > 0) {
      i++;
      continue;
    }

    // Track "both " / "either " at word boundary
    if (/^(?:both|either)\b/i.test(s.slice(i)) && (i === 0 || /[\s,(]/.test(s[i - 1]))) {
      // Make sure it's not "both of those" / "both ends"
      if (!/^(?:both\s+of\s+those|both\s+ends)/i.test(s.slice(i))) {
        pairDepth++;
      }
    }

    // Detect entry into a list-operator's literal list
    if (!inValueList && checkEnteredValueList(i)) {
      inValueList = true;
    }

    // Inside a value list, check if the next segment after a separator is still a literal
    if (inValueList) {
      const listSep = /^\s*(?:,\s*(?:or|and)\s+|,\s+|\s+(?:or|and)\s+)/i.exec(s.slice(i));
      if (listSep) {
        const after = s.slice(i + listSep[0].length);
        // Find next separator or end of string to inspect the next token
        const nextBreak = after.search(/\s*(?:,\s*(?:or|and)\s+|,\s+|\s+(?:or|and)\s+)/i);
        const nextToken = (nextBreak === -1 ? after : after.slice(0, nextBreak)).trim();
        if (looksLikeLiteralItem(nextToken, strings)) {
          // Stay in value list, skip over this literal separator
          i += listSep[0].length;
          continue;
        } else {
          // Value list ended! Fall through to pairDepth / clause separator handling
          inValueList = false;
        }
      }
    }

    if (pairDepth > 0) {
      // Consume matching "and" / "or" that closes the pairDepth when not inside "or more" / "or less"
      const pairSep = /^(?:,\s*(?:and|or)\s+|\s+(?:and|or)\s+)/i.exec(s.slice(i));
      if (pairSep && (i === 0 || !/\s/.test(pairSep[0][0]) || /\S/.test(s[i - 1]))) {
        const before = s.slice(lastStart, i);
        const after = s.slice(i + pairSep[0].length);
        const isEventTypeJoin =
          /(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)$/i.test(before) &&
          /^(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)\b/i.test(after);
        if (!isEventTypeJoin && !/^(?:more|less|null|fewer|older|greater|higher|lower)\b/i.test(after)) {
          pairDepth--;
          i += pairSep[0].length;
          continue;
        }
      }
      i++;
      continue;
    }

    // Check clause separators at depth 0
    // 1. ", and on top of both of those" / ", and " / " and "
    const andTopRe =
      /^(?:,\s*(?:and\s+)?on\s+top\s+of\s+(?:both\s+of\s+those|all\s+of\s+those|that)\s*,?\s*|,\s+and\s+|\s+and\s+)/i;
    const mAnd = andTopRe.exec(s.slice(i));
    if (mAnd) {
      // Do not split "between X and Y" or "transfers and MFS..." inside parens (parens already excluded)
      // Also verify previous char is word/punct/quote/paren
      const after = s.slice(i + mAnd[0].length);
      if (!/^(?:so\s+on)\b/i.test(after) && !isIncompleteQuantity(s.slice(lastStart, i))) {
        tokens.push(s.slice(lastStart, i).trim());
        seps.push('and');
        i += mAnd[0].length;
        lastStart = i;
        continue;
      }
    }

    // 2. ", or " / " or " (excluding "or more", "or less", "or null", and event-type enumerations like "transfers or logins")
    const orTopRe = /^(?:,\s+or\s+|\s+or\s+)/i;
    const mOr = orTopRe.exec(s.slice(i));
    if (mOr) {
      const before = s.slice(lastStart, i);
      const after = s.slice(i + mOr[0].length);
      const isEventTypeJoin =
        /(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)$/i.test(before) &&
        /^(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)\b/i.test(after);
      if (
        !isEventTypeJoin &&
        !/^(?:more|less|null|fewer|older|greater|higher|lower)\b/i.test(after) &&
        !isIncompleteQuantity(before)
      ) {
        tokens.push(s.slice(lastStart, i).trim());
        seps.push('or');
        i += mOr[0].length;
        lastStart = i;
        continue;
      }
    }

    // 3. Colon-list comma separator (only when inside a colon list like "three things: A, B, and C")
    if (allowBareComma && s[i] === ',') {
      const after = s.slice(i + 1).trim();
      // Ignore ", ignoring case", ", which is always...", and event-type enumerations
      if (
        !/^(?:ignoring\s+case|which\s+is\s+always)\b/i.test(after) &&
        !/^(?:mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)\b/i.test(after)
      ) {
        tokens.push(s.slice(lastStart, i).trim());
        seps.push('comma');
        i++;
        lastStart = i;
        continue;
      }
    }

    i++;
  }

  tokens.push(s.slice(lastStart).trim());
  const nonEmpty = tokens.filter((t) => t.length > 0);
  if (nonEmpty.length <= 1) {
    return { kind: 'single', items: nonEmpty };
  }

  const hasOr = seps.includes('or');
  const hasAnd = seps.includes('and');
  if (hasOr && !hasAnd) {
    return { kind: 'any', items: nonEmpty };
  }
  if (hasAnd && !hasOr) {
    return { kind: 'all', items: nonEmpty };
  }
  // If mixed bare comma with "or" inside "any one of these: A, B, or C", parent handles kind
  return { kind: hasOr ? 'any' : 'all', items: nonEmpty };
}

function splitBinaryPair(body: string, kind: 'both' | 'either', strings: string[]): [string, string] | null {
  const targetSep = kind === 'both' ? 'and' : 'or';
  let parenDepth = 0;
  let pairDepth = 0;
  let inValueList = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;

    if (/^(?:both|either)\b/i.test(body.slice(i)) && (i === 0 || /[\s,(]/.test(body[i - 1]))) {
      if (!/^(?:both\s+of\s+those|both\s+ends)/i.test(body.slice(i))) {
        pairDepth++;
      }
    }

    const prefix = body.slice(0, i).toLowerCase();
    if (
      !inValueList &&
      /\b(?:(?:one\s+of|none\s+of|not\s+one\s+of)(?:\s+(?:these|the\s+following))?|in\s+(?:these|the\s+following)|contains\s+any(?:\s+of\s+(?:these|the\s+following))?(?:\s*,?\s*ignoring\s+case)?)\s*:?\s*$/.test(
        prefix
      )
    ) {
      inValueList = true;
    }

    const sepRe = /^(?:,\s*)?\s*(and|or)\s+/i;
    const m = sepRe.exec(body.slice(i));
    if (m && (i === 0 || /[\s,)\w_]/.test(body[i - 1]))) {
      const matchedOp = m[1].toLowerCase();
      const before = body.slice(0, i);
      const after = body.slice(i + m[0].length);
      const isEventTypeJoin =
        /(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)$/i.test(before) &&
        /^(?:transfers?|logins?|mfs\s+cash-?outs?|card\s+payments?|bill\s+payments?)\b/i.test(after);
      if (isEventTypeJoin) continue;
      if (isIncompleteQuantity(before)) continue;
      if (matchedOp === 'or' && /^(?:more|less|null|fewer|older|greater|higher|lower)\b/i.test(after)) {
        continue;
      }
      if (inValueList) {
        const nextBreak = after.search(/\s*(?:,\s*(?:or|and)\s+|,\s+|\s+(?:or|and)\s+)/i);
        const nextToken = (nextBreak === -1 ? after : after.slice(0, nextBreak)).trim();
        if (looksLikeLiteralItem(nextToken, strings)) {
          continue;
        }
        inValueList = false;
      }
      if (pairDepth > 0) {
        pairDepth--;
        i += m[0].length - 1;
        continue;
      }
      if (matchedOp === targetSep) {
        return [body.slice(0, i).trim(), after.trim()];
      }
    }
  }
  return null;
}

function parseCondition(rawCond: string, strings: string[], allowBareComma = false): ConditionNode {
  let text = stripLeadingConnectors(stripTrailingPunct(cleanText(rawCond)));
  text = unwrapOuterParens(text);

  // 1. Empty group literals (Section 1.7)
  if (/^(?:all|every)(?:\s+conditions)?\s+(?:of|in)\s+an?\s+empty\s+list(?:\s+of\s+conditions)?(?:\s+are\s+met)?(?:\s*,?\s*which\s+is\s+always\s+true)?$/i.test(text)) {
    return { all: [] };
  }
  if (/^(?:any(?:\s+one)?|at\s+least\s+one)(?:\s+condition)?\s+(?:of|in)\s+an?\s+empty\s+list(?:\s+of\s+conditions)?(?:\s+is\s+met)?(?:\s*,?\s*which\s+is\s+always\s+false)?$/i.test(text)) {
    return { any: [] };
  }

  // 2. Colon-list groups: "all of these: ...", "any one of these: ...", "three things come together: ..."
  const allColonRe =
    /^(?:(?:all|each|every\s+one)(?:\s+(?:two|three|four|five|six|seven|eight|nine|ten|\d+))?\s+of\s+(?:these|the\s+following)(?:\s+(?:two|three|four|five|six|seven|eight|nine|ten|\d+))?(?:\s+(?:conditions|things|checks))?|(?:the\s+following\s+)?(?:two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:things|conditions|checks))(?:\s+(?:are\s+(?:all\s+)?(?:true|met)|is\s+(?:true|met)|hold|holds|apply|applies|come\s+together|all\s+hold|all\s+apply))?\s*:\s*([\s\S]+)$/i;
  const mAllColon = allColonRe.exec(text);
  if (mAllColon) {
    const split = splitTopLevel(mAllColon[1], strings, true);
    return { all: split.items.map((item) => parseCondition(item, strings, false)) };
  }

  const anyColonRe =
    /^(?:any(?:\s+one)?\s+of\s+(?:these|the\s+following)(?:\s+(?:two|three|four|five|six|seven|eight|nine|ten|\d+))?(?:\s+(?:conditions|things|checks))?|(?:at\s+least\s+)?one\s+of\s+(?:these|the\s+following)(?:\s+(?:two|three|four|five|six|seven|eight|nine|ten|\d+))?(?:\s+(?:conditions|things|checks))?)(?:\s+(?:is\s+(?:true|met)|are\s+(?:true|met)|holds?|applies|apply))?\s*:\s*([\s\S]+)$/i;
  const mAnyColon = anyColonRe.exec(text);
  if (mAnyColon) {
    const split = splitTopLevel(mAnyColon[1], strings, true);
    return { any: split.items.map((item) => parseCondition(item, strings, false)) };
  }

  // 2b. Negated colon-list: "it is not the case that all of these are true: A, B, and C".
  //     A colon list runs to the end of the text, so the negation covers all of it.
  const notColon = /^(?:it\s+is\s+not\s+the\s+case\s+that|it's\s+not\s+the\s+case\s+that|not\s+the\s+case\s+that)\s+([\s\S]+)$/i.exec(text);
  if (notColon && (allColonRe.test(notColon[1].trim()) || anyColonRe.test(notColon[1].trim()))) {
    return { not: parseCondition(notColon[1], strings, false) };
  }

  // 3. Top-level split first (handles flat chains like "A, and B, and on top of both of those C"
  //    while keeping balanced "both ... and ...", "either ... or ...", and "it is not the case that both ... and ..." intact)
  const split = splitTopLevel(text, strings, allowBareComma);
  if (split.kind === 'all') {
    return { all: split.items.map((item) => parseCondition(item, strings, false)) };
  }
  if (split.kind === 'any') {
    return { any: split.items.map((item) => parseCondition(item, strings, false)) };
  }

  // 4. Negation wrapping a group ("it is not the case that both/either/all of/any of...")
  const notPrefixRe = /^(?:it\s+is\s+not\s+the\s+case\s+that|it's\s+not\s+the\s+case\s+that|not\s+the\s+case\s+that)\s+([\s\S]+)$/i;
  const mNotGroup = notPrefixRe.exec(text);
  if (mNotGroup && /^(?:both|either|all\s+of|any(?:\s+one)?\s+of|at\s+least\s+one\s+of|\w+\s+things)/i.test(mNotGroup[1].trim())) {
    return { not: parseCondition(mNotGroup[1], strings, allowBareComma) };
  }

  // 5. Binary "both X and Y" / "either X or Y"
  if (/^both\s+/i.test(text)) {
    const pair = splitBinaryPair(text.replace(/^both\s+/i, ''), 'both', strings);
    if (pair) {
      return {
        all: [parseCondition(pair[0], strings, false), parseCondition(pair[1], strings, false)],
      };
    }
  }
  if (/^either\s+/i.test(text)) {
    const pair = splitBinaryPair(text.replace(/^either\s+/i, ''), 'either', strings);
    if (pair) {
      return {
        any: [parseCondition(pair[0], strings, false), parseCondition(pair[1], strings, false)],
      };
    }
  }

  // 6. Single-clause negation ("it is not the case that <leaf>")
  const mNotSingle = notPrefixRe.exec(text);
  if (mNotSingle) {
    return { not: parseCondition(mNotSingle[1], strings, false) };
  }

  // 7. Atomic leaf. A leaf we cannot read becomes a marker instead of failing the whole ruleset.
  try {
    return parseLeaf(text, strings);
  } catch (err) {
    return { fact: UNPARSED_FACT, op: 'eq', value: err instanceof Error ? err.message : String(err) };
  }
}

const UNPARSED_FACT = '__unparsed__';

/** Marker leaves that sit under a `not` would flip to true, so the caller drops the whole rule. */
function containsUnparsed(node: ConditionNode, underNot = false): { any: boolean; underNot: boolean } {
  if ('all' in node || 'any' in node) {
    const kids = 'all' in node ? node.all : node.any;
    let found = false;
    let neg = false;
    for (const k of kids) {
      const r = containsUnparsed(k, underNot);
      found ||= r.any;
      neg ||= r.underNot;
    }
    return { any: found, underNot: neg };
  }
  if ('not' in node) return containsUnparsed(node.not, true);
  const isMarker = node.fact === UNPARSED_FACT;
  return { any: isMarker, underNot: isMarker && underNot };
}

/** Replaces marker leaves with a group that is always false ({"any": []}). */
function neutralizeUnparsed(node: ConditionNode): ConditionNode {
  if ('all' in node) return { all: node.all.map(neutralizeUnparsed) };
  if ('any' in node) return { any: node.any.map(neutralizeUnparsed) };
  if ('not' in node) return { not: neutralizeUnparsed(node.not) };
  return node.fact === UNPARSED_FACT ? { any: [] } : node;
}

// ---------- Public Compiler Entry Points ----------

function collectReferencedFacts(node: ConditionNode, out: Set<string>): void {
  if ('all' in node) {
    for (const c of node.all) collectReferencedFacts(c, out);
  } else if ('any' in node) {
    for (const c of node.any) collectReferencedFacts(c, out);
  } else if ('not' in node) {
    collectReferencedFacts(node.not, out);
  } else {
    out.add(node.fact);
  }
}

/** Strict compile: throws CompilationError when any part of the text cannot be read. */
export function compileRuleStrict(raw: RawRule): CompiledRule {
  const rule = compileRuleInner(raw);
  const probe = containsUnparsed(rule.when);
  if (probe.any) {
    throw new CompilationError(`Unreadable condition in rule ${raw.id}`);
  }
  return rule;
}

/**
 * Resilient compile used by the service. One unreadable rule must never cost the whole ruleset
 * (a 422 drops every rule for the rest of the night). Unreadable leaves become always-false;
 * if one sits under a negation, or the outcome/stop cannot be read, the rule never matches.
 * Facts of the readable leaves are still reported.
 */
export function compileRule(raw: RawRule): CompiledRule {
  try {
    const rule = compileRuleInner(raw);
    const probe = containsUnparsed(rule.when);
    if (!probe.any) return rule;
    console.warn(`[compiler] rule ${raw.id}: unreadable condition part, text: ${raw.text}`);
    const when: ConditionNode = probe.underNot ? { any: [] } : neutralizeUnparsed(rule.when);
    return {
      ...rule,
      when,
      referencedFacts: rule.referencedFacts.filter((f) => f !== UNPARSED_FACT),
    };
  } catch (err) {
    console.warn(
      `[compiler] rule ${raw.id}: ${err instanceof Error ? err.message : String(err)}; rule will never match. text: ${raw.text}`
    );
    return {
      id: raw.id,
      priority: raw.priority,
      enabled: raw.enabled,
      when: { any: [] },
      then: { decision: 'APPROVE', reason: 'NONE', freeze: false },
      stop: false,
      referencedFacts: [],
    };
  }
}

function compileRuleInner(raw: RawRule): CompiledRule {
  const { masked, strings } = maskQuotedStrings(raw.text);
  const { rest, stop } = extractStopFlag(masked);
  const { condText, outcome } = splitConditionAndOutcome(rest);
  const when = parseCondition(condText, strings, false);
  const factSet = new Set<string>();
  collectReferencedFacts(when, factSet);

  return {
    id: raw.id,
    priority: raw.priority,
    enabled: raw.enabled,
    when,
    then: outcome,
    stop,
    referencedFacts: Array.from(factSet),
  };
}

function compareCodePoints(a: string, b: string): number {
  const ca = Array.from(a);
  const cb = Array.from(b);
  const len = Math.min(ca.length, cb.length);
  for (let i = 0; i < len; i++) {
    const cpA = ca[i].codePointAt(0)!;
    const cpB = cb[i].codePointAt(0)!;
    if (cpA !== cpB) return cpA - cpB;
  }
  return ca.length - cb.length;
}

export function compileRuleset(raw: RawRuleset): CompiledRuleset {
  const compiledRules = raw.rules.map((r) => compileRule(r));

  // Sort by priority ascending, then id in ascending Unicode code-point order
  compiledRules.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return compareCodePoints(a.id, b.id);
  });

  // Collect all known non-event.* facts & features referenced by enabled rules
  const enabledFactSet = new Set<string>();
  for (const r of compiledRules) {
    if (!r.enabled) continue;
    for (const f of r.referencedFacts) {
      if (isKnownNonEventFact(f)) {
        enabledFactSet.add(f);
      }
    }
  }

  return {
    version: raw.version,
    default: {
      decision: raw.default.decision,
      reason: raw.default.reason,
    },
    rules: compiledRules,
    enabledFacts: Array.from(enabledFactSet),
  };
}
