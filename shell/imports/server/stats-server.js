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
import { Mongo } from "meteor/mongo";
import { indexBy, countBy } from "/imports/shared/collection-utils";
import { Random } from "meteor/random";
import { Router } from "meteor/vlasky:galvanized-iron-router";

import { globalDb } from "/imports/db-deprecated";
import { httpCallAsync } from "/imports/server/http-helpers";

import { sendPendingReports } from "/imports/server/stats-report-retry";

const STATS_COLLECTOR_URL = "https://api-0b4662b1cc55f9fcc89c6a095344e2b9.oasis.sandstorm.org/data";
const STATS_COLLECTOR_TOKEN = "aMffUlDZH30CKrFIkQNmGDr6ADLPqv3pBS0-E163HzA";

const MAX_REPORT_DELAY_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

if (Mongo.Collection.prototype.aggregate) {
  throw new Error("Looks like Meteor wrapped the Collection.aggregate() call. Make sure it " +
                  "works then delete our own wrapper.");
}

Mongo.Collection.prototype.aggregate = function (pipeline, options) {
  // Meteor doesn't wrap Mongo's aggregate() method.
  // In MongoDB driver 4.x+, aggregate() returns a cursor directly (no callback).
  const raw = this.rawCollection();
  return raw.aggregate(pipeline, options).toArray();
};

async function computeStats(since) {
  // We'll need this for a variety of queries.
  const timeConstraint = { $gt: since };

  // This calculates the number of user accounts that have been used
  // during the requested time period.
  const currentlyActiveUsersCount = await Meteor.users.find({
    expires: { $exists: false },
    loginCredentials: { $exists: true },
    lastActive: timeConstraint,
  }).countAsync();

  // This calculates the number of grains that have been used during
  // the requested time period.
  const activeGrainsCount = await globalDb.collections.grains
      .find({ lastUsed: timeConstraint }).countAsync();

  // If Meteor.settings.allowDemoAccounts is true, DeleteStats
  // contains records of type `user` and `appDemoUser`, indicating
  // the number of those types of accounts that were created and
  // then auto-expired through the demo mode's auto-account-expiry.
  const deletedDemoUsersCount = await globalDb.collections.deleteStats.find(
    { type: "demoUser", lastActive: timeConstraint }).countAsync();
  const deletedAppDemoUsersCount = await globalDb.collections.deleteStats.find(
    { type: "appDemoUser", lastActive: timeConstraint }).countAsync();

  // Similarly, if the demo is enabled, we auto-delete grains; we store that
  // fact in DeleteStats with type: "grain".
  const deletedGrainsCount = await globalDb.collections.deleteStats.find(
    { type: "grain", lastActive: timeConstraint }).countAsync();

  let apps = await globalDb.collections.grains.aggregate([
    { $match: { lastUsed: timeConstraint } },
    {
      $group: {
        _id: "$appId",
        grains: { $sum: 1 },
        userIds: { $addToSet: "$userId" },
      },
    },
    {
      $project: {
        grains: 1,
        owners: { $size: "$userIds" },
      },
    },
  ]);
  apps = indexBy(apps, "_id");

  for (const appId in apps) {
    // We need to count ApiTokens, which don't have appId denormalized into them. We therefore
    // have to fetch a list of grainIds first.
    // TODO(perf): If stats are getting slow, denormalize appId into ApiTokens. Note that it is
    //   already denormalized for the specific case of apps that don't have icons, but the data
    //   for that use case is NOT safe to use here because it's intended that we might allow an
    //   app to mimic another app's icon by spoofing that app ID. In other words, the existing
    //   denormalization of appId should be considered "app ID for identicon purposes only". We'll
    //   need to add a new denormalization for stats purposes -- and make sure that it is not
    //   revealed to the user.
    const app = apps[appId];
    delete app._id;
    const grains = await globalDb.collections.grains.find({
      lastUsed: timeConstraint,
      appId: appId,
    }, {
      fields: { _id: 1 },
    }).fetchAsync();
    const grainIds = grains.map((grain) => grain._id);

    const counts = await globalDb.collections.apiTokens.aggregate([
      {
        $match: {
          "owner.user": { $exists: true },
          lastUsed: timeConstraint,
          grainId: { $in: grainIds },
        },
      },
      { $group: { _id: "$owner.user.accountId" } },
      {
        $group: {
          _id: "count",
          count: { $sum: 1 },
        },
      },
    ]);

    if (counts.length > 0) {
      if (counts.length !== 1) {
        console.error("error: sharedUsers aggregation returned multiple rows");
      }

      app.sharedUsers = counts[0].count;
    }
  }

  // Count per-app appdemo users and deleted grains.
  const deletions = await globalDb.collections.deleteStats.aggregate([
    {
      $match: {
        lastActive: timeConstraint,
        appId: { $exists: true },
      },
    },
    {
      $group: {
        _id: {
          appId: "$appId",
          type: "$type",
        },
        count: { $sum: 1 },
      },
    },
  ]);
  deletions.forEach(function (deletion) {
    let app = apps[deletion._id.appId];
    if (!app) {
      app = apps[deletion.appId] = {};
    }

    if (deletion._id.type === "appDemoUser") {
      app.appDemoUsers = deletion.count;
    } else if (deletion._id.type === "grain") {
      app.deleted = deletion.count;
    } else if (deletion._id.type === "demoGrain") {
      app.demoed = deletion.count;
    }
  });

  return {
    activeUsers: currentlyActiveUsersCount,
    demoUsers: deletedDemoUsersCount,
    appDemoUsers: deletedAppDemoUsersCount,
    activeGrains: (activeGrainsCount + deletedGrainsCount),
    apps: apps,
  };
}

function postStats(record) {
  return httpCallAsync("POST", STATS_COLLECTOR_URL, {
    ssrfSafeDb: globalDb,
    timeout: 30000,
    data: record,
    headers: {
      Authorization: `Bearer ${STATS_COLLECTOR_TOKEN}`,
      "Content-Type": "application/json",
    },
  });
}

async function recordStats() {
  const now = new Date();

  const planStats = countBy(
    await Meteor.users.find({ expires: { $exists: false }, "payments.id": { $exists: true } },
                             { fields: { plan: 1 } }).fetchAsync(),
    "plan");

  const age = 1 + await globalDb.collections.activityStats.find().countAsync();
  const build = Meteor.settings.public.build;
  const channel = process.env.SANDSTORM_UPDATE_CHANNEL;
  const record = {
    // Custom build stamps and channel names can identify an installation.
    // Sandstorm reserves build 0 for unofficial builds.
    sandstormBuild: typeof build === "number" ? build : build ? 0 : undefined,
    updateChannel: ["dev", "beta", "stable", "none"].includes(channel) ? channel
                                                                      : channel ? "custom" : undefined,
    requestId: Random.id(22),
    serverAge: age,
    timestamp: now,
    daily: await computeStats(new Date(now.getTime() - DAY_MS)),
    weekly: await computeStats(new Date(now.getTime() - 7 * DAY_MS)),
    monthly: await computeStats(new Date(now.getTime() - 30 * DAY_MS)),
    forever: await computeStats(new Date(0)),
    plans: planStats,
  };
  record.computeTime = Date.now() - now;
  if (Meteor.settings.public.stripePublicKey && globalThis.BlackrockPayments.getTotalCharges) {
    record.totalCharges = await globalThis.BlackrockPayments.getTotalCharges();
  }

  const reportId = await globalDb.collections.activityStats.insertAsync(record);

  if (age > 3) {
    const reportSetting = await globalDb.collections.settings.findOneAsync({ _id: "reportStats" });

    if (!reportSetting) {
      // Setting not set yet, send out notifications and set it to false
      await globalDb.sendAdminNotification("reportStats", "/admin/stats");
      await globalDb.collections.settings.insertAsync({ _id: "reportStats", value: "unset" });
    } else if (reportSetting.value === true) {
      // Queue references to the local history only while reporting is enabled.
      await globalDb.collections.settings.updateAsync({ _id: "reportStats", value: true }, {
        $push: { pendingReports: { $each: [reportId], $slice: -14 } },
      });
      // Spread daily uploads across servers after the snapshot is safely queued.
      await new Promise(resolve => Meteor.setTimeout(resolve, Math.random() * MAX_REPORT_DELAY_MS));
      await sendPendingReports(globalDb.collections, postStats);
    }
  }
}

if (!Meteor.settings.replicaNumber) {
  // Wait until 10:00 UTC (2:00 PST / 5:00 EST), then start recording stats every 24 hours.
  // (Only on the first replica to avoid conflicts.)
  const runRecordStats = () => {
    recordStats().catch((err) => {
      console.error("recordStats failed:", err && err.stack ? err.stack : err);
    });
  };

  Meteor.setTimeout(function () {
    Meteor.setInterval(function () {
      runRecordStats();
    }, DAY_MS);

    runRecordStats();
  }, DAY_MS - (Date.now() - 10 * 60 * 60 * 1000) % DAY_MS);

  Meteor.startup(async function () {
    const token = await globalDb.collections.statsTokens.findOneAsync({});
    if (!token) {
      await globalDb.collections.statsTokens.removeAsync({});
      await globalDb.collections.statsTokens.insertAsync({ _id: Random.id(22) });
    }
  });
}

Meteor.methods({
  regenerateStatsToken: async function () {
    if (!await this.connection.sandstormDb.isAdminById(this.userId)) {
      throw new Meteor.Error(403, "Unauthorized", "User must be admin");
    }

    await globalDb.collections.statsTokens.removeAsync({});
    const token = await globalDb.collections.statsTokens.insertAsync({ _id: Random.id(22) });
    return token._id;
  },
});

Router.map(function () {
  this.route("fetchStats", {
    where: "server",
    path: "/fetchStats/:tokenId",
    action: async function () {
      const token = await globalDb.collections.statsTokens.findOneAsync({ _id: this.params.tokenId });

      if (!token) {
        this.response.writeHead(404, {
          "Content-Type": "text/plain",
        });
        this.response.write("Token not found");
        return this.response.end();
      }

      try {
        const stats = await globalDb.collections.activityStats.find().fetchAsync();
        const statsString = JSON.stringify(stats);

        this.response.writeHead(200, {
          "Content-Type": "application/json",
        });
        this.response.write(statsString);
      } catch (error) {
        console.error(error.stack);
        this.response.writeHead(500, {
          "Content-Type": "text/plain",
        });
        this.response.write(error.stack);
      }

      return this.response.end();
    },
  });
});

export { computeStats };
