// Golden packets shared with TestNoteModifyReceiptWire in the service.
import assert from "node:assert/strict";
import { proto } from "../src/pb/v1/sync.js";

for (const [type, packet] of [
  [proto.v1.NoteModifyOrCreateRequest, "1204612e6d646a076e2d6162632d31"],
  [proto.v1.NoteModifyAckMessage, "1204612e6d6422076e2d6162632d31"],
]) {
  const value = { path: "a.md", clientOpId: "n-abc-1" };
  const encoded = type.encode(type.create(value)).finish();
  assert.equal(Buffer.from(encoded).toString("hex"), packet);
  const decoded = type.toObject(type.decode(Buffer.from(packet, "hex")), { defaults: true });
  assert.equal(decoded.clientOpId, value.clientOpId);
  assert.equal(type.decode(Buffer.from("1204612e6d64", "hex")).clientOpId, "");
}
assert.equal(proto.v1.NoteRenameAckMessage.decode(Buffer.from("1204612e6d64", "hex")).clientOpId, undefined);
