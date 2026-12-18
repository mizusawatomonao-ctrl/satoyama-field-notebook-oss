import "server-only";
export function testDeleteUiEnabled(env: Record<string, string | undefined> = process.env) {
  return env.TEST_DELETE_UI_ENABLED === "true" && env.TEST_DELETE_NO_MEDIA_ENABLED === "true";
}
export function observationDeleteEnabled(env: Record<string, string | undefined> = process.env) {
  return testDeleteUiEnabled(env) && env.TEST_DELETE_OBSERVATION_ENABLED === "true";
}

export function upperCleanupEnabled(env: Record<string, string | undefined> = process.env) {
  return testDeleteUiEnabled(env) && env.TEST_DELETE_UPPER_ENABLED === "true";
}
