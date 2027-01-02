const ENABLE_AI_ASSISTANT_VALUE = 'true';

/**
 * Checks whether the Velo AI assistant feature flag is explicitly opted in.
 *
 * @param env - Environment map to inspect (defaults to `process.env`).
 * @returns `true` only when `ENABLE_AI_ASSISTANT === 'true'`.
 * @example
 * if (!isAiAssistantFeatureEnabled()) {
 *   return apiError('feature_disabled', 'Fitur Asisten AI (Velo) sedang dinonaktifkan sementara.', 403);
 * }
 */
export function isAiAssistantFeatureEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env.ENABLE_AI_ASSISTANT === ENABLE_AI_ASSISTANT_VALUE;
}

/**
 * Checks whether Velo AI should be exposed to clients (opt-in flag enabled and API key present).
 *
 * @param env - Environment map to inspect (defaults to `process.env`).
 * @returns `true` when `ENABLE_AI_ASSISTANT === 'true'` and either `GEMINI_API_KEY` or `AI_API_KEY` is non-empty.
 * @example
 * const features = { ai_assistant: isAiAssistantEnabled() };
 */
export function isAiAssistantEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return (
    isAiAssistantFeatureEnabled(env) &&
    Boolean(env.GEMINI_API_KEY?.trim() || env.AI_API_KEY?.trim())
  );
}
