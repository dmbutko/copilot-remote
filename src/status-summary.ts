import { TOOL_LABELS } from './constants.js';

type ToolArguments = Record<string, unknown> | undefined;

interface AssistantPlanToolRequestLike {
  name?: string;
  arguments?: ToolArguments;
}

export interface AssistantPlanSummary {
  intentText?: string;
  activeToolStatus?: string;
}

export interface ToolStatusSummary {
  label: string;
  detail?: string;
  statusLine: string;
}

export interface SubagentStatusSummary {
  statusLine: string;
}

/** Only called for a parent's own background run. Keep unrecognised prose verbatim. */
export function backgroundAnswerText(text: string, beforeFirstResult: boolean): string {
  const marker = /^Agent status:[^\n]*\n*/i.exec(text);
  let rest = text.slice(marker?.[0].length ?? 0).trim();
  let outlineHeader = !!marker;
  const lead = /^(?:(?:the (?:first|second|last)|one|two|both|\d+) )?(?:(?:research|background) )?agents? (?:is|are) (?:back|done|(?:still )?(?:running|working))(?=[.!:,;])/i.exec(rest);
  if (lead) {
    // Only strip a second clause about another *agent*, not e.g. "the migration is still running".
    const suffix = rest.slice(lead[0].length).replace(/^[;,] (?:the other|the (?:[\w/-]+ ){1,4}(?:agent|one)) is (?:still )?(?:running|working)(?=[.!:])/i, '');
    if (/^[.!:](?:\s|$)/.test(suffix)) {
      outlineHeader ||= suffix.startsWith(':');
      rest = suffix.slice(1).trimStart();
    }
  }
  const body = rest.replace(/(?:^|\n\s*\n)I['’]ll (?:report back|follow up) (?:once|when) (?:both are done|(?:[\w/-]+ ){0,8}(?:research lands|agents? (?:finishes|finish|returns|return)))[.!]?$/i, '').trim();
  if (/^(?:I['’]m )?waiting for (?:the (?:review|agents?)|both agents)(?: to (?:finish|return))?[.!…]?$/i.test(body)) return '';
  // Only discard a launch outline if *every* numbered item describes assigned work.
  if (beforeFirstResult && outlineHeader && (marker || body !== rest.trim())) {
    const outline = body.split(/\n+/).every(line => {
      const task = /^\d+[.)] \*\*[^*\n]+[?:]\*\* (.+)$/.exec(line.trim())?.[1];
      return task && (/^(?:check (?:the|whether|if)|research (?:availability|options)|compare the|find out|how|whether|which)\b/i.test(task) ||
        /^[^.!?]+, with (?:specs|sources|links)\b[^.!?]+as the baseline\.?$/i.test(task));
    });
    if (outline) return '';
  }
  return body;
}

/** v2 shell events are fragments, including standalone newlines, not complete lines. */
export function appendShellOutput(previous: string, chunk: string): string {
  const bounded = (previous + chunk.slice(-3800)).slice(-3800).replace(/^[\uDC00-\uDFFF]/, '');
  const lines = bounded.split('\n');
  const partial = lines.pop()!;
  return [...lines.filter((line) => line.trim()).slice(partial.trim() ? -2 : -3), partial].join('\n');
}

function getString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function clip(text: string, max = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= max) return normalized;
  // Drop a dangling high surrogate: slicing UTF-16 code units can split an
  // emoji, and Telegram rejects the whole message as invalid UTF-8.
  const head = normalized.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return head + '…';
}

function toInlineCode(text: string, max = 80): string {
  const safe = clip(text.replace(/`/g, ''), max);
  return safe ? `\`${safe}\`` : '';
}

function humanizeAgentName(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

export function formatToolStatus(toolName: string, args?: ToolArguments): ToolStatusSummary {
  const description = getString(args?.description);
  const command = getString(args?.command);
  const url = getString(args?.url);
  const filePath = getString(args?.file_path) ?? getString(args?.path);
  const pattern = getString(args?.pattern) ?? getString(args?.query);
  const agentType = getString(args?.agent_type);
  const prompt = getString(args?.prompt);

  const label = TOOL_LABELS[toolName] ?? (toolName === 'task' ? '🤖 Agent' : '🔧 ' + toolName);

  let detail: string | undefined;
  switch (toolName) {
    case 'task':
      detail =
        description ??
        (agentType ? `\`${clip(agentType, 48)}\` agent` : undefined) ??
        (prompt ? clip(prompt, 96) : undefined);
      break;
    case 'bash':
    case 'run_bash':
      detail = description ?? (command ? toInlineCode(command, 96) : undefined);
      break;
    case 'web_fetch':
    case 'web_search':
      detail =
        description ?? (url ? toInlineCode(url, 96) : undefined) ?? (pattern ? toInlineCode(pattern, 72) : undefined);
      break;
    case 'view':
    case 'read_file':
    case 'edit_file':
    case 'create_file':
    case 'write_file':
    case 'delete_file':
    case 'list_dir':
      detail = description ?? (filePath ? toInlineCode(filePath, 88) : undefined);
      break;
    case 'grep_search':
    case 'search':
    case 'glob':
      detail =
        description ??
        (pattern ? toInlineCode(pattern, 72) : undefined) ??
        (filePath ? toInlineCode(filePath, 72) : undefined);
      break;
    default:
      detail =
        description ??
        (command ? toInlineCode(command, 88) : undefined) ??
        (filePath ? toInlineCode(filePath, 88) : undefined) ??
        (url ? toInlineCode(url, 88) : undefined) ??
        (pattern ? toInlineCode(pattern, 72) : undefined) ??
        (agentType ? `\`${clip(agentType, 48)}\`` : undefined) ??
        (prompt ? clip(prompt, 96) : undefined);
      break;
  }

  return {
    label,
    detail,
    statusLine: detail ? `${label} ${detail}` : label,
  };
}

export function extractAssistantPlan(input: {
  content?: string;
  reasoningText?: string;
  toolRequests?: AssistantPlanToolRequestLike[];
}): AssistantPlanSummary {
  const toolRequests = (input.toolRequests ?? []).filter(
    (toolRequest): toolRequest is AssistantPlanToolRequestLike & { name: string } =>
      typeof toolRequest?.name === 'string',
  );
  const intentRequest = toolRequests.find((toolRequest) => toolRequest.name === 'report_intent');
  const actionableRequest = toolRequests.find((toolRequest) => toolRequest.name !== 'report_intent');
  const intentText = getString(intentRequest?.arguments?.intent) ?? getString(intentRequest?.arguments?.message);

  return {
    intentText,
    activeToolStatus: actionableRequest
      ? formatToolStatus(actionableRequest.name, actionableRequest.arguments).statusLine
      : undefined,
  };
}

export function formatSubagentStatus(input: {
  agentName?: string;
  agentDisplayName?: string;
  agentDescription?: string;
}): SubagentStatusSummary {
  const displayName =
    getString(input.agentDisplayName) ??
    (getString(input.agentName) ? humanizeAgentName(getString(input.agentName)!) : undefined) ??
    'Agent';
  return {
    statusLine: `🤖 Starting ${clip(displayName, 72)}`,
  };
}

/**
 * Tail of streamed reasoning, bounded for the progress bubble. Sliced from the
 * end so it tracks current activity, never starting on a lone low surrogate
 * (invalid UTF-8 would make Telegram reject the whole message).
 */
export function reasoningTail(text: string, max = 200): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= max) return normalized;
  let tail = normalized.slice(-max);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return '…' + tail;
}
