/**
 * Shared reading of Codex `request_user_input` calls: the tool with which Codex
 * asks the user one to three questions, each offering options, and waits for
 * the answers. It mirrors Claude Code's `AskUserQuestion`, and the same rule
 * decides what is a decision: an answer that EXACTLY matches an option label
 * the question offered is a confirmed selection; any other non-empty answer is
 * a free-form reply, which is not a decision. The two sets are exact
 * complements, decided here in one place, as they are for `AskUserQuestion`.
 *
 * Only the shape there are samples of is read: a `function_call` named
 * `request_user_input` whose JSON `arguments` hold
 * `{ questions: [{ id, header, question, options: [{ label, description }] }] }`,
 * answered by the `function_call_output` of the same `call_id`, whose JSON
 * `output` holds `{ answers: { <question id>: { answers: [<one answer>] } } }`.
 * Anything else is reported as unread rather than guessed at: a call in
 * another shape (one that names no call id, or whose answer is recorded in
 * an output that is not that JSON string), a question whose answer is not
 * exactly one string (several answers have no sample), and a call made from
 * inside a script.
 *
 * The rollout is the vendor's internal log, so every field is read
 * defensively.
 */

type Record_ = Record<string, unknown>;

/** The tool name Codex records for the call. */
export const REQUEST_USER_INPUT_TOOL = "request_user_input";

/** One answered question of a `request_user_input` call. */
export type CodexUserInputAnswer = {
  /** The question as it was asked. */
  question: string;
  /** The answer as it was recorded. */
  answer: string;
  /**
   * Whether the answer, trimmed, equals a label the question offered (also
   * trimmed): a confirmed selection, which is a decision. `false` is a
   * free-form reply.
   */
  selection: boolean;
};

/** What one `request_user_input` call holds, as far as it could be read. */
export type CodexUserInputCall = {
  /** The answers read, in question order. An empty or blank answer is in neither set and left out. */
  answers: CodexUserInputAnswer[];
  /** Whether any part of the call was in a shape there is no sample of, and so was not read. */
  unread: boolean;
};

/**
 * Index the `output` of every `function_call_output` by its `call_id`, so a
 * call's answers can be found at the call. The output is kept as recorded,
 * whatever its shape: an answer recorded in a shape there is no sample of is
 * then unread, not taken for an answer that has not arrived.
 */
export function indexUserInputOutputs(records: ReadonlyArray<Record_>): Map<string, unknown> {
  const byId = new Map<string, unknown>();
  for (const record of records) {
    if (readString(record.type) !== "response_item") continue;
    const payload = isObject(record.payload) ? record.payload : undefined;
    if (payload === undefined || readString(payload.type) !== "function_call_output") continue;
    const callId = readString(payload.call_id);
    if (callId !== undefined) byId.set(callId, payload.output);
  }
  return byId;
}

/**
 * Read one `request_user_input` `function_call` payload against the indexed
 * outputs. Returns `undefined` when the call has no answer yet (the user has
 * not answered, or the log stops there): nothing is known, and nothing is
 * unread either; a later import reads it once the answer is there. A call
 * that names no call id can never be matched to its answer, and is unread.
 */
export function readUserInputCall(
  payload: Record_,
  outputsByCallId: ReadonlyMap<string, unknown>,
): CodexUserInputCall | undefined {
  const callId = readString(payload.call_id);
  if (callId === undefined) return { answers: [], unread: true };
  if (!outputsByCallId.has(callId)) return undefined;
  const output = outputsByCallId.get(callId);
  const questions = readQuestions(readString(payload.arguments));
  const answersById = readAnswers(typeof output === "string" ? output : undefined);
  if (questions === undefined || answersById === undefined) return { answers: [], unread: true };
  let unread = questions.unread;
  const answers: CodexUserInputAnswer[] = [];
  for (const { id, question, labels } of questions.read) {
    const answer = readSingleAnswer(answersById[id]);
    if (answer === undefined) {
      unread = true;
      continue;
    }
    const trimmed = answer.trim();
    if (trimmed.length === 0) continue;
    answers.push({ question, answer, selection: labels.has(trimmed) });
  }
  return { answers, unread };
}

/** The questions a call's `arguments` ask, or `undefined` when they are not the sampled shape. */
function readQuestions(
  raw: string | undefined,
):
  | { read: Array<{ id: string; question: string; labels: Set<string> }>; unread: boolean }
  | undefined {
  const parsed = parseJson(raw);
  if (parsed === undefined || !Array.isArray(parsed.questions)) return undefined;
  const read: Array<{ id: string; question: string; labels: Set<string> }> = [];
  let unread = false;
  for (const q of parsed.questions) {
    const id = isObject(q) ? readString(q.id) : undefined;
    const question = isObject(q) ? readString(q.question) : undefined;
    if (!isObject(q) || id === undefined || question === undefined || !Array.isArray(q.options)) {
      unread = true;
      continue;
    }
    const labels = new Set<string>();
    for (const option of q.options) {
      const label = isObject(option) ? readString(option.label) : undefined;
      if (label !== undefined) labels.add(label.trim());
    }
    read.push({ id, question, labels });
  }
  return { read, unread };
}

/** The answers map of a call's output, or `undefined` when it is not the sampled shape. */
function readAnswers(output: string | undefined): Record_ | undefined {
  const parsed = parseJson(output);
  if (parsed === undefined || !isObject(parsed.answers)) return undefined;
  return parsed.answers;
}

/** A question's answer when it is exactly one string, as every sample is; otherwise `undefined`. */
function readSingleAnswer(entry: unknown): string | undefined {
  if (!isObject(entry) || !Array.isArray(entry.answers) || entry.answers.length !== 1) {
    return undefined;
  }
  const [answer] = entry.answers;
  return typeof answer === "string" ? answer : undefined;
}

function parseJson(raw: string | undefined): Record_ | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record_ {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
