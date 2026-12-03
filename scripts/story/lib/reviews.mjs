// What the answers of each kind of owner review do (`board resolve-check`): the story review of the storyWriting stage
// (GEN-28, the question round GEN-22 included) and the rules review of the codebase pass and of a rule's adapter
// (GEN-23, GEN-26). A review that carries rules is applied on the base branch and committed there as a pull request
// (persist.mjs), never only in the checkout the job happens to run in. The board command loads these only when it
// resolves a comment, so the board's own modules need none of the rules' code.
import { rulesOn } from '../../rules/lib/enabled.mjs';
import { applyOnBase } from '../../rules/lib/persist.mjs';
import { applyRulesReview, RULES_REVIEW } from '../../rules/lib/review.mjs';
import { applyStoryReview, STORY_REVIEW } from './review.mjs';

// The store a review changes is the base branch's worktree (`store`, a config rooted there); everything else (the
// tracker, the board, the metrics) stays the job's own.
const onBase = (apply) => (config, args) => (rulesOn(config) && args.marker.rules?.length ? applyOnBase(config, { marker: args.marker, issue: args.issue, ids: args.marker.rules.map((r) => r.id), publisher: args.publisher }, (store) => apply(config, { ...args, store })) : apply(config, args));

export const REVIEW_KINDS = { [STORY_REVIEW]: onBase(applyStoryReview), [RULES_REVIEW]: onBase(applyRulesReview) };
