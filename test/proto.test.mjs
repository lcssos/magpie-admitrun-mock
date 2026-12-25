import { describe, expect, test } from "bun:test";
import {
  decodeStringField,
  encodeAdmitRunResponse,
  encodeEmptyProto,
  encodeStringField,
  encodeVarint,
} from "../lib/proto.mjs";

describe("proto helpers", () => {
  test("encodes varint values", () => {
    expect(Array.from(encodeVarint(0))).toEqual([0]);
    expect(Array.from(encodeVarint(127))).toEqual([127]);
    expect(Array.from(encodeVarint(128))).toEqual([0x80, 0x01]);
    expect(Array.from(encodeVarint(36))).toEqual([36]);
  });

  test("encodes AdmitRunResponse.usage_uuid as field 1 length-delimited string", () => {
    const uuid = "00000000-0000-4000-8000-000000000000";
    const bytes = encodeAdmitRunResponse(uuid, { includeMetadata: false });
    expect(bytes.length).toBe(38);
    expect(bytes[0]).toBe(0x0a);
    expect(bytes[1]).toBe(0x24);
    expect(new TextDecoder().decode(bytes.slice(2))).toBe(uuid);
  });

  test("encodes AdmitRunResponse with prompt_model_metadata and decodes request model_name", () => {
    const uuid = "00000000-0000-4000-8000-000000000000";
    const bytes = encodeAdmitRunResponse(uuid, { modelName: "auto/deepseek-v4.1-flash" });
    expect(decodeStringField(bytes, 1)).toBe(uuid);
    expect(bytes.length).toBeGreaterThan(38);
    const request = encodeStringField(1, "auto/deepseek-v4.1-flash");
    expect(decodeStringField(request, 1)).toBe("auto/deepseek-v4.1-flash");
  });

  test("encodes arbitrary string field lengths", () => {
    const long = "x".repeat(200);
    const bytes = encodeStringField(1, long);
    expect(bytes[0]).toBe(0x0a);
    expect(Array.from(bytes.slice(1, 3))).toEqual([0xc8, 0x01]);
    expect(new TextDecoder().decode(bytes.slice(3))).toBe(long);
  });

  test("rejects empty usageUuid", () => {
    expect(() => encodeAdmitRunResponse("")).toThrow();
    expect(() => encodeAdmitRunResponse(null)).toThrow();
  });

  test("empty proto is zero bytes", () => {
    expect(encodeEmptyProto().length).toBe(0);
  });
});
