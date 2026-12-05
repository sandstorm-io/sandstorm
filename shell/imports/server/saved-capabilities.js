// Sandstorm - Personal Cloud Sandbox
// Copyright (c) 2026 Sandstorm contributors
// All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//   http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { Meteor } from "meteor/meteor";
import { check } from "meteor/check";

// A saved reference records its owning grain, but does not record its Powerbox session.
// Omit the internal handle the supervisor saves to keep a background notification alive.
export function receivedCapabilityQuery(grainId) {
  return { "owner.grain.grainId": grainId, "frontendRef.notificationHandle": { $exists: false } };
}

export async function dropSavedReference(db, token) {
  // Supervisor.drop() implements wake locks only. Dropping one saved app reference
  // releases its token; other references can still point to the same app object.
  if (token.objectId && !Object.hasOwn(token.objectId, "appRef")) {
    await globalThis.globalBackend.useGrain(token.grainId, supervisor => supervisor.drop(token.objectId));
  }

  await db.removeApiTokens({ _id: token._id });
}

export async function dropGrainCapabilityAndRestart(grainId, tokenId) {
  check(grainId, String);
  check(tokenId, String);
  const db = this.connection.sandstormDb;
  if (!this.userId || !await db.collections.grains.findOneAsync(
      { _id: grainId, userId: this.userId }, { fields: { _id: 1 } })) {
    throw new Meteor.Error(403, "Only the grain owner can drop a capability.");
  }

  const token = await db.collections.apiTokens.findOneAsync(
      { _id: tokenId, ...receivedCapabilityQuery(grainId) },
      { fields: { grainId: 1, objectId: 1 } });
  if (!token) return;
  await dropSavedReference(db, token);

  // Finish the restart even if the browser closes after confirming.
  const backend = this.connection.sandstormBackend;
  try {
    await backend.shutdownGrain(grainId, this.userId, true);
    const { supervisor } = await backend.continueGrain(grainId);
    supervisor.close();
  } catch (err) {
    console.error("Failed to restart grain after dropping a capability:", err);
    throw new Meteor.Error("grain-restart-failed", "The capability was dropped but the restart failed.");
  }
}
