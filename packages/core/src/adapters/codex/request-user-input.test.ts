import { describe, expect, it } from "vitest";
import { indexUserInputOutputs, readUserInputCall } from "./request-user-input.js";

// The shapes follow the sampled `request_user_input` records; the content is made up.
const call = (args: unknown, callId: unknown = "c1") => ({
  type: "function_call",
  name: "request_user_input",
  call_id: callId,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});

const questions = {
  questions: [
    {
      id: "q1",
      header: "Cache",
      question: "Where should the cache live?",
      options: [
        { label: "Memory", description: "Fast" },
        { label: "Disk", description: "Durable" },
      ],
    },
  ],
};

describe("indexUserInputOutputs", () => {
  it("indexes the output of each function_call_output record by call_id, whatever its shape", () => {
    const outputs = indexUserInputOutputs([
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c1", output: "x" },
      },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c3", output: [] },
      },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c4", output: "" },
      },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c5" } },
      // Not kept: another record type, no call id, a payload that is not an object.
      { type: "event_msg", payload: { type: "function_call_output", call_id: "c2", output: "y" } },
      { type: "response_item", payload: { type: "function_call_output", output: "z" } },
      { type: "response_item", payload: "not an object" },
    ]);
    expect([...outputs]).toEqual([
      ["c1", "x"],
      ["c3", []],
      ["c4", ""],
      ["c5", undefined],
    ]);
  });
});

describe("readUserInputCall", () => {
  it("reads each answered question as a selection or a free-form reply", () => {
    const outputs = new Map([
      ["c1", JSON.stringify({ answers: { q1: { answers: ["Disk"] } } })],
      ["c2", JSON.stringify({ answers: { q1: { answers: ["Both, later"] } } })],
    ]);
    expect(readUserInputCall(call(questions), outputs)).toEqual({
      answers: [{ question: "Where should the cache live?", answer: "Disk", selection: true }],
      unread: false,
    });
    expect(readUserInputCall(call(questions, "c2"), outputs)).toEqual({
      answers: [
        { question: "Where should the cache live?", answer: "Both, later", selection: false },
      ],
      unread: false,
    });
  });

  it("is undefined while the call has no answer", () => {
    expect(readUserInputCall(call(questions), new Map())).toBeUndefined();
    expect(readUserInputCall(call(questions), new Map([["c2", "{}"]]))).toBeUndefined();
  });

  it("marks a call that names no call id unread, as it can never be matched to its answer", () => {
    const { call_id: _, ...withoutId } = call(questions);
    for (const payload of [
      call(questions, 7),
      call(questions, null),
      call(questions, ""),
      withoutId,
    ]) {
      expect(readUserInputCall(payload, new Map([["7", "{}"]]))).toEqual({
        answers: [],
        unread: true,
      });
    }
  });

  it("marks a call unread when its answer is recorded in an output that is not a string", () => {
    const answer = { answers: { q1: { answers: ["Disk"] } } };
    for (const output of [
      [{ type: "input_text", text: JSON.stringify(answer) }],
      answer,
      undefined,
    ]) {
      expect(readUserInputCall(call(questions), new Map([["c1", output]]))).toEqual({
        answers: [],
        unread: true,
      });
    }
  });

  it("reads a question with no options, whose every answer is then free-form", () => {
    const outputs = new Map([["c1", JSON.stringify({ answers: { q1: { answers: ["Disk"] } } })]]);
    const noOptions = { questions: [{ id: "q1", question: "Where?", options: [] }] };
    expect(readUserInputCall(call(noOptions), outputs)).toEqual({
      answers: [{ question: "Where?", answer: "Disk", selection: false }],
      unread: false,
    });
  });

  it("ignores an option without a usable label", () => {
    const odd = {
      questions: [
        {
          id: "q1",
          question: "Where?",
          options: ["Disk", { label: 3 }, { description: "Memory" }, null, { label: "Tape" }],
        },
      ],
    };
    // None of the answers names a usable label, so each is a free-form reply.
    for (const answer of ["Disk", "3", "Memory"]) {
      const outputs = new Map([["c1", JSON.stringify({ answers: { q1: { answers: [answer] } } })]]);
      expect(readUserInputCall(call(odd), outputs)).toEqual({
        answers: [{ question: "Where?", answer, selection: false }],
        unread: false,
      });
    }
    const tape = new Map([["c1", JSON.stringify({ answers: { q1: { answers: ["Tape"] } } })]]);
    expect(readUserInputCall(call(odd), tape)?.answers).toEqual([
      { question: "Where?", answer: "Tape", selection: true },
    ]);
  });

  it("marks the call unread when a question is not in the sampled shape, and still reads the rest", () => {
    const outputs = new Map([["c1", JSON.stringify({ answers: { q1: { answers: ["Disk"] } } })]]);
    const mixed = {
      questions: [
        "not a question",
        { id: "q2", question: "No options" },
        { question: "No id", options: [] },
        ...questions.questions,
      ],
    };
    expect(readUserInputCall(call(mixed), outputs)).toEqual({
      answers: [{ question: "Where should the cache live?", answer: "Disk", selection: true }],
      unread: true,
    });
  });

  it("reads nothing, and marks the call unread, when the output is not an answers map", () => {
    for (const output of [
      "",
      "Disk",
      "[]",
      JSON.stringify({ answers: [] }),
      JSON.stringify({ answers: "Disk" }),
    ]) {
      expect(readUserInputCall(call(questions), new Map([["c1", output]]))).toEqual({
        answers: [],
        unread: true,
      });
    }
  });

  it("reads nothing, and marks the call unread, when the arguments are not the sampled shape", () => {
    const outputs = new Map([["c1", JSON.stringify({ answers: { q1: { answers: ["Disk"] } } })]]);
    for (const args of ["{", "[]", { questions: "q1" }, {}]) {
      expect(readUserInputCall(call(args), outputs)).toEqual({ answers: [], unread: true });
    }
  });
});
