export async function getDashboard(ctx) {
  // Keep time-based session states fresh before aggregating.
  await ctx.supabase.rpc("sync_session_states");
  const stats = await ctx.supabase.rpc("admin_dashboard_stats");
  return { body: { stats } };
}
