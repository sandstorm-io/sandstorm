import assert from "node:assert/strict";
import { test } from "node:test";
import { sendPendingReports } from "../shell/imports/server/stats-report-retry.js";

function setup() {
  const pendingReports = ["first", "second"];
  const settings = {
    async findOneAsync({ pendingReports: id }) {
      if (!id || pendingReports.includes(id)) return { pendingReports: [...pendingReports] };
    },
    async updateAsync(selector, update) {
      pendingReports.splice(pendingReports.indexOf(update.$pull.pendingReports), 1);
    },
  };
  const activityStats = {
    async findOneAsync(id) {
      return { requestId: id };
    },
  };
  return { pendingReports, settings, activityStats };
}

test("a failed report stays queued and a later acknowledged report is removed", async () => {
  const db = setup();
  await sendPendingReports(db, async ({ requestId }) => {
    if (requestId === "first") throw new Error("offline");
    return { data: { requestId } };
  });
  assert.deepEqual(db.pendingReports, ["first"]);

  await sendPendingReports(db, async () => ({ data: { requestId: "wrong" } }));
  assert.deepEqual(db.pendingReports, ["first"]);
});

test("clearing the queue during delivery skips the remaining reports", async () => {
  const db = setup();
  const sent = [];
  await sendPendingReports(db, async ({ requestId }) => {
    sent.push(requestId);
    db.pendingReports.length = 0;
    return { data: { requestId } };
  });
  assert.deepEqual(sent, ["first"]);
});
