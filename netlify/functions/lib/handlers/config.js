import { getPublicEnv } from "../env.js";

export async function getConfig() {
  const { supabaseUrl, anonKey } = getPublicEnv();
  return { body: { supabaseUrl, supabaseAnonKey: anonKey } };
}
