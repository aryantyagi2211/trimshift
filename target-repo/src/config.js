
export function loadConfig() {
  // Undocumented env vars with missing validation or fallback
  const dbUrl = process.env.DATABASE_URL;
  const apiKey = process.env.API_KEY;
  const timeout = process.env.TIMEOUT;
  const logLevel = process.env.LOG_LEVEL;

  if (!dbUrl) {
    throw new Error("DATABASE_URL is missing");
  }
  if (!apiKey) {
    throw new Error("API_KEY is missing");
  }
  if (!timeout) {
    throw new Error("TIMEOUT is missing");
  }
  if (!logLevel) {
    throw new Error("LOG_LEVEL is missing");
  }

  return { dbUrl, apiKey, timeout, logLevel };
}
