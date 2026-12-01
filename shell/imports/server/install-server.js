// Sandstorm - Personal Cloud Sandbox
// Copyright (c) 2014 Sandstorm Development Group, Inc. and contributors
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
import { Match, check } from "meteor/check";
import { Random } from "meteor/random";
import { Router } from "meteor/vlasky:galvanized-iron-router";

import { DEFAULT_APP_SOURCE_URL } from "/imports/constants";
import { allowDemo } from "/imports/demo";
import { isSafeDemoAppUrl } from "/imports/install"
import { SandstormDb } from "/imports/sandstorm-db/db";
import { globalDb } from "/imports/db-deprecated";
import { cancelDownload, readPackageFromStream } from "/imports/server/installer";

const TOKEN_CLEANUP_MINUTES = 120;  // Give enough time for large uploads on slow connections.
const TOKEN_CLEANUP_TIMER = TOKEN_CLEANUP_MINUTES * 60 * 1000;

async function cleanupToken(tokenId) {
  check(tokenId, String);
  await globalDb.collections.spkTokens.removeAsync({ _id: tokenId });
  await globalThis.globalBackend.cap().deleteBackup(tokenId);
}

Meteor.startup(() => {
  // Cleanup tokens every TOKEN_CLEANUP_MINUTES
  SandstormDb.periodicCleanup(TOKEN_CLEANUP_TIMER, () => {
    const queryDate = new Date(Date.now() - TOKEN_CLEANUP_TIMER);

    globalDb.collections.spkTokens.find({ timestamp: { $lt: queryDate } }).fetchAsync()
      .then((tokens) => {
        tokens.forEach((token) => {
          cleanupToken(token._id).catch((err) => {
            console.error("Failed cleaning up upload token:", err);
          });
        });
      })
      .catch((err) => {
        console.error("Failed scanning expired upload tokens:", err);
      });
  });
});

const localizedTextPattern = {
  defaultText: String,
  localizations: Match.Optional([{ locale: String, text: String }]),
};

// Not all users are allowed to upload apps. We need to manually implement authorization
// because Meteor.userId() is not available in server-side routes.

Meteor.methods({
  cancelDownload: function (packageId) {
    check(packageId, String);

    // TODO(security):  Only let user cancel download if they initiated it.
    cancelDownload(packageId);
  },

  newUploadToken: async function () {
    const account = await Meteor.users.findOneAsync({ _id: this.userId });
    if (!await this.connection.sandstormDb.isAccountSignedUpAsync(account)) {
      throw new Meteor.Error(403, "Unauthorized", "Only invited users can upload apps.");
    }

    if (Meteor.settings.public.allowUninvited &&
        account && !account.expires && (!account.plan || account.plan === "free")) {
      throw new Meteor.Error(403, "Unauthorized", "Only paid users can upload apps.");
    }

    const token = Random.id(22);
    await globalDb.collections.spkTokens.insertAsync({ _id: token, timestamp: new Date() });

    return token;
  },

  upgradeGrains: async function (appId, version, packageId) {
    await this.connection.sandstormDb.upgradeGrains(
        appId, version, packageId, globalThis.globalBackend);
  },

  ensureInstalled: async function (packageId, url, isRetry) {
    check(packageId, String);
    check(url, Match.OneOf(String, undefined, null));
    check(isRetry, Boolean);

    if (!packageId.match(/^[a-zA-Z0-9]*$/)) {
      throw new Meteor.Error(400, "The package ID contains illegal characters.");
    }

    const account = this.userId ? await Meteor.users.findOneAsync({ _id: this.userId }) : null;

    if (!this.userId) {
      if (allowDemo && isSafeDemoAppUrl(url)) {
        // continue on
      } else { // jscs:ignore disallowEmptyBlocks
        throw new Meteor.Error(403, "You must be logged in to install packages.");
      }
    } else {
      if (!await this.connection.sandstormDb.isAccountSignedUpOrDemoAsync(account)) {
        throw new Meteor.Error(403,
            "This Sandstorm server requires you to get an invite before installing apps.");
      }
    }

    const pkg = await globalDb.collections.packages.findOneAsync(packageId);

    if (!pkg || pkg.status !== "ready") {
      if (!this.userId ||
          (account && account.expires) ||
          (Meteor.settings.public.allowUninvited &&
           account && !account.expires && (!account.plan || account.plan === "free"))) {
        if (!isSafeDemoAppUrl(url)) {
          // TODO(someday): Billing prompt on client side.
          throw new Meteor.Error(403, "Sorry, demo and free users cannot upload custom apps; " +
              "they may only install apps from " + DEFAULT_APP_SOURCE_URL + ".");
        }
      }
    }

    if (!pkg || isRetry) {
      await globalDb.startInstall(packageId, url, isRetry);
    }
  },
});

Meteor.publish("packageInfo", async function (packageId) {
  check(packageId, String);
  const db = this.connection.sandstormDb;
  const pkgCursor = db.collections.packages.find(packageId);
  const pkg = await db.collections.packages.findOneAsync(packageId);
  if (pkg && this.userId) {
    return [
      pkgCursor,
      db.collections.userActions.find({ userId: this.userId, appId: pkg.appId }),
      db.collections.grains.find(
          { userId: this.userId, appId: pkg.appId }, {fields: {oldUsers: 0}}),
    ];
  } else {
    return pkgCursor;
  }
});

Router.map(function () {
  this.route("upload", {
    where: "server",
    path: "/upload/:token",

    action: async function () {
      if (typeof this.params.token !== "string" ||
          !(await globalDb.collections.spkTokens.findOneAsync(this.params.token))) {
        this.response.writeHead(403, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        });
        this.response.write("Invalid upload token.");
        this.response.end();
      } else if (this.request.method === "POST") {
        try {
          const packageId = (await readPackageFromStream(this.request, globalThis.globalBackend)).packageId;
          this.response.writeHead(200, {
            "Content-Length": packageId.length,
            "Content-Type": "text/plain",
            "Access-Control-Allow-Origin": "*",
          });
          this.response.write(packageId);
          this.response.end();
          await globalDb.collections.spkTokens.removeAsync(this.params.token);
        } catch (error) {
          console.error(error.stack);
          this.response.writeHead(500, {
            "Content-Type": "text/plain",
            "Access-Control-Allow-Origin": "*",
          });
          this.response.write("Unpacking SPK failed; is it valid?");
          this.response.end();
        }
      } else if (this.request.method == "OPTIONS") {
        // Allow cross-origin posts to upload so that uploads can occur on the DDP host
        // rather than the main host. In theory we could have Access-Control-Allow-Origin specify
        // the main host rather than "*", but an upload request already requires a valid
        // upload token, which is plenty of access control in itself.
        const requestedHeaders = this.request.headers["access-control-request-headers"];
        if (requestedHeaders) {
          this.response.setHeader("Access-Control-Allow-Headers", requestedHeaders);
        }

        this.response.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Max-Age": "3600",
        });
        this.response.end();
      } else {
        this.response.writeHead(405, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        });
        this.response.write("You can only POST here.");
        this.response.end();
      }
    },
  });
});
