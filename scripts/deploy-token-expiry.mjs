#!/usr/bin/env node
// Weekly deploy-token expiry check (queue row L-13), run by
// .github/workflows/deploy-token-expiry.yml. Exit 0 = token active, pinned and more
// than WARN_DAYS from expiry; exit 1 = anything else (GitHub then mails the owner).
//
// Reads CLOUDFLARE_API_TOKEN (the deploy secret) and TOKEN_ID_PIN (the repository
// variable CLOUDFLARE_DEPLOY_TOKEN_ID). Prints only the token id, status, dates and
// days left; the token value is never printed or written anywhere.
import { appendFileSync } from 'node:fs';
import { checkDeployTokenExpiry, cloudflareVerify, WARN_DAYS } from './deploy-token-expiry-core.mjs';

const now = new Date();
const r = await checkDeployTokenExpiry({
	env: { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN },
	expectedId: process.env.TOKEN_ID_PIN || '',
	verify: cloudflareVerify,
	now,
});

const line = `[deploy-token-expiry] ${r.code}: ${r.message}`;
if (r.ok) console.log(line);
else console.log(`::error::${line}`);

if (process.env.GITHUB_STEP_SUMMARY) {
	appendFileSync(
		process.env.GITHUB_STEP_SUMMARY,
		[
			`### Cloud deploy token: ${r.ok ? 'OK' : 'ACTION NEEDED'}`,
			'',
			`- Result: ${r.code}`,
			`- Token id: \`${r.tokenId ?? 'not read'}\``,
			`- Expires on: ${r.expiresOn ?? 'unknown'}`,
			`- Days left: ${r.daysLeft ?? 'unknown'} (warning window: ${WARN_DAYS} days)`,
			`- Checked at: ${now.toISOString()}`,
			'',
		].join('\n'),
	);
}

process.exitCode = r.ok ? 0 : 1;
