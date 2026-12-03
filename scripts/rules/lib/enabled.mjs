// Whether the proven rules are on (`rules.enabled`, default false), and the names other stages read: every entry point
// of epic #48 asks this first and does nothing when it is off. It imports nothing of the rules' own, so a stage that
// only asks loads none of their code.
import { setting } from '../../pipeline/lib/settings.mjs';

export const rulesOn = (config) => setting(config, 'rules.enabled') === true;

// The outcome of a ticket whose rule the proof stage could not prove, and the stage of its escalation note
// (`<KEY>-proofs.md`).
export const UNPROVED = 'rule-unproved';
export const RULES_STAGE = 'proofs';
