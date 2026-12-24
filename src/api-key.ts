const GROK_BUILD_API_KEY_ENV_VAR = "GROK_BUILD_API_KEY";
const PLACEHOLDER_SUFFIX = "-grok-build-api-key-placeholder";

const PLACEHOLDERS = new Set([
	GROK_BUILD_API_KEY_ENV_VAR,
	`$${GROK_BUILD_API_KEY_ENV_VAR}`,
	`\${${GROK_BUILD_API_KEY_ENV_VAR}}`,
]);

export function normalizeGrokBuildApiKey(apiKey: string | undefined): string | undefined {
	const trimmed = apiKey?.trim();
	if (!trimmed || PLACEHOLDERS.has(trimmed) || trimmed.endsWith(PLACEHOLDER_SUFFIX))
		return undefined;
	return trimmed;
}

export function resolveGrokBuildApiKey(apiKey: string | undefined): string | undefined {
	return (
		normalizeGrokBuildApiKey(apiKey) ?? normalizeGrokBuildApiKey(process.env.GROK_BUILD_API_KEY)
	);
}
