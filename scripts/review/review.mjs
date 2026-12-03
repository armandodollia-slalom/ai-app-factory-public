#!/usr/bin/env node
// Review stage of the AI pipeline: architecture review of the implementation. See docs/ai-pipeline/review.md.
import { parseArgs, requireStory, runMain, stageHook } from '../pipeline/lib/cli.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { loadState } from '../pipeline/lib/state.mjs';
import { listStories } from '../pipeline/lib/stories.mjs';
import { setLogTag } from '../pipeline/lib/util.mjs';
import { hookStop, resetReview, resumeReview, reviewMetrics, reviewRound, sessionContext } from './lib/review.mjs';

setLogTag('review');

const USAGE = `Usage: node scripts/review/review.mjs <command> [options]

  run [story]                   run one architecture review round now (policy pack, then reviewer) and print the verdict
  status [story]
  resume [story] [--force]      report review rounds cut short by a crash (the next Stop reruns them);
                                --force clears a review that crashed too often so it runs again
  metrics [--json] [--since <iso-date>]

Hooks (called by scripts/pipeline/pipeline.mjs)
  hook stop | hook session-start | hook story-start <story>`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest, new Set(['since']));
  if (!command || command === 'help' || flags.help) {
    console.log(USAGE);
    return 0;
  }
  const config = loadConfig('review');

  switch (command) {
    case 'run': {
      const story = requireStory(config, positional[0], { fallbackActive: true });
      console.log(JSON.stringify(await reviewRound(config, story, loadState(config, story.key).review.rounds + 1), null, 2));
      return 0;
    }

    case 'status': {
      const stories = positional.length ? positional.map((a) => requireStory(config, a)) : listStories(config);
      for (const story of stories) {
        const { review } = loadState(config, story.key);
        console.log(`${story.key.padEnd(10)} review=${review.lastVerdict ?? '-'}${review.rounds ? ` (round ${review.rounds})` : ''}${review.approvedHash ? ` approved=${review.approvedHash}` : ''}`);
        if (positional.length && review.lastReason) console.log(`\nLast review:\n${review.lastReason}`);
      }
      return 0;
    }

    case 'resume': {
      const stories = positional.length ? positional.map((a) => requireStory(config, a)) : listStories(config);
      const lines = stories.map((story) => resumeReview(config, story, { force: Boolean(flags.force) })).filter(Boolean);
      console.log(lines.join('\n') || 'No interrupted architecture reviews.');
      return 0;
    }

    case 'metrics': {
      const m = reviewMetrics(config, { since: flags.since });
      if (flags.json) console.log(JSON.stringify(m, null, 2));
      else {
        console.log(`Architecture reviews: ${m.rounds} rounds over ${m.stories} stories, ${m.approvals} approvals, first-round approval rate ${m.firstRoundApprovalRate}`);
        const cats = Object.entries(m.findingsByCategory).map(([c, n]) => `${c}=${n}`).join(' ');
        console.log(`Findings by category: ${cats || 'none'}`);
      }
      return 0;
    }

    case 'hook':
      return stageHook(config, positional, { reset: resetReview, stop: hookStop, session: sessionContext });

    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

runMain(main, 'review');
