import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendShellOutput,
  backgroundAnswerText,
  extractAssistantPlan,
  formatSubagentStatus,
  formatToolStatus,
  reasoningTail,
} from '../status-summary.js';

describe('status-summary', () => {
  it('keeps findings and errors following an explicitly marked agent status', () => {
    const body = 'The second search failed.\n\n- [Source](https://example.test/a)\n- First finding.';
    assert.equal(backgroundAnswerText(`Agent status: One task finished.\n\n${body}`, false), body);
    for (const prefix of ['', 'Agent status: One result is in.\n\n']) {
      assert.equal(backgroundAnswerText(`${prefix}${body}\n\nI'll follow up when the other agent returns.`, false), body);
    }
    assert.equal(backgroundAnswerText("Agent status: Both agents are running:\n\n1. **Fit:** Check the clamp.\n\nI'll report back once both are done.", true), '');
    assert.equal(backgroundAnswerText(`${body}\n\nI'll follow up when the migration finishes.`, false), `${body}\n\nI'll follow up when the migration finishes.`);
  });

  it('does not discard a numbered list of findings as a launch outline', () => {
    const findings = '1. **Cost:** The smaller option costs $200.\n2. **Fit:** The larger option needs an adapter.';
    const text = `Two agents are running:\n\n${findings}\n\nI'll report back once both are done.`;
    assert.equal(backgroundAnswerText(text, true), findings);
    const ambiguous = 'The first agent is back with an unexpected finding: the adapter is missing.';
    assert.equal(backgroundAnswerText(ambiguous, false), ambiguous);
    const externalStatus = 'The first agent is back; the migration is still running.';
    assert.equal(backgroundAnswerText(externalStatus, false), externalStatus);
    const factual = '1. **Fit:** Research confirms only B fits.';
    assert.equal(backgroundAnswerText(`Two agents are running:\n\n${factual}\n\nI'll report back once both are done.`, true), factual);
    assert.equal(backgroundAnswerText('Waiting for the review.', true), '');
  });

  it('joins fragmented shell output and retains only the last three displayed lines', () => {
    let tail = 'old\none\ntwo\n';
    for (const chunk of ['ER', 'R', 'OR: disk', ' full', '\n']) tail = appendShellOutput(tail, chunk);
    assert.equal(tail, 'one\ntwo\nERROR: disk full\n');
    assert.equal(appendShellOutput(tail, 'next'), 'two\nERROR: disk full\nnext');
    assert.equal(appendShellOutput('', 'x'.repeat(8000)).length, 3800);
  });
  it('formats task tool status using the human description first', () => {
    assert.deepEqual(
      formatToolStatus('task', {
        agent_type: 'code-review',
        description: 'Code review github-remote',
        prompt: 'Please do a thorough code review',
      }),
      {
        label: '🤖 Agent',
        detail: 'Code review github-remote',
        statusLine: '🤖 Agent Code review github-remote',
      },
    );
  });

  it('formats bash tool status using description before raw command text', () => {
    assert.deepEqual(
      formatToolStatus('bash', {
        description: 'Check git status for staged/unstaged changes',
        command: 'cd ~/source/github-remote && git --no-pager status',
      }),
      {
        label: '▶️ Run',
        detail: 'Check git status for staged/unstaged changes',
        statusLine: '▶️ Run Check git status for staged/unstaged changes',
      },
    );
  });

  it('extracts intent and the first actionable tool from assistant planning metadata', () => {
    assert.deepEqual(
      extractAssistantPlan({
        content: '',
        reasoningText: 'The user wants a thorough code review.\n\nLet me start by checking git status.',
        toolRequests: [
          { name: 'report_intent', arguments: { intent: 'Reviewing code changes' } },
          {
            name: 'bash',
            arguments: {
              description: 'Check git status for staged/unstaged changes',
              command: 'cd ~/source/github-remote && git --no-pager status',
            },
          },
        ],
      }),
      {
        intentText: 'Reviewing code changes',
        activeToolStatus: '▶️ Run Check git status for staged/unstaged changes',
      },
    );
  });

  it('formats subagent milestones for human-readable progress updates', () => {
    assert.deepEqual(formatSubagentStatus({ agentName: 'code-review', agentDisplayName: 'Code Review Agent' }), {
      statusLine: '🤖 Starting Code Review Agent',
    });
  });
});

describe('reasoningTail', () => {
  it('returns short text unchanged and collapses whitespace', () => {
    assert.equal(reasoningTail('Comparing   the\n  grain pattern'), 'Comparing the grain pattern');
    assert.equal(reasoningTail('   '), '');
  });

  it('never starts on a lone low surrogate when the cut lands inside an emoji', () => {
    const text = 'x'.repeat(50) + '\u{1F527}' + 'y'.repeat(199);
    const tail = reasoningTail(text, 200);
    const first = tail.charCodeAt(1); // index 0 is the ellipsis prefix
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'must not start on a lone low surrogate');
    assert.equal(Buffer.from(tail, 'utf8').toString('utf8'), tail, 'must round-trip as valid UTF-8');
  });

  it('marks clipped text with an ellipsis', () => {
    const tail = reasoningTail('alpha bravo ' + 'z'.repeat(400), 200);
    assert.ok(tail.startsWith('…'));
    assert.equal(tail.length, 201);
  });

  it('clip() never leaves a dangling high surrogate', () => {
    // formatToolStatus clips through clip(); a cut inside an emoji would emit
    // invalid UTF-8 and Telegram would reject the edit.
    const status = formatToolStatus('bash', { command: 'x'.repeat(95) + '\u{1F527}tail' }).statusLine;
    assert.equal(Buffer.from(status, 'utf8').toString('utf8'), status, 'must round-trip as valid UTF-8');
  });
});
