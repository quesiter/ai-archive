// A bounded protobuf wire reader. Only explicitly selected display fields are
// decoded by the adapter; unknown fields, signatures and model context stay opaque.
type Value = bigint | Uint8Array;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class Proto {
  private fields = new Map<number, Value[]>();

  constructor(bytes: Uint8Array = new Uint8Array()) {
    let offset = 0;
    const varint = () => {
      let result = 0n;
      for (let shift = 0; shift < 70; shift += 7) {
        const byte = bytes[offset++];
        if (byte === undefined || (shift === 63 && byte > 1)) throw new Error("Invalid protobuf varint");
        result |= BigInt(byte & 127) << BigInt(shift);
        if (byte < 128) return result;
      }
      throw new Error("Invalid protobuf varint");
    };
    let count = 0;
    while (offset < bytes.length) {
      if (++count > 100_000) throw new Error("Too many protobuf fields");
      const tag = Number(varint());
      const field = Math.floor(tag / 8);
      const wire = tag % 8;
      if (!Number.isSafeInteger(tag) || field < 1 || field > 536_870_911) throw new Error("Invalid protobuf field");
      let value: Value;
      if (wire === 0) value = varint();
      else if (wire === 1 || wire === 2 || wire === 5) {
        const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
        if (!Number.isSafeInteger(size) || size < 0 || size > bytes.length - offset) throw new Error("Truncated protobuf field");
        value = bytes.subarray(offset, offset + size);
        offset += size;
        if (wire !== 2) continue;
      } else throw new Error("Unsupported protobuf wire type");
      const values = this.fields.get(field) ?? [];
      values.push(value);
      this.fields.set(field, values);
    }
  }

  has(field: number) { return this.fields.has(field); }
  blobs(field: number): Uint8Array[] {
    return (this.fields.get(field) ?? []).filter((value): value is Uint8Array => value instanceof Uint8Array);
  }
  blob(field: number) { return this.blobs(field).at(-1); }
  message(field: number) { return new Proto(this.blob(field)); }
  string(field: number): string {
    const value = this.blob(field);
    return value ? decoder.decode(value).replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "") : "";
  }
  number(field: number): number {
    const value = this.fields.get(field)?.at(-1);
    if (value === undefined) return 0;
    if (typeof value !== "bigint" || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid protobuf integer");
    return Number(value);
  }
}
