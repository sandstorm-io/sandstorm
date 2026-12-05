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
import { SandstormPermissions } from "/imports/sandstorm-permissions/permissions";
import { receivedCapabilityQuery, dropGrainCapabilityAndRestart } from "/imports/server/saved-capabilities";
import Capnp from "/imports/server/capnp";

const ApiSession = Capnp.importSystem("sandstorm/api-session.capnp").ApiSession;

function savedCapabilityKind(token) {
  if (token.frontendRef) {
    const known = ["http", "identity", "ipNetwork", "ipInterface", "emailVerifier", "verifiedEmail",
                   "stripePaymentSource"];
    return known.find(kind => Object.hasOwn(token.frontendRef, kind)) || "system";
  }

  if (token.objectId) return "grainObject";
  if (token.grainId) return "grainView";
  if (token.parentToken) return "linked";
  return "unknown";
}

function summarizeOfferedTag(tag) {
  const summary = { id: tag.id };
  if (tag.id !== ApiSession.typeId) return summary;

  summary.interfaceName = "ApiSession";

  if (!tag.value) return summary;

  try {
    const api = Capnp.parse(ApiSession.PowerboxTag, Buffer.from(tag.value));
    const details = {};
    if (api.canonicalUrl) details.canonicalUrl = api.canonicalUrl;
    if (api.authentication) details.authentication = api.authentication;
    if (api.oauthScopes) details.oauthScopes = api.oauthScopes.map(scope => scope.name).filter(Boolean);
    return { ...summary, api: details };
  } catch {
    // An app can attach an arbitrary AnyPointer. Keep the offer visible if it cannot be decoded.
    return { ...summary, unreadable: true };
  }
}

function offeredCapabilityFields(grain) {
  const { matchRequests = [] } = grain.cachedViewInfo || {};
  return {
    offers: matchRequests.filter(descriptor => descriptor.quality !== "unacceptable")
        .map(descriptor => ({
          quality: descriptor.quality,
          tags: (descriptor.tags || []).map(summarizeOfferedTag),
        })),
  };
}

function assignedRoleDetails(assignment, view) {
  if (!assignment) return;
  const roles = view.roles || [];
  const role = roles[assignment.roleId] || (Object.hasOwn(assignment, "none") &&
      roles.find(item => item.default));
  const permissionNames = bits => (bits || []).flatMap((enabled, i) =>
    enabled ? [view.permissions?.[i]?.title?.defaultText || view.permissions?.[i]?.name || String(i)] : []);
  return {
    title: role?.title,
    allAccess: Object.hasOwn(assignment, "allAccess"),
    roleId: assignment.roleId,
    added: permissionNames(assignment.addPermissionSet),
    removed: permissionNames(assignment.removePermissionSet),
  };
}

async function capabilityProviderDetails(db, accountId, token) {
  // Resolve delegated references server-side. Only the sanitized summary goes to the browser.
  const seen = new Set();
  while (!token.grainId && !token.frontendRef && token.parentToken) {
    if (seen.has(token.parentToken)) return;
    seen.add(token.parentToken);
    token = await db.collections.apiTokens.findOneAsync(token.parentToken, { fields: {
      grainId: 1, parentToken: 1, frontendRef: 1, roleAssignment: 1, objectId: 1,
    } });
    if (!token) return;
  }

  const kind = savedCapabilityKind(token);
  if (token.frontendRef) {
    const { http, ipNetwork, emailVerifier } = token.frontendRef;
    if (http) {
      const url = URL.parse(http.url);
      const httpOrigin = url && ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
      const auth = ["none", "basic", "bearer", "refresh"].find(key => Object.hasOwn(http.auth || {}, key));
      return { kind, httpOrigin, auth };
    }
    if (ipNetwork?.encryption) {
      const transport = ["none", "tls"].find(key => Object.hasOwn(ipNetwork.encryption, key));
      return { kind, transport };
    }
    if (emailVerifier) return { kind, services: emailVerifier.services ?? null };
    return { kind };
  }

  const id = token.grainId;
  if (!id) return;
  const grain = await db.collections.grains.findOneAsync(
      { _id: id, trashed: { $exists: false }, suspended: { $ne: true } },
      { fields: { userId: 1, "cachedViewInfo.roles": 1, "cachedViewInfo.permissions": 1 } });
  if (!grain) return { kind };
  const ownsProvider = grain.userId === accountId;
  if (!ownsProvider) {
    const share = await db.collections.apiTokens.findOneAsync({
      grainId: id, "owner.user.accountId": accountId, revoked: { $ne: true },
      trashed: { $exists: false }, suspended: { $ne: true },
    }, { fields: { _id: 1 } });
    if (!share || !await SandstormPermissions.mayOpenGrainAsync(db, { grain: { _id: id, accountId } })) {
      return { kind };
    }
  }

  return {
    kind,
    providerId: id,
    role: assignedRoleDetails(token.roleAssignment, grain.cachedViewInfo || {}),
  };
}

Meteor.publish("grainCapabilities", async function (grainId) {
  check(grainId, String);
  const db = this.connection.sandstormDb;
  if (!this.userId) return this.ready();

  const owner = db.collections.grains.find({ _id: grainId, userId: this.userId },
      { fields: { "cachedViewInfo.matchRequests": 1 } });
  const ownership = await owner.observeAsync({
    added: grain => this.added("grainOfferedCapabilities", grainId, offeredCapabilityFields(grain)),
    changed: grain => this.changed("grainOfferedCapabilities", grainId, offeredCapabilityFields(grain)),
    removed: () => this.stop(),
  });
  this.onStop(() => ownership.stop());
  if (!await owner.countAsync()) return this.stop();

  const cursor = db.collections.apiTokens.find(receivedCapabilityQuery(grainId), {
    fields: { "owner.grain.saveLabel": 1, created: 1, frontendRef: 1,
              objectId: 1, grainId: 1, parentToken: 1, roleAssignment: 1,
              revoked: 1, expires: 1, expiresIfUnused: 1 },
  });
  const collection = "grainReceivedCapabilities";
  const pending = new Map();
  this.onStop(() => pending.clear());

  const publishToken = (event, token) => {
    this[event](collection, token._id, {
      grainId,
      label: token.owner?.grain?.saveLabel,
      created: token.created,
      kind: savedCapabilityKind(token),
      revoked: token.revoked || undefined,
      expires: token.expires || undefined,
      expiresIfUnused: token.expiresIfUnused || undefined,
      details: undefined,
    });

    // Mongo observes synchronously. Discard a lookup if the row changes or disappears.
    pending.set(token._id, token);
    capabilityProviderDetails(db, this.userId, token).then(details => {
      if (pending.get(token._id) === token && details) {
        this.changed(collection, token._id, { details });
      }
    }).catch(err => console.error("Error looking up capability provider:", err)).finally(() => {
      if (pending.get(token._id) === token) pending.delete(token._id);
    });
  };
  const handle = await cursor.observeAsync({
    added: token => publishToken("added", token),
    changed: token => publishToken("changed", token),
    removed: token => {
      pending.delete(token._id);
      this.removed(collection, token._id);
    },
  });
  this.onStop(() => handle.stop());
  this.ready();
});

Meteor.methods({ dropGrainCapabilityAndRestart });
