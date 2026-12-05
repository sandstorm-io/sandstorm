import assert from "node:assert/strict";
import { dropGrainCapabilityAndRestart } from "/imports/server/saved-capabilities";
import { Mongo } from "meteor/mongo";

describe("dropping a saved grain capability", function () {
  let tokens;
  let drop;
  let backend;
  let calls;

  beforeEach(async function () {
    const grains = new Mongo.Collection(null);
    tokens = new Mongo.Collection(null);
    const db = {
      collections: { grains, apiTokens: tokens },
      removeApiTokens: query => tokens.removeAsync(query),
    };
    calls = [];
    backend = {
      async shutdownGrain(grainId, userId, keepSessions) {
        calls.push(["shutdown", grainId, userId, keepSessions]);
        assert.equal(await tokens.findOneAsync("first"), undefined);
      },
      async continueGrain(grainId) {
        calls.push(["start", grainId]);
        return { supervisor: { close() {} } };
      },
    };
    drop = (userId, grainId, tokenId) =>
      dropGrainCapabilityAndRestart.call({ userId, connection: { sandstormDb: db, sandstormBackend: backend } }, grainId, tokenId);

    await grains.insertAsync({ _id: "recipient", userId: "owner" });
    const ref = { grainId: "provider", objectId: { appRef: Buffer.from([1]) } };
    for (const id of ["first", "second"]) {
      await tokens.insertAsync({ ...ref, _id: id, owner: { grain: { grainId: "recipient" } } });
    }
  });

  it("drops just the selected reference to an app object and permits a retry", async function () {
    await drop("owner", "recipient", "first");
    await drop("owner", "recipient", "first");
    assert.equal(await tokens.findOneAsync("first"), undefined);
    assert.ok(await tokens.findOneAsync("second"));
    assert.deepEqual(calls, [["shutdown", "recipient", "owner", true], ["start", "recipient"]]);
  });

  it("requires ownership of the grain and a token belonging to that grain", async function () {
    await assert.rejects(drop("other", "recipient", "first"), { error: 403 });
    await tokens.insertAsync({ _id: "unrelated", owner: { grain: { grainId: "other" } } });
    await drop("owner", "recipient", "unrelated");
    assert.ok(await tokens.findOneAsync("first"));
    assert.ok(await tokens.findOneAsync("unrelated"));
    assert.deepEqual(calls, []);
  });
  it("reports a restart failure after dropping the reference", async function () {
    backend.continueGrain = async () => { throw new Error("start failed"); };
    await assert.rejects(drop("owner", "recipient", "first"), { error: "grain-restart-failed" });
    assert.equal(await tokens.findOneAsync("first"), undefined);
  });
});
