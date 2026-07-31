// STUDIO SHOOT — shared secret/PII detection for planned steps.
//
// One predicate, three consumers, so they can never disagree:
//  • the recorder decides which typed fields get pixelated in the video,
//  • run.ts scrubs values out of persisted artifacts (plan.json / screenplay.json
//    are uploaded to object storage — a plaintext password there outlives the job),
//  • logs mask what they echo back.
//
// A step is sensitive when the planner flagged it (type=password input, or the
// model declared the value sensitive) OR the field's accessible name says so —
// the name heuristic catches credentials typed into plain text inputs that no
// flag covered: government IDs (IIN/ИИН/ЖСН, BIN), PINs, tokens, card numbers.
import type { PlannedStep } from '../../types.js';

const SENSITIVE_TARGET = new RegExp(
  [
    'password',
    'passwd',
    'passphrase',
    'пароль',
    'құпия\\s*с[оө]з', // kk: password
    '\\bpin\\b',
    'пин[- ]?код',
    '\\biin\\b',
    'иин',
    'жсн',
    '\\bbin\\b',
    'бин',
    '\\bssn\\b',
    'token',
    'secret',
    'api[- ]?key',
    '\\bcvv\\b',
    '\\bcvc\\b',
    'card\\s*number',
    'номер\\s*карты',
    '\\botp\\b',
    '\\b2fa\\b',
    'verification\\s*code',
    'код\\s*подтверждения',
  ].join('|'),
  'i',
);

/** Should this step's typed value be treated as a secret (pixelated + never persisted)? */
export function isSensitiveStep(step: Pick<PlannedStep, 'op' | 'secret' | 'target'>): boolean {
  if (step.op !== 'type') return false;
  if (step.secret) return true;
  return SENSITIVE_TARGET.test(step.target || '');
}

/** Copy of `steps` safe to persist: sensitive values replaced, flag made explicit. */
export function scrubSteps(steps: PlannedStep[]): PlannedStep[] {
  return steps.map((s) =>
    isSensitiveStep(s) && s.value ? { ...s, value: '[redacted]', secret: true } : s,
  );
}
