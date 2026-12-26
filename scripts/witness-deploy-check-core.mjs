// Why the worker must not be deployed yet as far as the witness's own key goes, or null
// (test/cf_token_guard.spec.ts). `toml` is wrangler.toml, `secrets` the names of the live
// worker's secrets, or null when only wrangler.toml is to be checked.
const variable = (toml, name) => new RegExp(`^${name}\\s*=\\s*(["'])(.*)\\1\\s*(?:#.*)?$`, 'm').exec(toml)?.[2];

export function witnessDeployProblem(toml, secrets) {
	const own = /^(WITNESS_LOG_\w+)\s*=/m.exec(toml);
	if (own) return `${own[1]} is a variable in wrangler.toml, and the deploy would delete the secret of that name. Take the line out.`;
	if (!/^sha256:[0-9a-f]{64}$/.test(variable(toml, 'WITNESS_FIRST_PLEDGE_SHA256') ?? '')) {
		return 'WITNESS_FIRST_PLEDGE_SHA256 in wrangler.toml is empty or malformed. In the chirindo repository run "node scripts/witness-next-key.mjs --out <folder outside git>", put the SHA-256 that it prints there as "sha256:<64 hex>", and merge.';
	}
	if (secrets === null) return null;
	// While a change of key is being made, the old key's secrets may be gone and the next one signs.
	const needed = variable(toml, 'WITNESS_KEY_CHANGE') ? ['WITNESS_LOG_NEXT_PRIVATE_KEY'] : ['WITNESS_LOG_PRIVATE_KEY', 'WITNESS_LOG_KEY_ID'];
	const missing = needed.filter((n) => !secrets.includes(n));
	if (missing.length === 0) return null;
	return `the live worker has no secret ${missing.join(' and ')}. ${needed.length === 1 ? 'Run "npm run wrangler:guarded -- secret put WITNESS_LOG_NEXT_PRIVATE_KEY" (OPERATOR_RUNBOOK.md section 12).' : 'Run Actions > "Make the witness signing key (on demand, once)" on main with witness-key.'}`;
}
