// Called once per daily report, on the recording replica.
export async function sendPendingReports({ settings, activityStats }, post) {
  const enabled = { _id: "reportStats", value: true };
  const setting = await settings.findOneAsync(enabled);
  for (const id of setting?.pendingReports || []) {
    const report = await activityStats.findOneAsync(id, { fields: { _id: 0, serverId: 0 } });
    if (!await settings.findOneAsync({ ...enabled, pendingReports: id })) return;

    if (report) {
      try {
        const { data } = await post(report);
        if (data?.requestId !== report.requestId) throw new Error("Unexpected acknowledgement");
      } catch (error) {
        console.error("Stats report delivery failed:", id, error.message);
        continue;
      }
    }

    await settings.updateAsync(enabled, { $pull: { pendingReports: id } });
  }
}
