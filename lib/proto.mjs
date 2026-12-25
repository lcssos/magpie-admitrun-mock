// Minimal protobuf helpers for aiserver.v1.PrivateInferenceService.
//
// AdmitRunRequest:
//   string model_name = 1;
//   ...
//
// AdmitRunResponse:
//   string usage_uuid = 1;
//   RunInferencePromptModelMetadata prompt_model_metadata = 2;
//   optional string web_tool_turn_token = 3;
//   repeated CursorRule non_file_rules = 4;
//
// RunInferencePromptModelMetadata fields used here:
//   1 vendor, 2 prompt_version, 35 persona, 44 self_identity_name,
//   46 agent_mode_configs (repeated RunInferenceAgentModeConfig),
//   48 ask_question_config (RunInferenceAskQuestionConfig)
// RunInferenceAgentModeConfig: 1 mode_id, 2 enable_ask_question_tool
// RunInferenceAskQuestionConfig: 1 tool_name, 2 auto_reject_first

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeVarint(value) {
  let n = BigInt(value);
  if (n < 0n) throw new RangeError("varint must be non-negative");
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Uint8Array.from(out);
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function encodeStringField(fieldNumber, value) {
  if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
    throw new RangeError("fieldNumber must be a positive integer");
  }
  const bytes = textEncoder.encode(String(value));
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(bytes.length);
  return concatBytes([tag, len, bytes]);
}

export function encodeBoolField(fieldNumber, value) {
  if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
    throw new RangeError("fieldNumber must be a positive integer");
  }
  return concatBytes([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value ? 1 : 0)]);
}

export function encodeMessageField(fieldNumber, bytes) {
  if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
    throw new RangeError("fieldNumber must be a positive integer");
  }
  return concatBytes([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

export function encodePromptModelMetadata({ modelName = "cursor" } = {}) {
  const parts = [
    encodeStringField(1, "unknown"),       // vendor
    encodeStringField(2, "latest"),        // prompt_version
    encodeStringField(35, "anonymous"),    // persona
    encodeStringField(44, modelName || "cursor"), // self_identity_name
  ];
  for (const modeId of ["agent", "chat", "plan", "debug", "triage", "multitask"]) {
    const modeConfig = concatBytes([
      encodeStringField(1, modeId),
      encodeBoolField(2, true),
    ]);
    parts.push(encodeMessageField(46, modeConfig));
  }
  parts.push(encodeMessageField(48, encodeStringField(1, "AskQuestion")));
  return concatBytes(parts);
}

export function encodeAdmitRunResponse(usageUuid, options = {}) {
  if (typeof usageUuid !== "string" || usageUuid.length === 0) {
    throw new TypeError("usageUuid must be a non-empty string");
  }
  const parts = [encodeStringField(1, usageUuid)];
  if (options.includeMetadata !== false) {
    parts.push(encodeMessageField(2, encodePromptModelMetadata({ modelName: options.modelName })));
  }
  return concatBytes(parts);
}

export function encodeEmptyProto() {
  return new Uint8Array(0);
}

function readVarint(bytes, offset) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < bytes.length) {
    const b = bytes[i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, offset: i };
    shift += 7n;
    if (shift > 63n) return undefined;
  }
  return undefined;
}

export function decodeStringField(bytes, targetField) {
  if (!(bytes instanceof Uint8Array)) return undefined;
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return undefined;
    offset = tag.offset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const v = readVarint(bytes, offset);
      if (!v) return undefined;
      offset = v.offset;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, offset);
      if (!len) return undefined;
      const start = len.offset;
      const end = start + Number(len.value);
      if (end > bytes.length) return undefined;
      if (fieldNumber === targetField) return textDecoder.decode(bytes.subarray(start, end));
      offset = end;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      return undefined;
    }
  }
  return undefined;
}
